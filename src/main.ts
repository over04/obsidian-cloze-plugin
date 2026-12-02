import { Plugin, Menu, Editor, MarkdownView, Notice, finishRenderMath, loadMathJax, renderMath, TFile, getAllTags } from 'obsidian';
import lang from './lang';
import DEFAULT_SETTINGS, { ClozePluginSettings, HINT_STRATEGY } from './settings/settingData';
import SettingTab from './settings/settingTab';
import HintModal from './components/modal-hint';
import utils from './utils';
import { ATTRS, CLASSES } from './const';
import clozeEditorExtension from './editor-extension';
import { ReadingClozeUnderlines } from './cloze-underlines';
import { markMathAnswers, PreparedMath, renderCleanMath, setClozeHint } from './math-clozes';
import { prepareReadingClozes } from './reading-clozes';
import { wrapClozeLines } from './cloze-markers';
import langs from './lang/en';
import { VisibilityBridge } from './visibility-bridge';

export default class ClozePlugin extends Plugin {
	settings: ClozePluginSettings;

	isPreviewHide = true;

	private readonly visibility = new VisibilityBridge(sourcePath => {
		const file = this.app.vault.getAbstractFileByPath(sourcePath);
		const enabled = this.fileHasSelectorTag(file instanceof TFile ? file : null);
		return { enabled, hidden: enabled && this.isPreviewHide };
	});

	async onload() {
		await this.loadSettings();
		this.registerEditorExtension(clozeEditorExtension(() => this.isPreviewHide));
		this.addSettingTab(new SettingTab(this.app, this));
		this.initRibbon();
		this.initEditorMenu();
		this.initCommand();
		this.initMarkdownPostProcessor();
		this.initPageClickEvent();
		this.initNewWindowPageClickEvent();
		this.initVisibilityBridge();
	}

	private initRibbon() {
		this.addRibbonIcon('fish', lang.toggle_cloze, () => {
			if(this.checkTags()) {
				this.togglePageAllHide();
			}
		});
	}

	private initEditorMenu() {
		this.registerEvent(
			this.app.workspace.on("editor-menu", (
				menu: Menu,
				editor: Editor
			): void => {
				const selection = editor.getSelection();
				if (selection && this.checkTags()) {
					if(this.settings.editorMenuAddCloze) {
						menu.addItem((item) => {
							item
								.setTitle(lang.add_cloze)
								.onClick(() => {
									this.addCloze(editor);
								});
						});
					}
					if (this.settings.editorMenuAddClozeWithHint) {
						menu.addItem((item) => {
							item
								.setTitle(lang.add_cloze_with_hint)
								.onClick(() => {
									this.addCloze(editor, true);
								});
						});
					}
					if (this.settings.editorMenuRemoveCloze) {
						menu.addItem((item) => {
							item
								.setTitle(lang.remove_cloze)
								.onClick(() => {
									this.removeCloze(editor);
								});
						});
					}
					
				}
			})
		);
	}

	private initCommand() {
		this.addCommand({
			id: "add-cloze",
			name: lang.add_cloze,
			icon: "fish",
			editorCallback: (editor) => {
				const selection = editor.getSelection();
				if (selection && this.checkTags()) {
					this.addCloze(editor);
				}
			}
		})

		this.addCommand({
			id: "add-cloze-with-hint",
			name: lang.add_cloze_with_hint,
			icon: "fish-symbol",
			editorCallback: (editor) => {
				const selection = editor.getSelection();
				if (selection && this.checkTags()) {
					this.addCloze(editor, true);
				}
			}
		})

		this.addCommand({
			id: "remove-cloze",
			name: lang.remove_cloze,
			icon: "fish-off",
			editorCallback: (editor) => {
				const selection = editor.getSelection();
				if (selection && this.checkTags()) {
					this.removeCloze(editor);
				}
			},
		})

		this.addCommand({
			id: "toggle-cloze",
			name: lang.toggle_cloze,
			callback: () => {
				if(this.checkTags()) {
					this.togglePageAllHide();
				}
			},
		})
	}

	private initMarkdownPostProcessor() {
		const preparedMath = new WeakMap<HTMLElement, PreparedMath>();
		this.registerMarkdownPostProcessor(element => {
			if (!this.checkTags()) return;
			for (const [math, prepared] of prepareReadingClozes(element)) {
				preparedMath.set(math, prepared);
				math.classList.replace('math', 'cloze-math-pending');
				math.textContent = '';
			}
		}, -1);

		this.registerMarkdownPostProcessor(async (element, context) => {
			const pendingMath = Array.from(element.querySelectorAll<HTMLElement>('.cloze-math-pending'));
			if (!this.checkTags() && !pendingMath.length) return;
			const containerEl = (context as typeof context & { containerEl?: HTMLElement }).containerEl;

			if (this.settings.fixedClozeWidth) {
				if (containerEl) {
					containerEl.classList.add(CLASSES.fixedWidth);
				} else {
					new Notice('Cloze plugin: No containerEl.');
				}
			}
			
			if (pendingMath.length) {
				await loadMathJax();
				for (const math of pendingMath) {
					const prepared = preparedMath.get(math);
					if (!prepared) continue;
					preparedMath.delete(math);
					let rendered = renderMath(prepared.tex, math.classList.contains('math-block'));
					if (!markMathAnswers(rendered, prepared, true)) {
						// A selection can cut across TeX groups. Keep the original expression usable.
						rendered = renderCleanMath(math, prepared);
						const answer = prepared.answers[0];
						if (answer) {
							math.classList.add('cloze-custom');
							if (answer.group) math.dataset.clozeGroup = answer.group;
							setClozeHint(math, answer.cloze.hint);
						}
					}
					math.replaceChildren(rendered);
					math.classList.replace('cloze-math-pending', 'math');
					math.classList.add('is-loaded');
				}
			}


			// bracketed texts need to be surrounded with span
			if (this.settings.includeBracketed) {
				this.transformBracketedText(element);
			}

			// curly bracketed text need to be surrounded with span
			if (this.settings.includeCurlyBrackets) {
				this.transformCurlyBracketedText(element);
			}

			element.querySelectorAll<HTMLElement>(this.clozeSelector())
				.forEach($cloze => {
					this.renderCloze($cloze);
					if(this.settings.hoverToReveal) {
						this.initClozeMouseOverReveal($cloze);
					}
				});
			
			const host = containerEl ?? element;
			const active = this.app.workspace.getActiveViewOfType(MarkdownView);
			const inPreview = host.closest('.markdown-preview-view, .markdown-preview-section, .is-live-preview') ||
				active?.containerEl.querySelector('.is-live-preview') || this.isPreviewMode();
			this.toggleAllHide(element, Boolean(inPreview) && this.isPreviewHide);

			const measuredClozes = Array.from(element.querySelectorAll<HTMLElement>(
				'.cloze-custom.cloze, .cloze:has(.math, mjx-container)',
			));
			if (measuredClozes.length) context.addChild(new ReadingClozeUnderlines(element, measuredClozes));
			if (pendingMath.length) await finishRenderMath();
		})
	}

	private initClozeMouseOverReveal($cloze: HTMLElement) {
		this.registerDomEvent($cloze, 'mouseenter', () => {
			if (this.isPreviewMode()) {
				this.setClozeOnHover($cloze, true);
			}
		});
		this.registerDomEvent($cloze, 'mouseleave', () => {
			if (this.isPreviewMode()) {
				this.setClozeOnHover($cloze, false);
			}
		});
	}

	private initPageClickEvent() {
		this.registerDomEvent(document, 'click', (event) => {
			if (this.isPreviewMode()) {
				this.toggleHide(utils.getClozeEl(event.target as HTMLElement));
			}
		});
		
		this.registerDomEvent(document, 'contextmenu', (event)=>{
			if (this.isPreviewMode()) { 
				this.onRightClick(event, utils.getClozeEl(event.target as HTMLElement));
			}
		});
	}

	// init for new window
	private initNewWindowPageClickEvent() {
		const handler = (event: MouseEvent) => {
			this.toggleHide(utils.getClozeEl(event.target as HTMLElement));
		}
		this.app.workspace.on('window-open', (_workspaceWindow, win)=>{
			if(win !== null) {
				// remove it as event listener will be preserved in new window
				win.document.addEventListener("click", handler);
			}
		});
		this.app.workspace.on('window-close', (_workspaceWindow, win)=>{
			if(win !== null) {
				// remove it as event listener will be preserved in new window
				win.document.removeEventListener("click", handler);
			}
		});
	}

	private initVisibilityBridge() {
		this.visibility.attach(document);
		let active = true;
		const attachExisting = () => {
			if (!active) return;
			for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
				this.visibility.attach(leaf.view.containerEl.ownerDocument);
			}
		};
		attachExisting();
		this.app.workspace.onLayoutReady(attachExisting);
		this.registerEvent(this.app.workspace.on('layout-change', attachExisting));
		this.registerEvent(this.app.workspace.on('window-open', (_workspaceWindow, win) => {
			if (win) this.visibility.attach(win.document);
		}));
		this.registerEvent(this.app.workspace.on('window-close', (_workspaceWindow, win) => {
			if (win) this.visibility.detach(win.document);
		}));
		this.registerEvent(this.app.metadataCache.on('changed', file => {
			if (this.settings.selectorTag !== '' && this.settings.selectorTag !== '#') {
				this.visibility.notify('availability', file.path);
			}
		}));
		this.register(() => {
			active = false;
			this.visibility.dispose();
		});
	}

	private onRightClick(event: MouseEvent, $cloze: HTMLElement | null) {
		if(!$cloze) return;
		if(!utils.isClozeHide($cloze)) return;
		if(utils.hasCustomHint($cloze)) return;
		const menu = new Menu();
		menu.addItem((item) =>
			item
			.setTitle(langs.reveal_more_hint)
			.setIcon("snail")
			.onClick(() => {
				this.revealMoreHint($cloze);
			})
		);
		menu.showAtMouseEvent(event);
	}

	private isPreviewMode(): boolean {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (view == null) return true; // Under canvas mode
		return view.getMode() === 'preview';
	}

	// Rendering and commands follow the active note; bridge queries name their own note.
	private checkTags(): boolean {
		return this.fileHasSelectorTag(this.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? null);
	}

	private fileHasSelectorTag(file: TFile | null): boolean {
		const selector = this.settings.selectorTag.toLowerCase();
		if (selector === '' || selector === '#') return true;
		if (!file) return false;
		const metadata = this.app.metadataCache.getFileCache(file);
		return !!metadata && (getAllTags(metadata) ?? []).some(tag => tag.toLowerCase() === selector);
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		this.isPreviewHide = this.settings.defaultHide;
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.isPreviewHide = this.settings.defaultHide;
		this.visibility.notify('settings');
	}

	clozeSelector = () => {
		const selectors = ['.cloze-custom', '.cloze-auto-span'];
		if (this.settings.includeHighlighted) {
			selectors.push('mark');
			selectors.push('.cm-highlight');
		}
		if (this.settings.includeUnderlined) {
			selectors.push('u');
		}
		if (this.settings.includeBolded) {
			selectors.push('strong');
			selectors.push('.cm-strong');
		}
		if (this.settings.includeItalics) {
			selectors.push('em');
			selectors.push('.cm-em');
		}
		return selectors.join(', ');
	}

	transformBracketedText = (element: HTMLElement) => {
		const items = element.querySelectorAll("p, h1, h2, h3, h4, h5, li, td, th, code");
		items.forEach((item: HTMLElement) => {
			item.innerHTML = item.innerHTML.replace(/\[(.*?)\]/g, '<span class="cloze-auto-span">$1</span>');
		})
	}

	transformCurlyBracketedText = (element: HTMLElement) => {
		const items = element.querySelectorAll("p, h1, h2, h3, h4, h5, li, td, th, code");
		items.forEach((item: HTMLElement) => {
			item.innerHTML = item.innerHTML.replace(/\{(.*?)\}/g, '<span class="cloze-auto-span">$1</span>');
		})
	}
	
	renderCloze = ($cloze: HTMLElement) => {
		$cloze.classList.add(CLASSES.cloze);
		const owner = $cloze.ownerDocument;
		const hint = owner.createElement('span');
		hint.className = CLASSES.hint;
		if (!$cloze.querySelector(':scope > .cloze-math-content')) {
			const content = owner.createElement('span');
			content.className = CLASSES.clozeContent;
			content.append(...Array.from($cloze.childNodes));
			$cloze.appendChild(content);
		}
		$cloze.prepend(hint);
		this.initHint($cloze);
	}

	initHint = ($cloze: HTMLElement) => {
		let hint = "";
		if(utils.hasCustomHint($cloze)) { 							// if we have attribute: data-cloze-hint then
			hint = utils.getClozeCustomHint($cloze); 				// use it                 
		} else {
			const textContent = utils.getClozeContent($cloze);
			if(this.settings.hintStrategy === HINT_STRATEGY.count) {
				hint = textContent.slice(0, this.settings.hintCount);
			} else if(this.settings.hintStrategy === HINT_STRATEGY.percentage) {
				hint = textContent.slice(0, Math.ceil(textContent.length * this.settings.hintPercentage));
			}
		}
		utils.setClozeHint($cloze, hint);
	}

	// ----------- cloze interaction ------------

	hideClozeContent = (target: HTMLElement | null) => {
		if(!target) return;
		if(!target.getAttribute(ATTRS.hide)) {                         
			target.setAttribute(ATTRS.hide, 'true');     // add attribute: data-cloze-hide: true
		}
		this.updateClozeClass(target);                 			// update class
		this.initHint(target);                 			// reinit hint
	}

	showClozeContent = (target: HTMLElement | null) => {
		if(!target) return;
		if(target.getAttribute(ATTRS.hide)) {      					  
			target.removeAttribute(ATTRS.hide);        					  // remove attribute: data-cloze-hide:true
		}
		this.updateClozeClass(target);
	}

	setClozeOnHover = (target: HTMLElement | null, hoverState: boolean) => {
		if(!target) return;
		if(hoverState) {
			target.setAttribute(ATTRS.hover, 'true');
		} else {
			target.removeAttribute(ATTRS.hover);
		}
		this.updateClozeClass(target);
	}

	updateClozeClass = (target: HTMLElement) => {
		if(target.getAttribute(ATTRS.hover) || !target.getAttribute(ATTRS.hide)) {
			target.classList.remove(CLASSES.colzeHide);
		} else {
			target.classList.add(CLASSES.colzeHide);
		}
	}

	toggleHide(target: HTMLElement | null) {
		if(!target) return;
		const group = target.dataset.clozeGroup;
		const clozes = group === undefined ? [target] : Array.from(target.ownerDocument.querySelectorAll<HTMLElement>(
			`.cloze[data-cloze-group="${CSS.escape(group)}"]`,
		));
		const hide = !target.hasAttribute(ATTRS.hide);
		for (const cloze of clozes) {
			if (hide) this.hideClozeContent(cloze);
			else this.showClozeContent(cloze);
		}
	}

	toggleAllHide(dom: HTMLElement | Document | null = document, hide: boolean) {
		if (dom && this.checkTags()) {
			const marks = dom.querySelectorAll<HTMLElement>('.cloze');
			if (hide) {
				marks.forEach((mark) => {
					this.hideClozeContent(mark);
				})
			} else {
				marks.forEach((mark) => {
					this.showClozeContent(mark);
				})
			}
		}
	}

	togglePageAllHide() {
		const mostRecentLeaf = this.app.workspace.getMostRecentLeaf() as unknown as {containerEl: HTMLElement; view: MarkdownView};
		if (!mostRecentLeaf) return;
		const leafContainer = mostRecentLeaf.containerEl as HTMLElement;
		if (!leafContainer) return;

		const containers = leafContainer.querySelectorAll<HTMLElement>('.markdown-preview-view, .is-live-preview');
		if (!containers.length) return;
		this.isPreviewHide = !this.isPreviewHide;
		containers.forEach(container => this.toggleAllHide(container, this.isPreviewHide));
		this.app.workspace.updateOptions();
		// The visibility flag and Live Preview state are global, including split panes.
		this.visibility.notify('toggle');
	}

	addCloze = (editor: Editor, needHint?: boolean) => {
		const currentStr = editor.getSelection();
		const content = currentStr.replace(/⟦cloze(?::[^⟧]*)?⟧([\s\S]*?)⟦\/cloze⟧/g, "$1");
		const firstColumn = editor.getCursor('from').ch;
		if (needHint) {
			new HintModal(this.app, content, (hint) => {
				editor.replaceSelection(wrapClozeLines(content, firstColumn, hint));
				editor.blur();
			}).open();
		} else {
			editor.replaceSelection(wrapClozeLines(content, firstColumn));
			editor.blur();
		}
	}

	removeCloze = (editor: Editor) => {
		const currentStr = editor.getSelection();
		const newStr = currentStr.replace(/⟦cloze(?::[^⟧]*)?⟧([\s\S]*?)⟦\/cloze⟧/g, "$1");
		editor.replaceSelection(newStr);
	};

	revealMoreHint = ($cloze: HTMLElement) => {
		const currentHint = utils.getClozeCurrentHint($cloze);
		const hintLength = currentHint.length + 3;
		utils.setClozeHint($cloze, utils.getClozeContent($cloze).slice(0, hintLength));
	}
}


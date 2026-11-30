import { Plugin, Menu, Editor, MarkdownView, Notice, finishRenderMath, loadMathJax, renderMath } from 'obsidian';
import lang from './lang';
import DEFAULT_SETTINGS, { ClozePluginSettings, HINT_STRATEGY } from './settings/settingData';
import SettingTab from './settings/settingTab';
import HintModal from './components/modal-hint';
import utils from './utils';
import { ATTRS, CLASSES } from './const';
import clozeEditorExtension from './editor-extension';
import { ReadingClozeUnderlines } from './cloze-underlines';
import { markMathAnswers, prepareMathClozes, PreparedMath, renderCleanMath } from './math-clozes';
import langs from './lang/en';

export default class ClozePlugin extends Plugin {
	settings: ClozePluginSettings;

	isPreviewHide = true;

	async onload() {
		await this.loadSettings();
		this.registerEditorExtension(clozeEditorExtension);
		this.addSettingTab(new SettingTab(this.app, this));
		this.initRibbon();
		this.initEditorMenu();
		this.initCommand();
		this.initMarkdownPostProcessor();
		this.initPageClickEvent();
		this.initNewWindowPageClickEvent();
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
			for (const math of Array.from(element.querySelectorAll<HTMLElement>('.math:not(.is-loaded)'))) {
				const previous = math.previousSibling;
				const next = math.nextSibling;
				const before = previous?.nodeType === Node.TEXT_NODE ? previous.nodeValue ?? '' : '';
				const after = next?.nodeType === Node.TEXT_NODE ? next.nodeValue ?? '' : '';
				const prepared = prepareMathClozes(math.textContent ?? '', before, after);
				if (!prepared) continue;
				preparedMath.set(math, prepared);
				if (previous && before !== prepared.before) previous.nodeValue = prepared.before;
				if (next && after !== prepared.after) next.nodeValue = prepared.after;
				// Render these formulas ourselves so an asynchronous native render
				// can't display the source markers or the temporary TeX.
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
						math.classList.add('cloze-custom');
					}
					math.replaceChildren(rendered);
					math.classList.replace('cloze-math-pending', 'math');
					math.classList.add('is-loaded');
				}
			}

			// Convert markers that surround ordinary Markdown or a whole formula.
			this.transformCustomClozes(element);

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
			const inEditor = host.closest('.markdown-source-view');
			const inReadingView = host.closest('.markdown-preview-view, .markdown-preview-section');
			this.toggleAllHide(element, !inEditor && Boolean(inReadingView || this.isPreviewMode()) && this.isPreviewHide);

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

	// Extract and verify tags - works in both preview and edit mode
	private checkTags(): boolean {
		if (this.settings.selectorTag === '' || this.settings.selectorTag === "#") { // Skip of this feature is not used
			return true;
		}

		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (activeView) {
			const { app, file } = activeView;
			if (file) {
				const cachedMetadata = app.metadataCache.getFileCache(file);
				const tags = (cachedMetadata?.tags || []).map(t => t.tag);
				const frontmatterTags = cachedMetadata?.frontmatter?.tags || [];
				return [...frontmatterTags, ...tags].some((t:string) => {
					if(!t.startsWith('#')) {
						t = '#' + t;
					}
					return t.toLowerCase() === this.settings.selectorTag.toLowerCase();
				});
			}
		}
		return false;
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		this.isPreviewHide = this.settings.defaultHide;
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.isPreviewHide = this.settings.defaultHide;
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

	transformCustomClozes = (element: HTMLElement) => {
		const openPattern = /⟦cloze(?::([^⟧]*))?⟧/;
		const closeToken = '⟦/cloze⟧';
		const blockSelector = 'p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, pre, div';
		const getBlock = (node: Text): Element | HTMLElement => {
			let parent = node.parentElement;
			while (parent && parent !== element && !parent.matches(blockSelector)) {
				parent = parent.parentElement;
			}
			return parent || element;
		};

		// Process one pair at a time so DOM ranges remain valid.
		for (let attempt = 0; attempt < 100; attempt++) {
			const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
				acceptNode: (node) => {
					const parent = (node as Text).parentElement;
					if (!parent || parent.closest('code, pre, script, style, .cloze')) {
						return NodeFilter.FILTER_REJECT;
					}
					return NodeFilter.FILTER_ACCEPT;
				}
			});
			const textNodes: Text[] = [];
			while (walker.nextNode()) textNodes.push(walker.currentNode as Text);

			let start: { node: Text; index: number; token: string; hint?: string } | null = null;
			let end: { node: Text; index: number } | null = null;
			for (const node of textNodes) {
				const value = node.nodeValue || '';
				if (!start) {
					const match = openPattern.exec(value);
					if (match) start = { node, index: match.index, token: match[0], hint: match[1] };
				}
				if (start) {
					const searchFrom = node === start.node ? start.index + start.token.length : 0;
					const closeIndex = value.indexOf(closeToken, searchFrom);
					if (closeIndex >= 0) {
						end = { node, index: closeIndex };
						break;
					}
				}
			}
			if (!start || !end) return;
			if (getBlock(start.node) !== getBlock(end.node)) return;

			const sameTextNode = start.node === end.node;
			const range = document.createRange();
			range.setStart(start.node, start.index + start.token.length);
			range.setEnd(end.node, end.index);
			if (range.collapsed) return;

			const fragment = range.extractContents();
			const cloze = document.createElement('span');
			cloze.className = 'cloze-custom';
			if (start.hint !== undefined) {
				try {
					cloze.setAttribute(ATTRS.hint, decodeURIComponent(start.hint));
				} catch (_) {
					cloze.setAttribute(ATTRS.hint, start.hint);
				}
			}
			cloze.appendChild(fragment);
			range.insertNode(cloze);

			// Extracting the content leaves the delimiter text outside the new span.
			start.node.nodeValue = (start.node.nodeValue || '').replace(start.token, '');
			const closeNode = sameTextNode ? cloze.nextSibling : end.node;
			if (closeNode && closeNode.nodeType === Node.TEXT_NODE) {
				closeNode.nodeValue = (closeNode.nodeValue || '').replace(closeToken, '');
			}
		}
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
		if (target.getAttribute(ATTRS.hide)) {
			this.showClozeContent(target);
		} else {
			this.hideClozeContent(target);
		}
	}

	toggleAllHide(dom: HTMLElement | Document | null = document, hide: boolean) {
		if (dom && this.checkTags()) {
			const marks = dom.querySelectorAll<HTMLElement>(this.clozeSelector());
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

		if (this.isPreviewMode()) {
			const nodeContainers = leafContainer.querySelectorAll<HTMLElement>('.markdown-preview-view');
			nodeContainers.forEach((nodeContainer) => {
				this.toggleAllHide(nodeContainer, !this.isPreviewHide);
			});
			this.isPreviewHide = !this.isPreviewHide;
		}
		// In editing modes Clozes are always visible; the toggle command is intentionally a no-op.
	}

	addCloze = (editor: Editor, needHint?: boolean) => {
		const currentStr = editor.getSelection();
		const content = currentStr.replace(/⟦cloze(?::[^⟧]*)?⟧([\s\S]*?)⟦\/cloze⟧/g, "$1");
		if (needHint) {
			new HintModal(this.app, content, (hint) => {
				const newStr = `⟦cloze:${encodeURIComponent(hint)}⟧${content}⟦/cloze⟧`;
				editor.replaceSelection(newStr);
				editor.blur();
			}).open();
		} else {
			const newStr = `⟦cloze⟧${content}⟦/cloze⟧`;
			editor.replaceSelection(newStr);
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


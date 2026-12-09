import { Plugin, Menu, Editor, MarkdownView, finishRenderMath, loadMathJax, renderMath, TFile, getAllTags } from 'obsidian';
import type { EditorView } from '@codemirror/view';
import lang from './lang';
import DEFAULT_SETTINGS, { ClozePluginSettings, HINT_STRATEGY } from './settings/settingData';
import SettingTab from './settings/settingTab';
import HintModal from './components/modal-hint';
import utils from './utils';
import { ATTRS, CLASSES } from './const';
import clozeEditorExtension, { dispatchClozeEdits } from './editor-extension';
import { ReadingClozeUnderlines, syncClozeHitAreaState } from './cloze-underlines';
import { markMathAnswers, PreparedMath, renderCleanMath, reportMathClozeFallback, setClozeHint } from './math-clozes';
import { prepareReadingClozes, transformAutoBracketClozes } from './reading-clozes';
import {
	ClozeEditPlan,
	SelectionRange,
	hasRemovableCloze,
	inspectAddClozeTarget,
	planAddCloze,
	planRemoveCloze,
	planToggleCloze,
} from './cloze-operations';
import { VisibilityBridge } from './visibility-bridge';

type EditorWithCM = Editor & { cm?: EditorView };

export default class ClozePlugin extends Plugin {
	settings: ClozePluginSettings;

	isPreviewHide = true;

	private readonly attachedDocs = new Map<Document, () => void>();
	private readonly hoveredGroups = new WeakMap<Document, HTMLElement[]>();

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
		this.initDocumentsAndVisibility();
	}

	private initRibbon() {
		this.addRibbonIcon('fish', lang.toggle_cloze, () => {
			if (this.checkTags()) {
				this.togglePageAllHide();
			}
		});
	}

	private getEditorSelections(editor: Editor): SelectionRange[] {
		const list = typeof editor.listSelections === 'function' ? editor.listSelections() : [];
		if (list.length) {
			return list.map(sel => {
				const a = editor.posToOffset(sel.anchor);
				const b = editor.posToOffset(sel.head);
				return a <= b ? { from: a, to: b } : { from: b, to: a };
			});
		}
		const from = editor.posToOffset(editor.getCursor('from'));
		const to = editor.posToOffset(editor.getCursor('to'));
		return [from <= to ? { from, to } : { from: to, to: from }];
	}

	private applyClozePlan(editor: Editor, plan: ClozeEditPlan, applySelection: boolean) {
		if (!plan.changed && !applySelection) return;
		const cm = (editor as EditorWithCM).cm;
		if (cm && typeof dispatchClozeEdits === 'function') {
			dispatchClozeEdits(cm, plan, applySelection);
			return;
		}
		if (plan.edits.length) {
			const descending = plan.edits.slice().sort((a, b) => b.from - a.from);
			for (const edit of descending) {
				editor.replaceRange(
					edit.insert,
					editor.offsetToPos(edit.from),
					editor.offsetToPos(edit.to),
				);
			}
		}
		if (applySelection && plan.resultingSelections.length) {
			const lastSel = plan.resultingSelections[plan.resultingSelections.length - 1];
			editor.setSelection(editor.offsetToPos(lastSel.from), editor.offsetToPos(lastSel.to));
		}
	}

	private initEditorMenu() {
		this.registerEvent(
			this.app.workspace.on('editor-menu', (menu: Menu, editor: Editor): void => {
				if (!this.checkTags()) return;
				const doc = editor.getValue();
				const selections = this.getEditorSelections(editor);
				const hasSelection = selections.some(sel => sel.from !== sel.to);
				const canRemove = hasRemovableCloze(doc, selections);
				const targetInfo = inspectAddClozeTarget(doc, selections);

				if (this.settings.editorMenuAddCloze && (canRemove || (hasSelection && targetInfo.hasTarget))) {
					menu.addItem(item => {
						item
							.setTitle(canRemove ? lang.remove_cloze : lang.add_cloze)
							.onClick(() => {
								this.toggleCloze(editor);
							});
					});
				}
				if (targetInfo.hasTarget && this.settings.editorMenuAddClozeWithHint) {
					menu.addItem(item => {
						item
							.setTitle(lang.add_cloze_with_hint)
							.onClick(() => {
								this.addCloze(editor, true);
							});
					});
				}
			}),
		);
	}

	private initCommand() {
		// Unified toggle command (reuses the 'add-cloze' ID so existing user hotkeys work seamlessly).
		this.addCommand({
			id: 'add-cloze',
			name: lang.toggle_selection_cloze,
			icon: 'fish',
			editorCallback: editor => {
				if (this.checkTags()) {
					this.toggleCloze(editor);
				}
			},
		});

		this.addCommand({
			id: 'add-cloze-with-hint',
			name: lang.add_cloze_with_hint,
			icon: 'fish-symbol',
			editorCallback: editor => {
				if (this.checkTags()) {
					this.addCloze(editor, true);
				}
			},
		});

		this.addCommand({
			id: 'toggle-cloze',
			name: lang.toggle_cloze,
			callback: () => {
				if (this.checkTags()) {
					this.togglePageAllHide();
				}
			},
		});
	}

	private initMarkdownPostProcessor() {
		const preparedMath = new WeakMap<HTMLElement, PreparedMath>();
		this.registerMarkdownPostProcessor((element, context) => {
			if (!this.checkSourceTags(context?.sourcePath)) return;
			for (const [math, prepared] of prepareReadingClozes(element)) {
				preparedMath.set(math, prepared);
				math.classList.replace('math', 'cloze-math-pending');
				math.textContent = '';
			}
		}, -1);

		this.registerMarkdownPostProcessor(async (element, context) => {
			const pendingMath = Array.from(element.querySelectorAll<HTMLElement>('.cloze-math-pending'));
			const enabled = this.checkSourceTags(context?.sourcePath);
			if (!enabled && !pendingMath.length) return;
			const containerEl = (context as typeof context & { containerEl?: HTMLElement }).containerEl;
			const widthHost = containerEl ?? element;
			widthHost.classList.toggle(CLASSES.fixedWidth, this.settings.fixedClozeWidth);

			if (pendingMath.length) {
				await loadMathJax();
				for (const math of pendingMath) {
					const prepared = preparedMath.get(math);
					if (!prepared) continue;
					preparedMath.delete(math);
					let rendered = renderMath(prepared.tex, math.classList.contains('math-block'));
					if (!markMathAnswers(rendered, prepared, true)) {
						// A selection can still cut across TeX groups if manually edited in Source Mode.
						// Keep the original expression rendered cleanly, degrade to whole-formula cloze, and warn.
						reportMathClozeFallback(prepared);
						rendered = renderCleanMath(math, prepared);
						const answer = prepared.answers[0];
						if (answer) {
							math.classList.add('cloze-custom', 'cloze-math-fallback');
							if (lang.math_cloze_fallback_warning) {
								math.setAttribute('title', lang.math_cloze_fallback_warning);
							}
							if (answer.group) math.dataset.clozeGroup = answer.group;
							setClozeHint(math, answer.cloze.hint);
						}
					}
					math.replaceChildren(rendered);
					math.classList.replace('cloze-math-pending', 'math');
					math.classList.add('is-loaded');
				}
			}

			// Safely transform [bracketed] and {curly bracketed} text nodes without touching innerHTML.
			if (this.settings.includeBracketed) {
				this.transformBracketedText(element);
			}
			if (this.settings.includeCurlyBrackets) {
				this.transformCurlyBracketedText(element);
			}

			const selector = this.clozeSelector();
			const candidates = Array.from(element.querySelectorAll<HTMLElement>(selector));
			for (const $cloze of candidates) {
				// Prevent nested clozes (e.g. **bold** inside custom cloze or ***bold italic***).
				const parentCloze = $cloze.parentElement?.closest(selector);
				if (parentCloze && element.contains(parentCloze)) continue;
				// Never turn internal MathJax elements into clozes unless explicitly marked .cloze-custom.
				if (!$cloze.classList.contains('cloze-custom') && $cloze.closest('mjx-container, .math.is-loaded')) continue;
				this.renderCloze($cloze);
			}

			const host = containerEl ?? element;
			const active = this.app.workspace.getActiveViewOfType(MarkdownView);
			const inPreview = host.closest('.markdown-preview-view, .markdown-preview-section, .is-live-preview') ||
				active?.containerEl.querySelector('.is-live-preview') || this.isPreviewMode();
			this.toggleAllHide(element, Boolean(inPreview) && this.isPreviewHide, enabled || pendingMath.length > 0);

			const measuredClozes = Array.from(element.querySelectorAll<HTMLElement>(
				'.cloze-custom.cloze, .cloze:has(.math, mjx-container)',
			));
			let underlines: ReadingClozeUnderlines | null = null;
			if (measuredClozes.length) {
				underlines = new ReadingClozeUnderlines(element, measuredClozes);
				context.addChild(underlines);
			}
			if (pendingMath.length) {
				await finishRenderMath();
				underlines?.refresh();
			}
		});
	}

	private isReadingModeCloze($cloze: HTMLElement): boolean {
		return !$cloze.closest('.markdown-source-view');
	}

	private getGroupClozes($cloze: HTMLElement): HTMLElement[] {
		const group = $cloze.dataset.clozeGroup;
		if (group === undefined) return [$cloze];
		const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
			? CSS.escape(group)
			: group.replace(/["\\]/g, '\\$&');
		const list = Array.from($cloze.ownerDocument.querySelectorAll<HTMLElement>(
			`.cloze[data-cloze-group="${escaped}"]`,
		));
		return list.length ? list : [$cloze];
	}

	private clearHoverForDoc(doc: Document) {
		const prev = this.hoveredGroups.get(doc);
		if (!prev || !prev.length) return;
		for (const cloze of prev) {
			if (cloze.isConnected) this.setClozeOnHover(cloze, false);
		}
		this.hoveredGroups.delete(doc);
	}

	private attachDocument(doc: Document) {
		if (!doc) return;
		if (!this.attachedDocs.has(doc)) {
			const onClick = (event: MouseEvent) => {
				if (event.defaultPrevented || event.button !== 0) return;
				const cloze = utils.getClozeEl(event.target);
				if (!cloze || !this.isReadingModeCloze(cloze)) return;

				if (!utils.isClozeHide(cloze)) {
					const node = event.target as Node | null;
					const targetEl = node ? (node.nodeType === 1 ? (node as Element) : node.parentElement) : null;
					if (targetEl?.closest('a, button, input, summary')) return;
					const selectedText = cloze.ownerDocument.defaultView?.getSelection()?.toString();
					if (selectedText && selectedText.length > 0) return;
				}
				this.toggleHide(cloze);
			};

			const onContextMenu = (event: MouseEvent) => {
				const cloze = utils.getClozeEl(event.target);
				if (!cloze || !this.isReadingModeCloze(cloze)) return;
				this.onRightClick(event, cloze);
			};

			const onMouseOver = (event: MouseEvent) => {
				if (!this.settings.hoverToReveal) {
					this.clearHoverForDoc(doc);
					return;
				}
				const cloze = utils.getClozeEl(event.target);
				const next = cloze && this.isReadingModeCloze(cloze) ? this.getGroupClozes(cloze) : [];
				const prev = this.hoveredGroups.get(doc) ?? [];
				if (prev.length === next.length && prev.every((el, idx) => el === next[idx])) return;

				const nextSet = new Set(next);
				for (const old of prev) {
					if (!nextSet.has(old) && old.isConnected) {
						this.setClozeOnHover(old, false);
					}
				}
				for (const el of next) {
					this.setClozeOnHover(el, true);
				}
				if (next.length) this.hoveredGroups.set(doc, next);
				else this.hoveredGroups.delete(doc);
			};

			const onMouseOut = (event: MouseEvent) => {
				if (!event.relatedTarget) {
					this.clearHoverForDoc(doc);
				}
			};

			doc.addEventListener('click', onClick);
			doc.addEventListener('contextmenu', onContextMenu);
			doc.addEventListener('mouseover', onMouseOver);
			doc.addEventListener('mouseout', onMouseOut);
			this.attachedDocs.set(doc, () => {
				this.clearHoverForDoc(doc);
				doc.removeEventListener('click', onClick);
				doc.removeEventListener('contextmenu', onContextMenu);
				doc.removeEventListener('mouseover', onMouseOver);
				doc.removeEventListener('mouseout', onMouseOut);
			});
		}
		this.visibility.attach(doc);
	}

	private detachDocument(doc: Document) {
		if (!doc) return;
		const cleanup = this.attachedDocs.get(doc);
		if (cleanup) {
			cleanup();
			this.attachedDocs.delete(doc);
		}
		this.visibility.detach(doc);
	}

	private initDocumentsAndVisibility() {
		this.attachDocument(document);
		let active = true;
		const attachExisting = () => {
			if (!active) return;
			for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
				const doc = leaf.view?.containerEl?.ownerDocument;
				if (doc) this.attachDocument(doc);
			}
		};
		attachExisting();
		this.app.workspace.onLayoutReady(attachExisting);
		this.registerEvent(this.app.workspace.on('layout-change', attachExisting));
		this.registerEvent(this.app.workspace.on('window-open', (_workspaceWindow, win) => {
			if (win?.document) this.attachDocument(win.document);
		}));
		this.registerEvent(this.app.workspace.on('window-close', (_workspaceWindow, win) => {
			if (win?.document) this.detachDocument(win.document);
		}));
		this.registerEvent(this.app.metadataCache.on('changed', file => {
			if (this.settings.selectorTag !== '' && this.settings.selectorTag !== '#') {
				this.visibility.notify('availability', file.path);
			}
		}));
		this.register(() => {
			active = false;
			for (const doc of Array.from(this.attachedDocs.keys())) {
				this.detachDocument(doc);
			}
			this.visibility.dispose();
		});
	}

	private onRightClick(event: MouseEvent, $cloze: HTMLElement | null) {
		if (!$cloze) return;
		if (!utils.isClozeHide($cloze)) return;
		if (utils.hasCustomHint($cloze)) return;
		event.preventDefault();
		const menu = new Menu();
		menu.addItem(item =>
			item
				.setTitle(lang.reveal_more_hint)
				.setIcon('snail')
				.onClick(() => {
					this.revealMoreHint($cloze);
				}),
		);
		menu.showAtMouseEvent(event);
	}

	private isPreviewMode(): boolean {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (view == null) return true; // Under canvas mode
		return view.getMode() === 'preview';
	}

	private checkSourceTags(sourcePath?: string): boolean {
		if (sourcePath) {
			const file = this.app.vault.getAbstractFileByPath(sourcePath);
			if (file instanceof TFile) {
				return this.fileHasSelectorTag(file);
			}
		}
		return this.checkTags();
	}

	// Commands follow the active note; post-processor and bridge queries name their own note.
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
	};

	transformBracketedText = (element: HTMLElement) => {
		transformAutoBracketClozes(element, /\[([^[\]\r\n]+)\]/g);
	};

	transformCurlyBracketedText = (element: HTMLElement) => {
		transformAutoBracketClozes(element, /\{([^{}\r\n]+)\}/g);
	};

	renderCloze = ($cloze: HTMLElement) => {
		// Idempotent guard so re-processing never double-wraps .cloze-content or duplicates .cloze-hint.
		if ($cloze.classList.contains(CLASSES.cloze)) return;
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
	};

	initHint = ($cloze: HTMLElement) => {
		let hint = '';
		if (utils.hasCustomHint($cloze)) {
			hint = utils.getClozeCustomHint($cloze);
		} else {
			const chars = Array.from(utils.getClozeContent($cloze));
			if (this.settings.hintStrategy === HINT_STRATEGY.count) {
				hint = chars.slice(0, Math.max(0, this.settings.hintCount)).join('');
			} else if (this.settings.hintStrategy === HINT_STRATEGY.percentage) {
				hint = chars.slice(0, Math.ceil(chars.length * Math.max(0, this.settings.hintPercentage))).join('');
			}
		}
		utils.setClozeHint($cloze, hint);
	};

	// ----------- cloze interaction ------------

	hideClozeContent = (target: HTMLElement | null) => {
		if (!target) return;
		if (!target.getAttribute(ATTRS.hide)) {
			target.setAttribute(ATTRS.hide, 'true');
		}
		this.updateClozeClass(target);
		this.initHint(target);
	};

	showClozeContent = (target: HTMLElement | null) => {
		if (!target) return;
		if (target.getAttribute(ATTRS.hide)) {
			target.removeAttribute(ATTRS.hide);
		}
		this.updateClozeClass(target);
	};

	setClozeOnHover = (target: HTMLElement | null, hoverState: boolean) => {
		if (!target) return;
		if (hoverState) {
			target.setAttribute(ATTRS.hover, 'true');
		} else {
			target.removeAttribute(ATTRS.hover);
		}
		this.updateClozeClass(target);
	};

	updateClozeClass = (target: HTMLElement) => {
		if (target.getAttribute(ATTRS.hover) || !target.getAttribute(ATTRS.hide)) {
			target.classList.remove(CLASSES.colzeHide);
		} else {
			target.classList.add(CLASSES.colzeHide);
		}
		if (typeof syncClozeHitAreaState === 'function') {
			syncClozeHitAreaState(target);
		}
	};

	toggleHide(target: HTMLElement | null) {
		if (!target) return;
		const clozes = this.getGroupClozes(target);
		const hide = !target.hasAttribute(ATTRS.hide);
		for (const cloze of clozes) {
			if (hide) this.hideClozeContent(cloze);
			else this.showClozeContent(cloze);
		}
	}

	toggleAllHide(dom: HTMLElement | Document | null = document, hide: boolean, enabled = this.checkTags()) {
		if (dom && enabled) {
			const marks = dom.querySelectorAll<HTMLElement>('.cloze');
			if (hide) {
				marks.forEach(mark => {
					this.hideClozeContent(mark);
				});
			} else {
				marks.forEach(mark => {
					this.showClozeContent(mark);
				});
			}
		}
	}

	togglePageAllHide() {
		const containerTargets: { container: HTMLElement; enabled: boolean }[] = [];
		const seenContainers = new Set<HTMLElement>();

		const collectFromLeaf = (leaf: { containerEl?: HTMLElement; view?: Partial<MarkdownView> } | null) => {
			const leafContainer = leaf?.containerEl ?? leaf?.view?.containerEl;
			if (!leafContainer || typeof leafContainer.querySelectorAll !== 'function') return;
			const file = leaf?.view?.file ?? null;
			const enabled = file ? this.fileHasSelectorTag(file) : this.checkTags();
			const containers = leafContainer.querySelectorAll<HTMLElement>('.markdown-preview-view, .is-live-preview');
			containers.forEach(container => {
				if (!seenContainers.has(container)) {
					seenContainers.add(container);
					containerTargets.push({ container, enabled });
				}
			});
		};

		const leaves = this.app.workspace.getLeavesOfType('markdown') as unknown as { containerEl?: HTMLElement; view?: Partial<MarkdownView> }[];
		for (const leaf of leaves) collectFromLeaf(leaf);
		const mostRecentLeaf = this.app.workspace.getMostRecentLeaf() as unknown as { containerEl?: HTMLElement; view?: Partial<MarkdownView> } | null;
		collectFromLeaf(mostRecentLeaf);

		if (!containerTargets.length) return;
		this.isPreviewHide = !this.isPreviewHide;
		for (const { container, enabled } of containerTargets) {
			this.toggleAllHide(container, this.isPreviewHide, enabled);
		}
		this.app.workspace.updateOptions();
		// The visibility flag and Live Preview state are global, including split panes.
		this.visibility.notify('toggle');
	}

	toggleCloze = (editor: Editor) => {
		const doc = editor.getValue();
		const selections = this.getEditorSelections(editor);
		const plan = planToggleCloze(doc, selections);
		if (!plan.changed) return;
		this.applyClozePlan(editor, plan, true);
	};

	addCloze = (editor: Editor, needHint?: boolean) => {
		const doc = editor.getValue();
		const selections = this.getEditorSelections(editor);

		if (needHint) {
			const target = inspectAddClozeTarget(doc, selections);
			if (!target.hasTarget) return;
			const capturedSelections = selections.map(sel => ({ ...sel }));
			new HintModal(
				this.app,
				target.previewText,
				hint => {
					const latestDoc = editor.getValue();
					const validSelections = capturedSelections.map(sel => ({
						from: Math.min(sel.from, latestDoc.length),
						to: Math.min(sel.to, latestDoc.length),
					}));
					const plan = planAddCloze(latestDoc, validSelections, { hint, updateHint: true });
					this.applyClozePlan(editor, plan, true);
				},
				target.existingHint,
			).open();
			return;
		}

		const plan = planAddCloze(doc, selections);
		this.applyClozePlan(editor, plan, plan.changed);
	};

	removeCloze = (editor: Editor) => {
		const doc = editor.getValue();
		const selections = this.getEditorSelections(editor);
		const plan = planRemoveCloze(doc, selections);
		if (!plan.changed) return;
		this.applyClozePlan(editor, plan, true);
	};

	revealMoreHint = ($cloze: HTMLElement) => {
		const currentHintChars = Array.from(utils.getClozeCurrentHint($cloze));
		const contentChars = Array.from(utils.getClozeContent($cloze));
		const nextLength = Math.min(contentChars.length, currentHintChars.length + 3);
		utils.setClozeHint($cloze, contentChars.slice(0, nextLength).join(''));
	};
}

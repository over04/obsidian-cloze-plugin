import { Annotation, ChangeSet, ChangeSpec, EditorSelection, EditorState, Prec, Range, StateEffect, Transaction } from '@codemirror/state';
import { finishRenderMath, renderMath } from 'obsidian';
import {
	Decoration,
	DecorationSet,
	EditorView,
	RectangleMarker,
	ViewPlugin,
	ViewUpdate,
	keymap,
	layer,
} from '@codemirror/view';
import { measureUnderlineRows } from './cloze-underlines';
import { markMathAnswers, prepareMathClozes, renderCleanMath, reportMathClozeFallback } from './math-clozes';
import {
	ClozeRange,
	MathRange,
	closeToken,
	extractLineBlockPrefix,
	findDisplayMathRanges,
	findMathRanges,
	parseClozes,
} from './cloze-markers';
import { ClozeEditPlan, DocChange, computeLivePreviewRepairs } from './cloze-operations';
import lang from './lang';

export const clozeOperationAnnotation = Annotation.define<boolean>();

export function dispatchClozeEdits(
	cm: EditorView,
	plan: ClozeEditPlan,
	applySelection: boolean,
): boolean {
	if (!plan.edits.length && !(applySelection && plan.resultingSelections.length)) return false;
	const changes = plan.edits.map(edit => ({ from: edit.from, to: edit.to, insert: edit.insert }));
	const selection = applySelection && plan.resultingSelections.length
		? EditorSelection.create(plan.resultingSelections.map(sel => EditorSelection.range(sel.from, sel.to)))
		: undefined;
	cm.dispatch({
		changes,
		selection,
		annotations: clozeOperationAnnotation.of(true),
		userEvent: 'input.cloze',
	});
	return true;
}

const editorViews = new WeakMap<EditorState, EditorView>();
const refreshClozeView = StateEffect.define<null>();
const mathWidgetSelector = '.math[contenteditable="false"]';

function isLivePreview(view: EditorView): boolean {
	return view.dom.closest('.is-live-preview') !== null;
}

function isEditing(state: EditorState, cloze: ClozeRange): boolean {
	return state.selection.ranges.some(selection => selection.empty
		? selection.head >= cloze.contentFrom && selection.head <= cloze.contentTo
		: selection.from < cloze.contentTo && selection.to > cloze.contentFrom);
}

function isEditingMath(state: EditorState, math: MathRange): boolean {
	return state.selection.ranges.some(selection => selection.from <= math.to && selection.to >= math.from);
}

function clearMathFallbackWarning(widget: HTMLElement | null) {
	if (!widget || widget.dataset.clozeFallbackWarning !== 'true') return;
	delete widget.dataset.clozeFallbackWarning;
	widget.removeAttribute('title');
}

/**
 * Maintain balanced, non-nested cloze markers during Live Preview user edits without
 * blocking plugin commands, undo/redo, whole-cloze deletion, or cut/paste.
 */
const repairClozeMarkers = EditorState.transactionFilter.of(transaction => {
	if (!transaction.docChanged) return transaction;
	if (transaction.annotation(clozeOperationAnnotation)) return transaction;
	if (transaction.annotation(Transaction.remote)) return transaction;
	if (transaction.isUserEvent('undo') || transaction.isUserEvent('redo')) return transaction;

	const userEvent = transaction.annotation(Transaction.userEvent);
	if (!userEvent) return transaction;

	const view = editorViews.get(transaction.startState);
	if (!view || !isLivePreview(view)) return transaction;

	const oldDoc = transaction.startState.doc.toString();
	if (!oldDoc.includes('⟦')) return transaction;

	const changes: DocChange[] = [];
	transaction.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
		changes.push({ fromA, toA, fromB, toB, inserted: inserted.toString() });
	});
	if (!changes.length) return transaction;

	const newDoc = transaction.newDoc.toString();
	const repairs = computeLivePreviewRepairs(oldDoc, newDoc, changes);
	if (!repairs.length) return transaction;

	const repairChangeSet = ChangeSet.of(repairs, transaction.newDoc.length);
	return [
		transaction,
		{
			changes: repairChangeSet,
			selection: transaction.newSelection.map(repairChangeSet, 1),
			annotations: clozeOperationAnnotation.of(true),
			sequential: true,
		},
	];
});

const splitClozesOnEnter = EditorState.transactionFilter.of(transaction => {
	const view = editorViews.get(transaction.startState);
	const event = transaction.annotation(Transaction.userEvent);
	if (!view || !transaction.docChanged || (event !== 'input' && event !== 'input.type')) return transaction;
	if (transaction.annotation(clozeOperationAnnotation)) return transaction;

	const breaks = new Set<number>();
	transaction.changes.iterChanges((_fromA, _toA, fromB, _toB, inserted) => {
		for (let line = 2; line <= inserted.lines; line++) {
			breaks.add(fromB + inserted.line(line).from - 1);
		}
	});
	if (!breaks.size) return transaction;

	const raw = transaction.startState.doc;
	const docStr = raw.toString();
	if (!docStr.includes('⟦')) return transaction;

	const clozes = parseClozes(docStr, { skipCode: true });
	if (!clozes.length) return transaction;
	const displayMath = findDisplayMathRanges(docStr);

	const nextSelections = transaction.newSelection.ranges;

	// Group cursors by their enclosing cloze so multiple cursors in the same cloze never produce overlapping edits.
	const byCloze = new Map<ClozeRange, { selection: { from: number; to: number }; nextHead: number; splitAt: number }[]>();
	for (const [index, selection] of transaction.startState.selection.ranges.entries()) {
		const next = nextSelections[index];
		if (!next?.empty) continue;
		const cloze = clozes.find(range => selection.from >= range.contentFrom && selection.to <= range.contentTo);
		if (!cloze) continue;
		// Do not split clozes inside $$...$$ display math blocks (breaks multi-line LaTeX environments).
		if (displayMath.some(m => m.innerFrom <= selection.from && selection.to <= m.innerTo)) continue;

		const splitAt = transaction.newDoc.lineAt(next.head).from - 1;
		if (!breaks.has(splitAt)) continue;

		const list = byCloze.get(cloze);
		const entry = { selection: { from: selection.from, to: selection.to }, nextHead: next.head, splitAt };
		if (list) list.push(entry);
		else byCloze.set(cloze, [entry]);
	}

	if (!byCloze.size) return transaction;

	const edits: ChangeSpec[] = [];
	for (const [cloze, entries] of byCloze.entries()) {
		entries.sort((a, b) => a.selection.from - b.selection.from);
		const open = raw.sliceString(cloze.from, cloze.contentFrom);

		const first = entries[0];
		const last = entries[entries.length - 1];
		const left = raw.sliceString(cloze.contentFrom, first.selection.from).trim();
		const right = raw.sliceString(last.selection.to, cloze.contentTo).trim();

		if (left) {
			edits.push({ from: first.splitAt, insert: closeToken });
		} else {
			const from = transaction.changes.mapPos(cloze.from, 1);
			edits.push({ from, to: from + open.length });
		}

		// Middle segments when multiple cursors hit Enter in the same cloze.
		for (let i = 0; i < entries.length - 1; i++) {
			const middle = raw.sliceString(entries[i].selection.to, entries[i + 1].selection.from).trim();
			if (middle) {
				edits.push({ from: entries[i].nextHead, insert: open });
				edits.push({ from: entries[i + 1].splitAt, insert: closeToken });
			}
		}

		if (right) {
			edits.push({ from: last.nextHead, insert: open });
		} else {
			const from = transaction.changes.mapPos(cloze.contentTo, 1);
			edits.push({ from, to: from + closeToken.length });
		}
	}
	if (!edits.length) return transaction;

	const changes = ChangeSet.of(edits, transaction.newDoc.length);
	return [
		transaction,
		{
			changes,
			selection: transaction.newSelection.map(changes, 1),
			annotations: clozeOperationAnnotation.of(true),
			sequential: true,
		},
	];
});

function previousCodePointPosition(doc: string, position: number): number {
	if (position <= 0) return 0;
	const code = doc.charCodeAt(position - 1);
	if (code >= 0xdc00 && code <= 0xdfff && position >= 2) {
		const high = doc.charCodeAt(position - 2);
		if (high >= 0xd800 && high <= 0xdbff) return position - 2;
	}
	return position - 1;
}

function nextCodePointPosition(doc: string, position: number): number {
	const codePoint = doc.codePointAt(position);
	if (codePoint === undefined) return position;
	return position + (codePoint > 0xffff ? 2 : 1);
}

// At cloze boundaries in Live Preview:
// - At contentTo / to: delete last content char (and remove the empty cloze shell if that was the last char).
// - At contentFrom: delete the character before the hidden opening marker so the cursor never gets stuck.
function handleClozeBackspace(view: EditorView): boolean {
	if (!isLivePreview(view)) return false;
	const state = view.state;
	const selection = state.selection.main;
	if (!selection.empty) return false;

	const doc = state.doc.toString();
	if (!doc.includes('⟦')) return false;
	const clozes = parseClozes(doc, { skipCode: true });

	const atEnd = clozes.find(range => selection.head === range.contentTo || selection.head === range.to);
	if (atEnd) {
		if (atEnd.contentTo <= atEnd.contentFrom) {
			view.dispatch({
				changes: { from: atEnd.from, to: atEnd.to },
				selection: { anchor: atEnd.from },
				annotations: clozeOperationAnnotation.of(true),
				userEvent: 'delete.backward',
			});
			return true;
		}
		const from = previousCodePointPosition(doc, atEnd.contentTo);
		if (from <= atEnd.contentFrom) {
			// Removing the last remaining character removes the empty cloze cleanly.
			view.dispatch({
				changes: { from: atEnd.from, to: atEnd.to },
				selection: { anchor: atEnd.from },
				annotations: clozeOperationAnnotation.of(true),
				userEvent: 'delete.backward',
			});
			return true;
		}
		view.dispatch({
			changes: { from, to: atEnd.contentTo },
			selection: { anchor: from },
			annotations: clozeOperationAnnotation.of(true),
			userEvent: 'delete.backward',
		});
		return true;
	}

	const atStart = clozes.find(range => selection.head === range.contentFrom);
	if (atStart) {
		if (atStart.from === 0) return true;
		const adjacentPrev = clozes.find(range => range.to === atStart.from);
		if (adjacentPrev) {
			if (adjacentPrev.contentTo <= adjacentPrev.contentFrom) {
				view.dispatch({
					changes: { from: adjacentPrev.from, to: adjacentPrev.to },
					selection: { anchor: adjacentPrev.from },
					annotations: clozeOperationAnnotation.of(true),
					userEvent: 'delete.backward',
				});
				return true;
			}
			const prevChar = previousCodePointPosition(doc, adjacentPrev.contentTo);
			if (prevChar <= adjacentPrev.contentFrom) {
				view.dispatch({
					changes: { from: adjacentPrev.from, to: adjacentPrev.to },
					selection: { anchor: adjacentPrev.from },
					annotations: clozeOperationAnnotation.of(true),
					userEvent: 'delete.backward',
				});
			} else {
				view.dispatch({
					changes: { from: prevChar, to: adjacentPrev.contentTo },
					selection: { anchor: prevChar },
					annotations: clozeOperationAnnotation.of(true),
					userEvent: 'delete.backward',
				});
			}
			return true;
		}
		const prev = previousCodePointPosition(doc, atStart.from);
		const openLen = atStart.contentFrom - atStart.from;
		view.dispatch({
			changes: { from: prev, to: atStart.from },
			selection: { anchor: prev + openLen },
			annotations: clozeOperationAnnotation.of(true),
			userEvent: 'delete.backward',
		});
		return true;
	}

	return false;
}

// At cloze boundaries in Live Preview:
// - At from / contentFrom: delete first content char (and remove the empty cloze shell if that was the last char).
// - At contentTo: delete the character after the hidden closing marker so the cursor never gets stuck.
function handleClozeDelete(view: EditorView): boolean {
	if (!isLivePreview(view)) return false;
	const state = view.state;
	const selection = state.selection.main;
	if (!selection.empty) return false;

	const doc = state.doc.toString();
	if (!doc.includes('⟦')) return false;
	const clozes = parseClozes(doc, { skipCode: true });

	const atStart = clozes.find(range => selection.head === range.from || selection.head === range.contentFrom);
	if (atStart) {
		if (atStart.contentTo <= atStart.contentFrom) {
			view.dispatch({
				changes: { from: atStart.from, to: atStart.to },
				selection: { anchor: atStart.from },
				annotations: clozeOperationAnnotation.of(true),
				userEvent: 'delete.forward',
			});
			return true;
		}
		const to = nextCodePointPosition(doc, atStart.contentFrom);
		if (to >= atStart.contentTo) {
			view.dispatch({
				changes: { from: atStart.from, to: atStart.to },
				selection: { anchor: atStart.from },
				annotations: clozeOperationAnnotation.of(true),
				userEvent: 'delete.forward',
			});
			return true;
		}
		view.dispatch({
			changes: { from: atStart.contentFrom, to },
			selection: { anchor: atStart.contentFrom },
			annotations: clozeOperationAnnotation.of(true),
			userEvent: 'delete.forward',
		});
		return true;
	}

	const atEnd = clozes.find(range => selection.head === range.contentTo);
	if (atEnd) {
		if (atEnd.to >= doc.length) return true;
		const adjacentNext = clozes.find(range => range.from === atEnd.to);
		if (adjacentNext) {
			if (adjacentNext.contentTo <= adjacentNext.contentFrom) {
				view.dispatch({
					changes: { from: adjacentNext.from, to: adjacentNext.to },
					selection: { anchor: atEnd.contentTo },
					annotations: clozeOperationAnnotation.of(true),
					userEvent: 'delete.forward',
				});
				return true;
			}
			const nextChar = nextCodePointPosition(doc, adjacentNext.contentFrom);
			if (nextChar >= adjacentNext.contentTo) {
				view.dispatch({
					changes: { from: adjacentNext.from, to: adjacentNext.to },
					selection: { anchor: atEnd.contentTo },
					annotations: clozeOperationAnnotation.of(true),
					userEvent: 'delete.forward',
				});
			} else {
				view.dispatch({
					changes: { from: adjacentNext.contentFrom, to: nextChar },
					selection: { anchor: atEnd.contentTo },
					annotations: clozeOperationAnnotation.of(true),
					userEvent: 'delete.forward',
				});
			}
			return true;
		}
		const next = nextCodePointPosition(doc, atEnd.to);
		view.dispatch({
			changes: { from: atEnd.to, to: next },
			selection: { anchor: atEnd.contentTo },
			annotations: clozeOperationAnnotation.of(true),
			userEvent: 'delete.forward',
		});
		return true;
	}

	return false;
}

function sameVisualPosition(view: EditorView, first: number, second: number, side: -1 | 1): boolean {
	const a = view.coordsAtPos(first, side);
	const b = view.coordsAtPos(second, side);
	return a !== null && b !== null &&
		Math.abs(a.left - b.left) < 0.5 && a.top < b.bottom && b.top < a.bottom;
}

function handleClozeClipboard(event: ClipboardEvent, view: EditorView, isCut: boolean): boolean {
	if (!isLivePreview(view) || !view.hasFocus || !event.clipboardData) return false;

	const selections = view.state.selection.ranges.filter(range => !range.empty);
	if (!selections.length) return false;

	const doc = view.state.doc.toString();
	const clozes = parseClozes(doc, { skipCode: true });
	if (!clozes.length) return false;

	let adjusted = false;
	const cutRanges: { from: number; to: number }[] = [];

	const copied = selections.map(({ from, to }) => {
		let text = '';
		let position = from;
		let cutFrom = from;
		let cutTo = to;

		for (const cloze of clozes) {
			if (cloze.to <= from) continue;
			if (cloze.from >= to) break;

			text += doc.slice(position, Math.max(position, cloze.from));
			const content = doc.slice(cloze.contentFrom, cloze.contentTo);
			const first = cloze.contentTo - content.trimStart().length;
			const last = cloze.contentFrom + content.trimEnd().length;
			// Hidden Markdown syntax can give two source offsets the same visible edge.
			const coversContent = first < last &&
				(from <= first || sameVisualPosition(view, first, from, 1)) &&
				(to >= last || sameVisualPosition(view, last, to, -1));
			if (coversContent || (from <= cloze.from && to >= cloze.to)) {
				text += doc.slice(cloze.from, cloze.to);
				cutFrom = Math.min(cutFrom, cloze.from);
				cutTo = Math.max(cutTo, cloze.to);
			} else {
				const start = Math.max(from, cloze.contentFrom);
				const end = Math.min(to, cloze.contentTo);
				if (start < end) text += doc.slice(start, end);
			}
			position = Math.min(to, cloze.to);
		}
		text += doc.slice(position, to);
		adjusted ||= text !== doc.slice(from, to);
		cutRanges.push({ from: cutFrom, to: cutTo });
		return text;
	});

	if (!adjusted) return false;
	const lineBreak = view.state.lineBreak;
	event.clipboardData.clearData();
	event.clipboardData.setData('text/plain', copied.join('\n').replace(/\n/g, lineBreak));

	if (isCut) {
		cutRanges.sort((a, b) => a.from - b.from);
		const merged: { from: number; to: number }[] = [];
		for (const r of cutRanges) {
			const prev = merged[merged.length - 1];
			if (prev && r.from <= prev.to) prev.to = Math.max(prev.to, r.to);
			else merged.push({ ...r });
		}
		const changes = ChangeSet.of(merged.map(r => ({ from: r.from, to: r.to, insert: '' })), view.state.doc.length);
		const newRanges = merged.map(r => EditorSelection.cursor(changes.mapPos(r.from, -1)));
		view.dispatch({
			changes,
			selection: EditorSelection.create(newRanges),
			userEvent: 'delete.cut',
		});
	}
	return true;
}

interface MeasuredGroup {
	fragments: HTMLElement[];
	editing: boolean;
	warning: boolean;
}

function getClozeLineKey(doc: string, cloze: ClozeRange, pos: number): string | undefined {
	if (pos < cloze.contentFrom || pos > cloze.contentTo) return undefined;
	const content = doc.slice(cloze.contentFrom, cloze.contentTo);
	const lines = content.split('\n');
	let offset = 0;
	for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
		const line = lines[lineIdx];
		const lineFrom = cloze.contentFrom + offset;
		const lineTo = lineFrom + line.length;
		if (pos >= lineFrom && pos <= lineTo) {
			const prefixLen = lineIdx > 0 ? extractLineBlockPrefix(line).length : 0;
			const rest = line.slice(prefixLen);
			const firstRel = rest.search(/\S/);
			return firstRel >= 0 ? String(lineFrom + prefixLen + firstRel) : undefined;
		}
		offset += line.length + 1;
	}
	return undefined;
}

export function belongsToEditor(el: Element, view: EditorView): boolean {
	return el.closest('.cm-content') === view.contentDOM;
}

function collectLivePreviewClozeGroups(view: EditorView): MeasuredGroup[] {
	const groups = new Map<string, MeasuredGroup>();
	for (const fragment of Array.from(view.contentDOM.querySelectorAll<HTMLElement>('[data-cloze-line]'))) {
		if (!belongsToEditor(fragment, view)) continue;
		const line = fragment.dataset.clozeLine;
		if (line === undefined) continue;
		const editing = fragment.classList.contains('cm-cloze-cursor-inside');
		const group = groups.get(line);
		if (group) {
			group.fragments.push(fragment);
			if (editing) group.editing = true;
		} else {
			groups.set(line, { fragments: [fragment], editing, warning: false });
		}
	}

	const standalone: MeasuredGroup[] = [];
	const mathAnswers = view.contentDOM.querySelectorAll<HTMLElement>(
		`${mathWidgetSelector} .cloze-math-content, ${mathWidgetSelector} .cm-cloze-enclosed-math`,
	);
	for (const answer of Array.from(mathAnswers)) {
		if (!belongsToEditor(answer, view)) continue;
		// Skip math already inside a [data-cloze-line] fragment so it is never measured or underlined twice.
		if (answer.closest('[data-cloze-line]')) continue;
		const editing = answer.dataset.clozeEditing === 'true';
		const warning = answer.classList.contains('cloze-math-fallback');
		const lineKey = answer.dataset.clozeLineKey;
		if (lineKey !== undefined) {
			const group = groups.get(lineKey);
			if (group) {
				group.fragments.push(answer);
				if (editing) group.editing = true;
				if (warning) group.warning = true;
				continue;
			}
		}
		standalone.push({ fragments: [answer], editing, warning });
	}
	return [...groups.values(), ...standalone];
}

const clozeHighlightLayer = layer({
	above: false,
	class: 'cm-cloze-highlights',
	update: update =>
		update.selectionSet ||
		update.transactions.some(transaction => transaction.effects.some(effect => effect.is(refreshClozeView))),
	markers(view) {
		const layerEl = view.scrollDOM.querySelector(':scope > .cm-cloze-highlights');
		if (!layerEl || !isLivePreview(view)) return [];

		const origin = layerEl.getBoundingClientRect();
		// CodeMirror LayerView.scale() already applies transform: scale(1/scaleX, 1/scaleY) on layerEl,
		// so viewport rect deltas from origin map 1:1 to layer CSS coordinates without dividing by view.scale.
		const padX = 2 * view.scaleX;
		return collectLivePreviewClozeGroups(view)
			.filter(group => group.editing)
			.flatMap(group =>
				measureUnderlineRows(group.fragments).map(row => new RectangleMarker(
					'cloze-highlight-row',
					row.left - origin.left - padX,
					row.top - origin.top,
					(row.right - row.left) + padX * 2,
					Math.max(1, row.underline - row.top),
				)),
			);
	},
});

const clozeUnderlineLayer = layer({
	above: true,
	class: 'cm-cloze-underlines',
	update: update =>
		update.selectionSet ||
		update.transactions.some(transaction => transaction.effects.some(effect => effect.is(refreshClozeView))),
	markers(view) {
		const layerEl = view.scrollDOM.querySelector(':scope > .cm-cloze-underlines');
		if (!layerEl || !isLivePreview(view)) return [];

		const origin = layerEl.getBoundingClientRect();
		return collectLivePreviewClozeGroups(view).flatMap(group =>
			measureUnderlineRows(group.fragments).map(row => new RectangleMarker(
				group.warning ? 'cloze-underline-row cloze-underline-warning' : 'cloze-underline-row',
				row.left - origin.left,
				row.underline - origin.top,
				row.right - row.left,
				0,
			)),
		);
	},
});

class ClozeEditorView {
	decorations: DecorationSet = Decoration.none;
	atomicRanges: DecorationSet = Decoration.none;
	private readonly domObserver: MutationObserver;
	private readonly renderedMath = new WeakMap<Element, { original: Element; tex: string }>();
	private readonly activeMath = new Set<Element>();
	private modeContainer: Element | null = null;
	private livePreview = false;
	private masked = false;
	private clozes: ClozeRange[] = [];
	private destroyed = false;
	private refreshQueued = false;

	constructor(private readonly view: EditorView, private readonly hideAnswers: () => boolean) {
		editorViews.set(view.state, view);
		this.rebuild(view);
		this.domObserver = new MutationObserver(records => {
			if (this.livePreview !== isLivePreview(view)) {
				this.queueRefresh();
			}
			if (records.some(({ target }) => {
				const el = target as Element;
				return Boolean(el.matches?.(mathWidgetSelector) && belongsToEditor(el, view));
			})) {
				this.docViewUpdate(view);
			}
		});
		this.observeEditor();
	}

	private queueRefresh() {
		if (this.refreshQueued || this.destroyed) return;
		this.refreshQueued = true;
		requestAnimationFrame(() => {
			this.refreshQueued = false;
			if (!this.destroyed) {
				this.docViewUpdate(this.view);
				this.view.dispatch({ effects: refreshClozeView.of(null) });
			}
		});
	}

	update(update: ViewUpdate) {
		editorViews.set(update.state, update.view);
		const livePreviewChanged = this.livePreview !== isLivePreview(update.view);
		const maskedChanged = this.masked !== this.hideAnswers();
		if (update.docChanged || update.viewportChanged || update.selectionSet || livePreviewChanged || maskedChanged) {
			this.rebuild(update.view);
			if (livePreviewChanged || maskedChanged || (update.selectionSet && this.activeMath.size > 0)) {
				this.queueRefresh();
			}
		}
	}

	private observeEditor() {
		const container = this.view.dom.closest('.markdown-source-view');
		if (this.modeContainer === container && container) return;
		this.domObserver.disconnect();
		this.domObserver.observe(this.view.contentDOM, { childList: true, subtree: true });
		if (container) this.domObserver.observe(container, { attributes: true, attributeFilter: ['class'] });
		this.modeContainer = container;
	}

	docViewUpdate(view: EditorView) {
		this.observeEditor();
		if (!isLivePreview(view)) {
			this.restoreAllMath();
			return;
		}

		const hasClozes = this.clozes.length > 0;
		if (!hasClozes && this.activeMath.size === 0) return;

		let changed = false;
		const seenMath = new Set<Element>();

		for (const widget of Array.from(view.contentDOM.querySelectorAll<HTMLElement>(mathWidgetSelector))) {
			if (!belongsToEditor(widget, view)) continue;
			const current = widget.querySelector('mjx-container');
			const parent = widget.parentElement;
			if (!current || !parent) continue;

			const index = Array.from(parent.childNodes).indexOf(widget);
			if (index < 0) continue;

			let from: number;
			let to: number;
			try {
				from = view.posAtDOM(parent, index);
				to = view.posAtDOM(parent, index + 1);
			} catch {
				continue;
			}
			if (from > to) continue;

			const rawSource = view.state.sliceDoc(from, to);
			const source = rawSource.trim();
			const previous = this.renderedMath.get(current);

			// Case 1: Math source does not contain cloze markers directly, but may be enclosed inside an outer cloze.
			if (!source.includes('⟦')) {
				clearMathFallbackWarning(widget);
				if (previous) {
					current.replaceWith(previous.original);
					this.activeMath.delete(current);
					changed = true;
				}
				const target = previous ? previous.original : current;
				const enclosing = this.clozes.find(c => c.contentFrom <= from && to <= c.contentTo);
				if (enclosing) {
					const editing = isEditing(view.state, enclosing);
					target.classList.add('cm-cloze-enclosed-math');
					target.classList.toggle('cm-cloze-hidden', this.masked && !editing);
					if (target instanceof HTMLElement) {
						if (editing) target.dataset.clozeEditing = 'true';
						else delete target.dataset.clozeEditing;
						const lineKey = getClozeLineKey(view.state.doc.toString(), enclosing, from);
						if (lineKey !== undefined) target.dataset.clozeLineKey = lineKey;
						else delete target.dataset.clozeLineKey;
					}
					this.activeMath.add(target);
					seenMath.add(target);
				} else if (target.classList.contains('cm-cloze-enclosed-math')) {
					target.classList.remove('cm-cloze-enclosed-math', 'cm-cloze-hidden');
					if (target instanceof HTMLElement) {
						delete target.dataset.clozeEditing;
						delete target.dataset.clozeLineKey;
					}
					this.activeMath.delete(target);
					changed = true;
				}
				continue;
			}

			// Case 2: Math source itself contains cloze markers ($...⟦cloze⟧...$ or $$...$$).
			current.classList.remove('cm-cloze-enclosed-math', 'cm-cloze-hidden');
			const delimiter = source.startsWith('$$') ? '$$' : '$';
			if (!source.startsWith(delimiter) || !source.endsWith(delimiter) || source.length < delimiter.length * 2) {
				continue;
			}
			const contentFrom = from + rawSource.length - rawSource.trimStart().length + delimiter.length;
			const prepared = prepareMathClozes(source.slice(delimiter.length, -delimiter.length), contentFrom, this.clozes);

			if (!prepared || previous?.tex === prepared.tex) {
				if (!prepared && previous) {
					clearMathFallbackWarning(widget);
					current.replaceWith(previous.original);
					this.activeMath.delete(current);
					changed = true;
				}
				if (prepared) {
					this.maskMathAnswers(current, prepared.answers.map(answer => answer.cloze));
					this.activeMath.add(current);
					seenMath.add(current);
				}
				continue;
			}

			let math = renderMath(prepared.tex, delimiter === '$$');
			if (!markMathAnswers(math, prepared, false)) {
				reportMathClozeFallback(prepared);
				math = renderCleanMath(widget, prepared);
				const fallbackRoot = math.querySelector('mjx-math, svg');
				if (prepared.answers.length && fallbackRoot) {
					fallbackRoot.classList.add('cloze-math-content', 'cloze-math-fallback');
				}
				widget.dataset.clozeFallbackWarning = 'true';
				if (lang?.math_cloze_fallback_warning) {
					widget.setAttribute('title', lang.math_cloze_fallback_warning);
				}
			} else {
				clearMathFallbackWarning(widget);
			}
			this.maskMathAnswers(math, prepared.answers.map(answer => answer.cloze));
			this.renderedMath.set(math, { original: previous?.original ?? current, tex: prepared.tex });
			current.replaceWith(math);
			this.activeMath.delete(current);
			this.activeMath.add(math);
			seenMath.add(math);
			changed = true;
		}

		// Prune detached math elements from activeMath.
		for (const el of Array.from(this.activeMath)) {
			if (!el.isConnected) this.activeMath.delete(el);
			else if (!seenMath.has(el) && !hasClozes) {
				clearMathFallbackWarning(el.closest<HTMLElement>(mathWidgetSelector));
				const original = this.renderedMath.get(el)?.original;
				if (original) el.replaceWith(original);
				else {
					el.classList.remove('cm-cloze-enclosed-math', 'cm-cloze-hidden');
					if (el instanceof HTMLElement) {
						delete el.dataset.clozeEditing;
						delete el.dataset.clozeLineKey;
					}
				}
				this.activeMath.delete(el);
				changed = true;
			}
		}

		if (changed) {
			void finishRenderMath().then(() => {
				this.queueRefresh();
			});
		}
	}

	private restoreAllMath() {
		for (const el of Array.from(this.activeMath)) {
			clearMathFallbackWarning(el.closest<HTMLElement>(mathWidgetSelector));
			const original = this.renderedMath.get(el)?.original;
			if (original && el.isConnected) {
				el.replaceWith(original);
			} else {
				el.classList.remove('cm-cloze-enclosed-math', 'cm-cloze-hidden');
				if (el instanceof HTMLElement) {
					delete el.dataset.clozeEditing;
					delete el.dataset.clozeLineKey;
				}
			}
		}
		this.activeMath.clear();
	}

	private maskMathAnswers(math: Element, clozes: ClozeRange[]) {
		const answers = Array.from(math.querySelectorAll<HTMLElement>('.cloze-math-content'));
		for (const [index, answer] of answers.entries()) {
			const mappedIndex = answer.dataset.clozeAnswerIndex !== undefined
				? Number(answer.dataset.clozeAnswerIndex)
				: answers.length === clozes.length ? index : -1;
			const targetCloze = mappedIndex >= 0 && mappedIndex < clozes.length ? clozes[mappedIndex] : undefined;
			const editing = targetCloze
				? isEditing(this.view.state, targetCloze)
				: clozes.some(cloze => isEditing(this.view.state, cloze));
			answer.classList.toggle('cm-cloze-hidden', this.masked && !editing);
			if (editing) answer.dataset.clozeEditing = 'true';
			else delete answer.dataset.clozeEditing;
		}
	}

	destroy() {
		this.destroyed = true;
		this.domObserver.disconnect();
		this.restoreAllMath();
		for (const math of Array.from(this.view.contentDOM.querySelectorAll(`${mathWidgetSelector} mjx-container`))) {
			if (!belongsToEditor(math, this.view)) continue;
			clearMathFallbackWarning(math.closest<HTMLElement>(mathWidgetSelector));
			const original = this.renderedMath.get(math)?.original;
			if (original) math.replaceWith(original);
		}
	}

	private rebuild(view: EditorView) {
		this.livePreview = isLivePreview(view);
		this.masked = this.hideAnswers();
		if (!this.livePreview) {
			this.clozes = [];
			this.decorations = Decoration.none;
			this.atomicRanges = Decoration.none;
			return;
		}

		const doc = view.state.doc.toString();
		this.clozes = parseClozes(doc, { skipCode: true });
		const mathRanges = findMathRanges(doc);

		// Only place valid paired markers into atomicRanges so orphaned/malformed markers stay editable.
		const atomicList: Range<Decoration>[] = [];
		const decorations: Range<Decoration>[] = [];

		for (const cloze of this.clozes) {
			// While the cursor is inside or touching a $...$ / $$...$$ formula, Obsidian expands
			// the formula into raw LaTeX source; keep clozes inside it visibly highlighted instead
			// of turning raw TeX into invisible blank underlines.
			const inExpandedMath = mathRanges.some(
				math => cloze.from < math.to && cloze.to > math.from && isEditingMath(view.state, math),
			);
			const cursorInside = isEditing(view.state, cloze) || inExpandedMath;
			const stateClass = cursorInside ? ' cm-cloze-cursor-inside' : this.masked ? ' cm-cloze-hidden' : '';

			const openReplace = Decoration.replace({}).range(cloze.from, cloze.contentFrom);
			const closeReplace = Decoration.replace({}).range(cloze.contentTo, cloze.to);
			atomicList.push(openReplace, closeReplace);
			decorations.push(openReplace);

			if (cloze.contentTo > cloze.contentFrom) {
				// Keep each visual underline on its own line and preserve Markdown block prefixes on subsequent lines.
				const content = doc.slice(cloze.contentFrom, cloze.contentTo);
				const lines = content.split('\n');
				let offset = 0;
				for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
					const line = lines[lineIdx];
					const lineFrom = cloze.contentFrom + offset;
					const prefixLen = lineIdx > 0 ? extractLineBlockPrefix(line).length : 0;
					const rest = line.slice(prefixLen);
					const firstRel = rest.search(/\S/);
					let lastRel = rest.length;
					while (firstRel >= 0 && lastRel > firstRel && /\s/.test(rest.charAt(lastRel - 1))) {
						lastRel--;
					}
					const textFrom = lineFrom + prefixLen + firstRel;
					const textTo = lineFrom + prefixLen + lastRel;

					if (firstRel >= 0 && textTo > textFrom) {
						decorations.push(Decoration.mark({
							class: 'cm-cloze-content' + stateClass,
							attributes: { 'data-cloze-line': String(textFrom) },
							// Replacements such as MathJax widgets can meet either boundary.
							inclusive: true,
						}).range(textFrom, textTo));
					}
					offset += line.length + 1;
				}
			}
			decorations.push(closeReplace);
		}
		this.atomicRanges = Decoration.set(atomicList, true);
		this.decorations = Decoration.set(decorations, true);
	}
}

export default function clozeEditorExtension(hideAnswers: () => boolean) {
	return [
		repairClozeMarkers,
		splitClozesOnEnter,
		Prec.high(EditorView.domEventHandlers({
			copy: (event, view) => handleClozeClipboard(event, view, false),
			cut: (event, view) => handleClozeClipboard(event, view, true),
		})),
		clozeHighlightLayer,
		clozeUnderlineLayer,
		Prec.highest(keymap.of([
			{ key: 'Backspace', run: handleClozeBackspace },
			{ key: 'Delete', run: handleClozeDelete },
		])),
		ViewPlugin.define(view => new ClozeEditorView(view, hideAnswers), {
			decorations: value => value.decorations,
			provide: plugin => EditorView.atomicRanges.of(
				view => isLivePreview(view) ? view.plugin(plugin)?.atomicRanges ?? Decoration.none : Decoration.none,
			),
		}),
	];
}

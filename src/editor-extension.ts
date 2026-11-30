import { EditorState, Prec, StateEffect } from '@codemirror/state';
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
import { markMathAnswers, prepareMathClozes, renderCleanMath } from './math-clozes';

const CLOSE_TOKEN = '⟦/cloze⟧';
const editorViews = new WeakMap<EditorState, EditorView>();

interface ClozeRange {
	from: number;
	contentFrom: number;
	contentTo: number;
	to: number;
}

interface MarkerRange {
	from: number;
	to: number;
}

function parseMarkerRanges(doc: string): MarkerRange[] {
	const markers: MarkerRange[] = [];
	const pattern = /⟦cloze(?::[^⟧]*)?⟧|⟦\/cloze⟧/g;
	let match: RegExpExecArray | null;

	while ((match = pattern.exec(doc)) !== null) {
		markers.push({ from: match.index, to: match.index + match[0].length });
	}
	return markers;
}

function parseClozes(doc: string): ClozeRange[] {
	const clozes: ClozeRange[] = [];
	const openPattern = /⟦cloze(?::[^⟧]*)?⟧/g;
	let match: RegExpExecArray | null;

	while ((match = openPattern.exec(doc)) !== null) {
		const contentFrom = match.index + match[0].length;
		const closeFrom = doc.indexOf(CLOSE_TOKEN, contentFrom);
		const nextOpen = doc.indexOf('⟦cloze', contentFrom);
		if (closeFrom < 0 || (nextOpen >= 0 && nextOpen < closeFrom)) continue;

		clozes.push({
			from: match.index,
			contentFrom,
			contentTo: closeFrom,
			to: closeFrom + CLOSE_TOKEN.length,
		});
		openPattern.lastIndex = closeFrom + CLOSE_TOKEN.length;
	}
	return clozes;
}

// Protect marker text without interfering with normal editor commands.
// If a transaction preserves the complete marker sequence, allow it unchanged.
// Markdown Enter commands may rewrite list prefixes or surrounding line content
// while keeping the hidden markers intact.
const protectClozeMarkers = EditorState.changeFilter.of((transaction) => {
	if (!transaction.docChanged) return true;
	const view = editorViews.get(transaction.startState);
	if (!view || !isLivePreview(view)) return true;

	const originalDoc = transaction.startState.doc.toString();
	const markers = parseMarkerRanges(originalDoc);
	if (markers.length === 0) return true;

	const markerPattern = /⟦cloze(?::[^⟧]*)?⟧|⟦[/]cloze⟧/g;
	const originalTokens = Array.from(originalDoc.matchAll(markerPattern), match => match[0]);
	const updatedTokens = Array.from(transaction.newDoc.toString().matchAll(markerPattern), match => match[0]);
	if (
		originalTokens.length === updatedTokens.length &&
		originalTokens.every((token, index) => token === updatedTokens[index])
	) {
		return true;
	}

	const protectedRanges: number[] = [];
	for (const marker of markers) {
		protectedRanges.push(marker.from, marker.to);
	}
	return protectedRanges;
});

function previousCodePointPosition(doc: string, position: number): number {
	const previous = Array.from(doc.slice(0, position)).pop();
	return previous ? position - previous.length : position;
}

function nextCodePointPosition(doc: string, position: number): number {
	const codePoint = doc.codePointAt(position);
	if (codePoint === undefined) return position;
	return position + (codePoint > 0xffff ? 2 : 1);
}

// At the visible end of a Cloze, Backspace should remove its last content
// character, not the hidden closing marker.
function handleClozeBackspace(view: EditorView): boolean {
	if (!isLivePreview(view)) return false;
	const state = view.state;
	const doc = state.doc.toString();
	const selection = state.selection.main;
	if (!selection.empty) return false;

	const cloze = parseClozes(doc).find(range =>
		selection.head === range.contentTo || selection.head === range.to
	);
	if (!cloze) return false;
	if (cloze.contentTo <= cloze.contentFrom) return true;

	const from = previousCodePointPosition(doc, cloze.contentTo);
	if (from < cloze.contentFrom) return true;

	view.dispatch({
		changes: { from, to: cloze.contentTo },
		selection: { anchor: from },
		userEvent: 'delete.backward',
	});
	return true;
}

// At the visible start of a Cloze, Delete should remove its first content
// character, not the hidden opening marker.
function handleClozeDelete(view: EditorView): boolean {
	if (!isLivePreview(view)) return false;
	const state = view.state;
	const doc = state.doc.toString();
	const selection = state.selection.main;
	if (!selection.empty) return false;

	const cloze = parseClozes(doc).find(range =>
		selection.head === range.from || selection.head === range.contentFrom
	);
	if (!cloze) return false;
	if (cloze.contentTo <= cloze.contentFrom) return true;

	const to = nextCodePointPosition(doc, cloze.contentFrom);
	if (to > cloze.contentTo) return true;

	view.dispatch({
		changes: { from: cloze.contentFrom, to },
		selection: { anchor: cloze.contentFrom },
		userEvent: 'delete.forward',
	});
	return true;
}

function isLivePreview(view: EditorView): boolean {
	return view.dom.closest('.is-live-preview') !== null;
}

function sameVisualPosition(view: EditorView, first: number, second: number, side: -1 | 1): boolean {
	const a = view.coordsAtPos(first, side);
	const b = view.coordsAtPos(second, side);
	return a !== null && b !== null &&
		Math.abs(a.left - b.left) < 0.5 && a.top < b.bottom && b.top < a.bottom;
}

function copyClozeSelection(event: ClipboardEvent, view: EditorView): boolean {
	if (!isLivePreview(view) || !view.hasFocus || !event.clipboardData) return false;

	const selections = view.state.selection.ranges.filter(range => !range.empty);
	if (!selections.length) return false;

	const doc = view.state.doc.toString();
	const clozes = parseClozes(doc);
	let adjusted = false;
	const copied = selections.map(({ from, to }) => {
		let text = '';
		let position = from;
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
			} else {
				const start = Math.max(from, cloze.contentFrom);
				const end = Math.min(to, cloze.contentTo);
				if (start < end) text += doc.slice(start, end);
			}
			position = Math.min(to, cloze.to);
		}
		text += doc.slice(position, to);
		adjusted ||= text !== doc.slice(from, to);
		return text;
	});

	if (!adjusted) return false;
	const lineBreak = view.state.lineBreak;
	event.clipboardData.clearData();
	event.clipboardData.setData('text/plain', copied.join('\n').replace(/\n/g, lineBreak));
	return true;
}

const refreshClozeView = StateEffect.define<null>();
const mathWidgetSelector = '.math[contenteditable="false"]';

const clozeUnderlineLayer = layer({
	above: true,
	class: 'cm-cloze-underlines',
	update: update => update.transactions.some(transaction =>
		transaction.effects.some(effect => effect.is(refreshClozeView))),
	markers(view) {
		const layer = view.scrollDOM.querySelector(':scope > .cm-cloze-underlines');
		if (!layer || !isLivePreview(view)) return [];

		const groups = new Map<string, HTMLElement[]>();
		for (const fragment of Array.from(view.contentDOM.querySelectorAll<HTMLElement>('[data-cloze-line]'))) {
			const line = fragment.dataset.clozeLine!;
			const group = groups.get(line);
			if (group) group.push(fragment);
			else groups.set(line, [fragment]);
		}

		const mathAnswers = view.contentDOM.querySelectorAll<HTMLElement>(`${mathWidgetSelector} .cloze-math-content`);
		const fragments = [...groups.values(), ...Array.from(mathAnswers, answer => [answer])];
		const origin = layer.getBoundingClientRect();
		return fragments.flatMap(fragments =>
			measureUnderlineRows(fragments).map(row => new RectangleMarker(
				'cloze-underline-row',
				(row.left - origin.left) / view.scaleX,
				(row.underline - origin.top) / view.scaleY,
				(row.right - row.left) / view.scaleX,
				0,
			)),
		);
	},
});

class ClozeEditorView {
	decorations: DecorationSet = Decoration.none;
	atomicRanges: DecorationSet = Decoration.none;
	private readonly domObserver: MutationObserver;
	private readonly plainMath = new WeakSet<Element>();
	private readonly renderedMath = new WeakMap<Element, { original: Element; tex: string }>();
	private modeContainer: Element | null = null;
	private livePreview = false;
	private destroyed = false;

	constructor(private readonly view: EditorView) {
		editorViews.set(view.state, view);
		this.rebuild(view);
		this.domObserver = new MutationObserver(records => {
			if (this.livePreview !== isLivePreview(view)) {
				view.dispatch({ effects: refreshClozeView.of(null) });
			}
			if (records.some(({ target }) => (target as Element).matches?.(mathWidgetSelector))) {
				this.docViewUpdate(view);
			}
		});
		this.observeEditor();
	}

	update(update: ViewUpdate) {
		editorViews.set(update.state, update.view);
		if (update.docChanged || update.viewportChanged || update.selectionSet ||
			this.livePreview !== isLivePreview(update.view)) {
			this.rebuild(update.view);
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
		if (!isLivePreview(view) || !view.state.doc.toString().includes('⟦')) return;
		let changed = false;
		for (const widget of Array.from(view.contentDOM.querySelectorAll<HTMLElement>(mathWidgetSelector))) {
			const current = widget.querySelector('mjx-container');
			const parent = widget.parentElement;
			if (!current || !parent || this.plainMath.has(current)) continue;

			// The widget occupies the original TeX range even after its DOM is typeset.
			const index = Array.from(parent.childNodes).indexOf(widget);
			const from = view.posAtDOM(parent, index);
			const to = view.posAtDOM(parent, index + 1);
			const source = view.state.sliceDoc(from, to).trim();
			if (!source.includes('⟦')) {
				this.plainMath.add(current);
				continue;
			}
			const delimiter = source.startsWith('$$') ? '$$' : '$';
			if (!source.startsWith(delimiter) || !source.endsWith(delimiter)) continue;
			const before = view.state.sliceDoc(view.state.doc.lineAt(from).from, from);
			const after = view.state.sliceDoc(to, view.state.doc.lineAt(to).to);
			const prepared = prepareMathClozes(source.slice(delimiter.length, -delimiter.length), before, after);
			const previous = this.renderedMath.get(current);
			if (!prepared || previous?.tex === prepared.tex) {
				if (!prepared && previous) {
					current.replaceWith(previous.original);
					changed = true;
				}
				continue;
			}

			let math = renderMath(prepared.tex, delimiter === '$$');
			if (!markMathAnswers(math, prepared, false)) {
				math = renderCleanMath(widget, prepared);
				math.querySelector('mjx-math, svg')?.classList.add('cloze-math-content');
			}
			this.renderedMath.set(math, { original: previous?.original ?? current, tex: prepared.tex });
			current.replaceWith(math);
			changed = true;
		}
		if (changed) {
			void finishRenderMath().then(() => {
				if (!this.destroyed) view.dispatch({ effects: refreshClozeView.of(null) });
			});
		}
	}

	destroy() {
		this.destroyed = true;
		this.domObserver.disconnect();
		for (const math of Array.from(this.view.contentDOM.querySelectorAll(`${mathWidgetSelector} mjx-container`))) {
			const original = this.renderedMath.get(math)?.original;
			if (original) math.replaceWith(original);
		}
	}

	private rebuild(view: EditorView) {
		this.livePreview = isLivePreview(view);
		if (!this.livePreview) {
			this.decorations = Decoration.none;
			this.atomicRanges = Decoration.none;
			return;
		}

		const doc = view.state.doc.toString();
		const markerDecorations = parseMarkerRanges(doc).map(marker =>
			Decoration.replace({}).range(marker.from, marker.to)
		);
		this.atomicRanges = Decoration.set(markerDecorations, true);

		const decorations: any[] = [];
		const selections = view.state.selection.ranges;
		for (const cloze of parseClozes(doc)) {
			const cursorInside = selections.some(selection => {
				if (selection.empty) {
					return selection.head >= cloze.contentFrom && selection.head <= cloze.contentTo;
				}
				return selection.from < cloze.contentTo && selection.to > cloze.contentFrom;
			});

			decorations.push(Decoration.replace({}).range(cloze.from, cloze.contentFrom));
			if (cloze.contentTo > cloze.contentFrom) {
				// Keep each visual underline on its own line. A single mark spanning
				// newline characters can paint stray horizontal rules in Live Preview.
				const content = doc.slice(cloze.contentFrom, cloze.contentTo);
				let offset = 0;
				for (const line of content.split('\n')) {
					const lineFrom = cloze.contentFrom + offset;
					const firstContentIndex = line.search(/\S/);
					let lastContentIndex = line.length;
					while (
						firstContentIndex >= 0 &&
						lastContentIndex > firstContentIndex &&
						/\s/.test(line.charAt(lastContentIndex - 1))
					) {
						lastContentIndex--;
					}
					const textFrom = lineFrom + firstContentIndex;
					const textTo = lineFrom + lastContentIndex;

					// Do not decorate indentation-only or blank lines. Starting at the
					// first visible character prevents underlines beneath list indentation.
					if (firstContentIndex >= 0 && textTo > textFrom) {
						decorations.push(Decoration.mark({
							class: cursorInside ? 'cm-cloze-content cm-cloze-cursor-inside' : 'cm-cloze-content',
							attributes: { 'data-cloze-line': String(textFrom) },
							// Replacements such as MathJax widgets can meet either boundary.
							inclusive: true,
						}).range(textFrom, textTo));
					}
					offset += line.length + 1;
				}
			}
			decorations.push(Decoration.replace({}).range(cloze.contentTo, cloze.to));
		}
		this.decorations = Decoration.set(decorations, true);
	}
}

const clozeEditorExtension = [
	protectClozeMarkers,
	Prec.high(EditorView.domEventHandlers({ copy: copyClozeSelection })),
	clozeUnderlineLayer,
	Prec.highest(keymap.of([
		{ key: 'Backspace', run: handleClozeBackspace },
		{ key: 'Delete', run: handleClozeDelete },
	])),
	ViewPlugin.fromClass(ClozeEditorView, {
		decorations: value => value.decorations,
		provide: plugin => EditorView.atomicRanges.of(
			view => isLivePreview(view) ? view.plugin(plugin)?.atomicRanges ?? Decoration.none : Decoration.none
		),
	}),
];

export default clozeEditorExtension;

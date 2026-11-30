import { StateEffect } from '@codemirror/state';
import {
	Decoration,
	DecorationSet,
	EditorView,
	ViewPlugin,
	ViewUpdate,
} from '@codemirror/view';

const toggleClozeEffect = StateEffect.define<number>();
const setAllClozesHiddenEffect = StateEffect.define<boolean>();

const CLOSE_TOKEN = '⟦/cloze⟧';

interface ClozeRange {
	from: number;
	contentFrom: number;
	contentTo: number;
	to: number;
	hint?: string;
}

function parseClozes(doc: string): ClozeRange[] {
	const clozes: ClozeRange[] = [];
	const openPattern = /⟦cloze(?::([^⟧]*))?⟧/g;
	let match: RegExpExecArray | null;

	while ((match = openPattern.exec(doc)) !== null) {
		const contentFrom = match.index + match[0].length;
		const closeFrom = doc.indexOf(CLOSE_TOKEN, contentFrom);
		const nextOpen = doc.indexOf('⟦cloze', contentFrom);
		if (closeFrom < 0 || (nextOpen >= 0 && nextOpen < closeFrom)) continue;

		const contentTo = closeFrom;
		if (contentTo > contentFrom) {
			let hint: string | undefined;
			if (match[1] !== undefined) {
				try {
					hint = decodeURIComponent(match[1]);
				} catch (_) {
					hint = match[1];
				}
			}
			clozes.push({
				from: match.index,
				contentFrom,
				contentTo,
				to: closeFrom + CLOSE_TOKEN.length,
				hint,
			});
		}
		openPattern.lastIndex = closeFrom + CLOSE_TOKEN.length;
	}
	return clozes;
}

function isLivePreview(view: EditorView): boolean {
	return view.dom.closest('.is-live-preview') !== null;
}

class ClozeEditorView {
	decorations: DecorationSet = Decoration.none;
	private allHidden = false;
	private overrides = new Map<number, boolean>();

	constructor(private view: EditorView) {
		this.decorations = this.buildDecorations(view);
	}

	update(update: ViewUpdate) {
		this.view = update.view;
		let shouldRebuild = update.docChanged || update.viewportChanged;

		if (update.docChanged) {
			const mapped = new Map<number, boolean>();
			for (const [position, hidden] of this.overrides) {
				mapped.set(update.changes.mapPos(position, 1), hidden);
			}
			this.overrides = mapped;
		}

		for (const transaction of update.transactions) {
			for (const effect of transaction.effects) {
				if (effect.is(toggleClozeEffect)) {
					const position = effect.value;
					const current = this.overrides.has(position)
						? this.overrides.get(position)!
						: this.allHidden;
					this.overrides.set(position, !current);
					shouldRebuild = true;
				} else if (effect.is(setAllClozesHiddenEffect)) {
					this.allHidden = effect.value;
					this.overrides.clear();
					shouldRebuild = true;
				}
			}
		}

		if (shouldRebuild) {
			const validPositions = new Set(parseClozes(update.state.doc.toString()).map(cloze => cloze.from));
			for (const position of this.overrides.keys()) {
				if (!validPositions.has(position)) this.overrides.delete(position);
			}
			this.decorations = this.buildDecorations(update.view);
		}
	}

	private buildDecorations(view: EditorView): DecorationSet {
		if (!isLivePreview(view)) return Decoration.none;

		const doc = view.state.doc.toString();
		const decorations: any[] = [];
		for (const cloze of parseClozes(doc)) {
			const hidden = this.overrides.has(cloze.from)
				? this.overrides.get(cloze.from)!
				: this.allHidden;
			const attributes: Record<string, string> = {
				'data-cloze-start': String(cloze.from),
			};
			if (cloze.hint !== undefined) attributes['data-cloze-hint'] = cloze.hint;

			decorations.push(Decoration.replace({}).range(cloze.from, cloze.contentFrom));
			decorations.push(Decoration.mark({
				class: hidden
					? 'cloze-span cm-cloze-content cloze-hide'
					: 'cloze-span cm-cloze-content',
				attributes,
			}).range(cloze.contentFrom, cloze.contentTo));
			decorations.push(Decoration.replace({}).range(cloze.contentTo, cloze.to));
		}
		return Decoration.set(decorations, true);
	}
}

const clozeEditorExtension = ViewPlugin.fromClass(ClozeEditorView, {
	decorations: value => value.decorations,
	eventHandlers: {
		click(event, view) {
			if (!isLivePreview(view) || !(event.target instanceof Element)) return false;
			const cloze = event.target.closest<HTMLElement>('.cm-cloze-content');
			if (!cloze) return false;
			const position = Number(cloze.dataset.clozeStart);
			if (!Number.isInteger(position)) return false;
			view.dispatch({ effects: toggleClozeEffect.of(position) });
			return true;
		},
	},
});

export function setAllClozesHidden(view: EditorView, hidden: boolean) {
	view.dispatch({ effects: setAllClozesHiddenEffect.of(hidden) });
}

export default clozeEditorExtension;

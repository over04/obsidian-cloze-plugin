import { ClozeRange, parseClozes } from './cloze-markers';
import { PreparedMath, prepareMathClozes, setClozeHint } from './math-clozes';

const blockSelector = 'p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, div';
let nextGroup = 0;

interface TextPart {
	node: Text;
	from: number;
	to: number;
	math: HTMLElement | null;
}

export function prepareReadingClozes(element: HTMLElement): Map<HTMLElement, PreparedMath> {
	const document = element.ownerDocument;
	const blocks = new Map<Element, { source: string; parts: TextPart[] }>();
	const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	while (walker.nextNode()) {
		const node = walker.currentNode as Text;
		const parent = node.parentElement;
		if (!node.length || !parent || parent.closest('code, pre, script, style, .cloze, .math.is-loaded')) continue;
		const math = parent.closest<HTMLElement>('.math');
		const containingBlock = (math?.parentElement ?? parent).closest(blockSelector);
		const block = containingBlock && element.contains(containingBlock) ? containingBlock : element;
		let entry = blocks.get(block);
		if (!entry) {
			entry = { source: '', parts: [] };
			blocks.set(block, entry);
		}
		const from = entry.source.length;
		entry.source += node.data;
		entry.parts.push({ node, from, to: entry.source.length, math });
	}

	const pending = new Map<HTMLElement, PreparedMath>();
	for (const { source, parts } of blocks.values()) {
		if (!source.includes('⟦')) continue;
		const clozes = parseClozes(source);
		const groups = new Map<ClozeRange, string>();
		const getGroup = (cloze: ClozeRange) => {
			let group = groups.get(cloze);
			if (!group) {
				group = String(nextGroup++);
				groups.set(cloze, group);
			}
			return group;
		};
		for (const part of parts) {
			if (!part.math) continue;
			const prepared = prepareMathClozes(part.node.data, part.from, clozes, getGroup);
			if (prepared) pending.set(part.math, prepared);
		}
		for (const cloze of clozes.reverse()) {
			const open = parts.find(part => part.from <= cloze.from && cloze.from < part.to);
			const close = parts.find(part => part.from <= cloze.contentTo && cloze.contentTo < part.to);
			if (!open || !close || (open.math && open.math === close.math)) continue;

			const range = document.createRange();
			if (open.math) range.setStartAfter(open.math);
			else range.setStart(open.node, cloze.contentFrom - open.from);
			if (close.math) range.setEndBefore(close.math);
			else range.setEnd(close.node, cloze.contentTo - close.from);

			// Range endpoints follow the text deletions. Delete the closing token first
			// when both ends are in the same text node.
			if (!close.math) close.node.deleteData(cloze.contentTo - close.from, cloze.to - cloze.contentTo);
			if (!open.math) open.node.deleteData(cloze.from - open.from, cloze.contentFrom - cloze.from);
			if (range.collapsed) continue;

			const contents = range.extractContents();
			if (!contents.textContent?.trim() && !contents.querySelector('img, svg, .math')) {
				range.insertNode(contents);
				continue;
			}
			const wrapper = document.createElement('span');
			wrapper.className = 'cloze-custom';
			if (open.math || close.math) wrapper.dataset.clozeGroup = getGroup(cloze);
			if (!open.math) setClozeHint(wrapper, cloze.hint);
			wrapper.appendChild(contents);
			range.insertNode(wrapper);
		}
	}
	return pending;
}

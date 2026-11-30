import { renderMath } from 'obsidian';
import { ATTRS } from './const';
import { ClozeRange, closeToken, markerPattern } from './cloze-markers';

export interface PreparedMath {
	tex: string;
	clean: string;
	answers: { color: string; cloze: ClozeRange; group?: string }[];
}

export function prepareMathClozes(
	source: string,
	from: number,
	clozes: readonly ClozeRange[],
	getGroup?: (cloze: ClozeRange) => string,
): PreparedMath | null {
	const markers = Array.from(source.matchAll(markerPattern));
	if (!markers.length) return null;
	const to = from + source.length;
	const withinMath = (position: number) => position >= from && position < to;
	const answersInMath = clozes.filter(cloze => withinMath(cloze.from) || withinMath(cloze.contentTo));
	const last = markers[markers.length - 1];
	const lastFrom = from + last.index!;
	if (last[0] !== closeToken && !answersInMath.some(cloze => cloze.from === lastFrom)) {
		// Keep an unfinished answer masked to the end of its own formula.
		answersInMath.push({ from: lastFrom, contentFrom: lastFrom + last[0].length,
			contentTo: to, to, hint: last[1] });
	}

	const answers: PreparedMath['answers'] = [];
	let tex = '';
	let cursor = 0;
	for (const cloze of answersInMath) {
		const start = Math.max(0, cloze.contentFrom - from);
		const end = Math.min(source.length, cloze.contentTo - from);
		const content = source.slice(start, end).replace(markerPattern, '');
		if (!content.trim()) continue;
		// MathJax preserves inline TeX color, which lets us locate the answer after typesetting.
		const color = 0x1d4e00 + answers.length;
		answers.push({ color: `rgb(${color >> 16}, ${(color >> 8) & 255}, ${color & 255})`,
			cloze, group: getGroup?.(cloze) });
		tex += source.slice(cursor, start).replace(markerPattern, '');
		tex += `\\textcolor{#${color.toString(16)}}{${content}}`;
		cursor = end;
	}
	tex += source.slice(cursor).replace(markerPattern, '');
	return { tex, clean: source.replace(markerPattern, ''), answers };
}

export function setClozeHint(cloze: HTMLElement, hint?: string) {
	if (hint === undefined) return;
	try {
		cloze.setAttribute(ATTRS.hint, decodeURIComponent(hint));
	} catch {
		cloze.setAttribute(ATTRS.hint, hint);
	}
}

export function markMathAnswers(math: Element, prepared: PreparedMath, reading: boolean): boolean {
	const styles = Array.from(math.querySelectorAll<HTMLElement>('[style*="color"]'));
	const matches = prepared.answers.map(({ color }) => {
		const nodes = styles.filter(node => node.style.color === color);
		return nodes.length === 1 ? nodes[0] : undefined;
	});
	if (matches.some(node => !node) || math.querySelector('mjx-merror')) return false;

	matches.forEach((node, index) => {
		const answer = node!;
		answer.style.removeProperty('color');
		const content = math.ownerDocument.createElement('mjx-mstyle');
		content.className = 'cloze-math-content';
		content.append(...Array.from(answer.childNodes));
		answer.appendChild(content);
		if (reading) {
			answer.classList.add('cloze-custom');
			content.classList.add('cloze-content');
			const { cloze, group } = prepared.answers[index];
			setClozeHint(answer, cloze.hint);
			if (group) answer.dataset.clozeGroup = group;
		}
	});
	return true;
}

export function renderCleanMath(math: HTMLElement, prepared: PreparedMath): HTMLElement {
	return renderMath(prepared.clean, math.classList.contains('math-block'));
}

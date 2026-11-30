import { renderMath } from 'obsidian';
import { ATTRS } from './const';

const closeToken = '⟦/cloze⟧';
const markerPattern = /⟦cloze(?::[^⟧]*)?⟧|⟦\/cloze⟧/g;
const pairPattern = /⟦cloze(?::([^⟧]*))?⟧((?:(?!⟦cloze)[\s\S])*?)⟦\/cloze⟧/g;

export interface PreparedMath {
	tex: string;
	clean: string;
	before: string;
	after: string;
	answers: { color: string; hint?: string }[];
}

export function prepareMathClozes(source: string, before = '', after = ''): PreparedMath | null {
	const markers = source.match(markerPattern);
	if (!markers) return null;

	// A selection can include a dollar delimiter on either edge of the formula.
	if (markers[0] === closeToken) {
		const opening = before.match(/(⟦cloze(?::[^⟧]*)?⟧)(\s*)$/);
		if (opening) {
			source = opening[1] + source;
			before = before.slice(0, opening.index) + opening[2];
		}
	}
	if (markers[markers.length - 1] !== closeToken) {
		const closing = after.match(/^(\s*)⟦\/cloze⟧/);
		if (closing) {
			source += closeToken;
			after = closing[1] + after.slice(closing[0].length);
		}
	}

	const answers: PreparedMath['answers'] = [];
	const tex = source.replace(pairPattern, (_, hint: string | undefined, content: string) => {
		// Obsidian's MathJax strips custom classes, but preserves TeX color.
		const color = 0x1d4e00 + answers.length;
		answers.push({ color: `rgb(${color >> 16}, ${(color >> 8) & 255}, ${color & 255})`, hint });
		return `\\textcolor{#${color.toString(16)}}{${content}}`;
	});
	return answers.length ? { tex, clean: source.replace(pairPattern, '$2'), before, after, answers } : null;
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
			const hint = prepared.answers[index].hint;
			if (hint !== undefined) {
				try {
					answer.setAttribute(ATTRS.hint, decodeURIComponent(hint));
				} catch {
					answer.setAttribute(ATTRS.hint, hint);
				}
			}
		}
	});
	return true;
}

export function renderCleanMath(math: HTMLElement, prepared: PreparedMath): HTMLElement {
	return renderMath(prepared.clean, math.classList.contains('math-block'));
}

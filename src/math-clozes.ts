import { Notice, renderMath } from 'obsidian';
import { ATTRS } from './const';
import { ClozeRange, closeToken, markerPattern } from './cloze-markers';
import { needsBracedColorWrapper, wrapTexWithColor } from './tex-cloze';
import lang from './lang';

export interface PreparedMath {
	tex: string;
	clean: string;
	answers: { color: string; cloze: ClozeRange; group?: string; segments: number }[];
}

let nextMathSegmentGroup = 0;
const FALLBACK_NOTICE_COOLDOWN_MS = 8000;
const recentFallbackNotices = new Map<string, number>();

export function reportMathClozeFallback(prepared: PreparedMath): void {
	const message = lang?.math_cloze_fallback_warning ||
		'Cloze inside LaTeX broke formula syntax; fell back to clozing the entire formula.';
	console.warn('[Cloze] Failed to render partial math cloze; fell back to whole-formula cloze:', prepared.tex);

	const now = Date.now();
	const last = recentFallbackNotices.get(prepared.tex);
	if (last !== undefined && now - last < FALLBACK_NOTICE_COOLDOWN_MS) return;
	recentFallbackNotices.set(prepared.tex, now);
	if (recentFallbackNotices.size > 64) {
		for (const [key, ts] of recentFallbackNotices.entries()) {
			if (now - ts >= FALLBACK_NOTICE_COOLDOWN_MS) recentFallbackNotices.delete(key);
		}
	}
	if (typeof Notice === 'function') {
		new Notice(message, 6000);
	}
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
	const lastFrom = from + (last.index ?? 0);
	if (last[0] !== closeToken && !answersInMath.some(cloze => cloze.from === lastFrom)) {
		// Keep an unfinished answer masked to the end of its own formula.
		answersInMath.push({
			from: lastFrom,
			contentFrom: lastFrom + last[0].length,
			contentTo: to,
			to,
			hint: last[1],
		});
	}

	const answers: PreparedMath['answers'] = [];
	let tex = '';
	let cursor = 0;
	for (const cloze of answersInMath) {
		const start = Math.max(cursor, Math.max(0, cloze.contentFrom - from));
		const end = Math.min(source.length, cloze.contentTo - from);
		if (end <= start) continue;
		const content = source.slice(start, end).replace(markerPattern, '');
		if (!content.trim()) continue;

		// MathJax preserves inline TeX color, which lets us locate every answer segment after typesetting.
		const color = 0x1d4e00 + answers.length;
		const colorHex = color.toString(16).padStart(6, '0');
		const gap = start > cursor ? source.slice(cursor, start).replace(markerPattern, '') : '';
		tex += gap;
		const wrapped = wrapTexWithColor(content, colorHex, needsBracedColorWrapper(tex));
		answers.push({
			color: `rgb(${color >> 16}, ${(color >> 8) & 255}, ${color & 255})`,
			cloze,
			group: getGroup?.(cloze),
			segments: wrapped.coloredCount,
		});
		tex += wrapped.tex;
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
	if (!prepared.answers.length) return true;
	const styles = Array.from(math.querySelectorAll<HTMLElement>('[style*="color"]'));
	const matches = prepared.answers.map(({ color }) => {
		const nodes = styles.filter(node => node.style.color === color);
		return nodes.filter(node => !nodes.some(other => other !== node && other.contains(node)));
	});
	if (matches.some(nodes => nodes.length === 0) || math.querySelector('mjx-merror')) return false;

	matches.forEach((nodes, index) => {
		const { cloze, group } = prepared.answers[index];
		const sharedGroup = reading
			? group ?? (nodes.length > 1 ? `math-seg-${nextMathSegmentGroup++}` : undefined)
			: undefined;

		nodes.forEach((answer, segmentIndex) => {
			answer.style.removeProperty('color');
			const content = math.ownerDocument.createElement('mjx-mstyle');
			content.className = 'cloze-math-content';
			content.dataset.clozeAnswerIndex = String(index);
			content.append(...Array.from(answer.childNodes));
			answer.appendChild(content);
			if (reading) {
				answer.classList.add('cloze-custom');
				content.classList.add('cloze-content');
				if (segmentIndex === 0) setClozeHint(answer, cloze.hint);
				if (sharedGroup) answer.dataset.clozeGroup = sharedGroup;
			}
		});
	});
	return true;
}

export function renderCleanMath(math: HTMLElement, prepared: PreparedMath): HTMLElement {
	return renderMath(prepared.clean, math.classList.contains('math-block'));
}

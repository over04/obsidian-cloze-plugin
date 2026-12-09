export const openToken = '⟦cloze⟧';
export const closeToken = '⟦/cloze⟧';
// Never match across newlines so CodeMirror ViewPlugin replace decorations cannot throw.
export const markerPattern = /⟦cloze(?::([^⟧\r\n]*))?⟧|⟦\/cloze⟧/g;

export interface TextRange {
	from: number;
	to: number;
}

export interface MarkerToken {
	from: number;
	to: number;
	type: 'open' | 'close';
	raw: string;
	hint?: string;
}

export interface ClozeRange {
	from: number;
	contentFrom: number;
	contentTo: number;
	to: number;
	hint?: string;
}

export interface DisplayMathRange {
	from: number;
	innerFrom: number;
	innerTo: number;
	to: number;
}

export interface MathRange extends DisplayMathRange {
	/** True for $$...$$ display math, false for $...$ inline math. */
	display: boolean;
}

export interface ParseClozeOptions {
	/** Skip YAML frontmatter, fenced code blocks, and inline code spans. Default: true. */
	skipCode?: boolean;
}

export interface WrapClozeOptions {
	/** Set when the selection is already inside a multi-line $$...$$ display math block. */
	insideDisplayMath?: boolean;
}

export function formatOpenToken(hint?: string): string {
	if (hint === undefined || hint.trim() === '') return openToken;
	return `⟦cloze:${encodeURIComponent(hint)}⟧`;
}

export function decodeClozeHint(hint?: string): string {
	if (hint === undefined) return '';
	try {
		return decodeURIComponent(hint);
	} catch {
		return hint;
	}
}

export function stripClozeMarkers(source: string): string {
	return source.replace(markerPattern, '');
}

/**
 * Find character ranges in Markdown source where Cloze markers must not be parsed:
 * YAML frontmatter, fenced code blocks (``` / ~~~), and inline code spans (`...`).
 */
export function findIgnoredRanges(source: string): TextRange[] {
	const ranges: TextRange[] = [];
	const len = source.length;
	let pos = 0;

	// 1. YAML frontmatter at the very start of the document.
	if (source.startsWith('---')) {
		const firstNl = source.indexOf('\n');
		if (firstNl > 0 && /^---[ \t]*\r?$/.test(source.slice(0, firstNl))) {
			let scan = firstNl + 1;
			while (scan <= len) {
				const nl = source.indexOf('\n', scan);
				const lineEnd = nl === -1 ? len : nl;
				const line = source.slice(scan, lineEnd).replace(/\r$/, '');
				if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
					const end = nl === -1 ? len : nl + 1;
					ranges.push({ from: 0, to: end });
					pos = end;
					break;
				}
				if (nl === -1) break;
				scan = nl + 1;
			}
		}
	}

	// 2. Scan line-by-line for fenced code blocks, and scan non-fenced lines for inline code spans.
	let fence: { char: string; length: number; start: number } | null = null;
	while (pos < len) {
		const nl = source.indexOf('\n', pos);
		const lineEnd = nl === -1 ? len : nl;
		const nextPos = nl === -1 ? len : nl + 1;
		const line = source.slice(pos, lineEnd).replace(/\r$/, '');

		if (fence) {
			const closeMatch = line.match(/^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})[ \t]*$/);
			if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.length) {
				ranges.push({ from: fence.start, to: nextPos });
				fence = null;
			}
			pos = nextPos;
			continue;
		}

		const openMatch = line.match(/^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})(.*)$/);
		if (openMatch && (openMatch[1][0] === '~' || !openMatch[2].includes('`'))) {
			fence = { char: openMatch[1][0], length: openMatch[1].length, start: pos };
			pos = nextPos;
			continue;
		}

		// Inline code spans on this line (or continuing until closing ticks before a blank line).
		let i = pos;
		while (i < lineEnd) {
			if (source[i] !== '`') {
				i++;
				continue;
			}
			// Escaped single backtick.
			if (i > pos && source[i - 1] === '\\') {
				i++;
				continue;
			}
			let tickEnd = i;
			while (tickEnd < lineEnd && source[tickEnd] === '`') tickEnd++;
			const tickLen = tickEnd - i;

			// Search for matching closing backtick run (stop at blank line or EOF).
			let search = tickEnd;
			let closedAt = -1;
			while (search < len) {
				if (source[search] === '\n') {
					const nextNl = source.indexOf('\n', search + 1);
					const nextLineEnd = nextNl === -1 ? len : nextNl;
					if (source.slice(search + 1, nextLineEnd).trim() === '') break;
					search++;
					continue;
				}
				if (source[search] === '`') {
					let runEnd = search;
					while (runEnd < len && source[runEnd] === '`') runEnd++;
					if (runEnd - search === tickLen) {
						closedAt = runEnd;
						break;
					}
					search = runEnd;
					continue;
				}
				search++;
			}

			if (closedAt !== -1) {
				ranges.push({ from: i, to: closedAt });
				if (closedAt > lineEnd) {
					// Advance outer loop past the line where the inline code span ended.
					const afterNl = source.indexOf('\n', closedAt);
					pos = afterNl === -1 ? len : afterNl + 1;
					i = lineEnd;
					break;
				}
				i = closedAt;
			} else {
				i = tickEnd;
			}
		}

		if (pos < nextPos) pos = nextPos;
	}

	if (fence) {
		ranges.push({ from: fence.start, to: len });
	}

	return ranges;
}

function overlapsRange(from: number, to: number, ranges: readonly TextRange[]): boolean {
	for (const range of ranges) {
		if (range.from >= to) break;
		if (range.to > from) return true;
	}
	return false;
}

function findIgnoredCovering(offset: number, ranges: readonly TextRange[]): TextRange | null {
	for (const range of ranges) {
		if (range.from > offset) break;
		if (range.to > offset) return range;
	}
	return null;
}

function isEscapedAt(source: string, index: number): boolean {
	let slashes = 0;
	for (let i = index - 1; i >= 0 && source[i] === '\\'; i--) slashes++;
	return slashes % 2 === 1;
}

/**
 * Find all LaTeX math ranges (both $$...$$ display math and $...$ inline math)
 * outside YAML frontmatter, fenced code blocks, and inline code spans.
 */
export function findMathRanges(source: string): MathRange[] {
	const ignored = findIgnoredRanges(source);
	const ranges: MathRange[] = [];
	const len = source.length;
	let pos = 0;
	let openBlock: { from: number; innerFrom: number } | null = null;

	while (pos < len) {
		const nl = source.indexOf('\n', pos);
		const lineEnd = nl === -1 ? len : nl;
		const nextPos = nl === -1 ? len : nl + 1;

		// Skip lines completely covered by YAML frontmatter or fenced code blocks.
		const fullLineIgnored = findIgnoredCovering(pos, ignored);
		if (fullLineIgnored && fullLineIgnored.to >= lineEnd) {
			pos = nextPos;
			continue;
		}

		const line = source.slice(pos, lineEnd).replace(/\r$/, '');
		const fenceMatch = line.match(/^([ \t]*(?:>[ \t]*)*)\$\$[ \t]*$/);
		if (fenceMatch && !findIgnoredCovering(pos + fenceMatch[1].length, ignored)) {
			if (!openBlock) {
				openBlock = { from: pos, innerFrom: nextPos };
			} else {
				ranges.push({
					from: openBlock.from,
					innerFrom: openBlock.innerFrom,
					innerTo: pos,
					to: lineEnd,
					display: true,
				});
				openBlock = null;
			}
			pos = nextPos;
			continue;
		}

		if (openBlock) {
			pos = nextPos;
			continue;
		}

		// Scan single line for inline $$...$$ and $...$ spans.
		const contentEnd = lineEnd > pos && source[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
		let i = pos;
		while (i < contentEnd) {
			const cov = findIgnoredCovering(i, ignored);
			if (cov) {
				i = Math.max(i + 1, cov.to);
				continue;
			}

			if (source[i] !== '$' || isEscapedAt(source, i)) {
				i++;
				continue;
			}

			// Single-line $$...$$
			if (i + 1 < contentEnd && source[i + 1] === '$') {
				let j = i + 2;
				let closeAt = -1;
				while (j + 1 < contentEnd) {
					const innerCov = findIgnoredCovering(j, ignored);
					if (innerCov) {
						j = Math.max(j + 1, innerCov.to);
						continue;
					}
					if (source[j] === '$' && source[j + 1] === '$' && !isEscapedAt(source, j)) {
						closeAt = j;
						break;
					}
					j++;
				}
				if (closeAt > i + 2) {
					ranges.push({
						from: i,
						innerFrom: i + 2,
						innerTo: closeAt,
						to: closeAt + 2,
						display: true,
					});
					i = closeAt + 2;
					continue;
				}
				i += 2;
				continue;
			}

			// Inline $...$: opening $ cannot be followed by whitespace.
			if (i + 1 >= contentEnd || /[ \t]/.test(source[i + 1])) {
				i++;
				continue;
			}

			let j = i + 1;
			let closeAt = -1;
			let nextCandidate = -1;
			while (j < contentEnd) {
				if (findIgnoredCovering(j, ignored)) {
					// Inline math cannot wrap a Markdown inline code span.
					break;
				}
				if (source[j] === '$' && !isEscapedAt(source, j)) {
					if (j + 1 < contentEnd && source[j + 1] === '$') {
						// Encountered $$ before closing single $: abort single-$ attempt.
						nextCandidate = j;
						break;
					}
					// Closing $ cannot be preceded by whitespace or immediately followed by an ASCII digit.
					if (
						j > i + 1 &&
						!/[ \t]/.test(source[j - 1]) &&
						(j + 1 >= contentEnd || !/[0-9]/.test(source[j + 1]))
					) {
						closeAt = j;
						break;
					}
					// An unescaped $ inside inline math is invalid TeX; treat it as the next candidate opener.
					nextCandidate = j;
					break;
				}
				j++;
			}

			if (closeAt !== -1) {
				ranges.push({
					from: i,
					innerFrom: i + 1,
					innerTo: closeAt,
					to: closeAt + 1,
					display: false,
				});
				i = closeAt + 1;
			} else if (nextCandidate !== -1) {
				i = nextCandidate;
			} else {
				i++;
			}
		}

		pos = nextPos;
	}

	return ranges;
}

/**
 * Find $$...$$ display math blocks outside ignored code/frontmatter ranges.
 */
export function findDisplayMathRanges(source: string): DisplayMathRange[] {
	return findMathRanges(source).filter(range => range.display);
}

export function parseMarkerTokens(source: string, options?: ParseClozeOptions): MarkerToken[] {
	if (!source.includes('⟦')) return [];
	const skipCode = options?.skipCode !== false;
	const ignored = skipCode ? findIgnoredRanges(source) : [];
	const tokens: MarkerToken[] = [];
	const regex = new RegExp(markerPattern.source, 'g');
	let match: RegExpExecArray | null;

	while ((match = regex.exec(source)) !== null) {
		const from = match.index;
		const to = from + match[0].length;
		if (ignored.length && overlapsRange(from, to, ignored)) continue;
		const isClose = match[0] === closeToken;
		tokens.push({
			from,
			to,
			type: isClose ? 'close' : 'open',
			raw: match[0],
			hint: isClose ? undefined : match[1],
		});
	}
	return tokens;
}

export function parseClozes(source: string, options?: ParseClozeOptions): ClozeRange[] {
	const clozes: ClozeRange[] = [];
	let open: MarkerToken | undefined;
	for (const token of parseMarkerTokens(source, options)) {
		if (token.type === 'open') {
			open = token;
		} else if (open) {
			clozes.push({
				from: open.from,
				contentFrom: open.to,
				contentTo: token.from,
				to: token.to,
				hint: open.hint,
			});
			open = undefined;
		}
	}
	return clozes;
}

const blockPrefixPattern =
	/^[ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?(?:#{1,6}[ \t]+)?/;
const calloutHeaderPattern = /^([ \t]*(?:>[ \t]*)+)(\[![^\]]+\][+-]?(?:[ \t]+|$))/;
const horizontalRulePattern = /^[ \t]*(?:>[ \t]*)*(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const tableSeparatorPattern =
	/^[ \t]*(?:>[ \t]*)*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/;
const trailingBlockIdPattern = /^([\s\S]*?\S)([ \t]+\^[a-zA-Z0-9-]+)([ \t]*)$/;

export function extractLineBlockPrefix(line: string): string {
	const callout = line.match(calloutHeaderPattern);
	if (callout) return callout[0];
	const match = line.match(blockPrefixPattern);
	return match ? match[0] : '';
}

function isTableSeparatorLine(line: string): boolean {
	if (!line.includes('-') || (!line.includes('|') && !/^[ \t]*(?:>[ \t]*)*:?-{3,}:?[ \t]*$/.test(line))) {
		return false;
	}
	// Require at least one pipe so plain "---" is handled as horizontal rule, not table separator.
	return line.includes('|') && tableSeparatorPattern.test(line);
}

function splitTableCells(body: string): { cells: string[]; leadingPipe: boolean; trailingPipe: boolean } {
	const trimmedEnd = body.trimEnd();
	const leadingPipe = body.startsWith('|');
	const trailingPipe = trimmedEnd.endsWith('|') && !trimmedEnd.endsWith('\\|');
	const inner = body.slice(leadingPipe ? 1 : 0, trailingPipe ? trimmedEnd.length - 1 : body.length);

	const cells: string[] = [];
	let current = '';
	let inCode = false;
	let inMath = false;

	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (ch === '\\' && i + 1 < inner.length) {
			current += ch + inner[i + 1];
			i++;
			continue;
		}
		if (ch === '`') inCode = !inCode;
		else if (ch === '$' && !inCode) inMath = !inMath;

		if (ch === '|' && !inCode && !inMath) {
			cells.push(current);
			current = '';
		} else {
			current += ch;
		}
	}
	cells.push(current);
	return { cells, leadingPipe, trailingPipe };
}

function isMarkdownTableRow(line: string, hasTableSeparator: boolean): boolean {
	const quoteStripped = line.replace(/^[ \t]*(?:>[ \t]*)*/, '');
	if (!quoteStripped.includes('|')) return false;
	if (hasTableSeparator) return true;
	const trimmed = quoteStripped.trim();
	return trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 2;
}

function wrapSegment(segment: string, open: string, preserveBlockId: boolean): string {
	let body = segment;
	let blockIdSuffix = '';
	if (preserveBlockId) {
		const idMatch = body.match(trailingBlockIdPattern);
		if (idMatch) {
			body = idMatch[1];
			blockIdSuffix = idMatch[2] + idMatch[3];
		}
	}
	const answer = body.trim();
	if (!answer) return segment;
	const start = body.length - body.trimStart().length;
	return body.slice(0, start) + open + answer + closeToken + body.slice(start + answer.length) + blockIdSuffix;
}

function wrapDisplayMathBody(lines: string[], open: string): string[] {
	const firstNonEmpty = lines.findIndex(line => line.replace(/^[ \t]*(?:>[ \t]*)*/, '').trim().length > 0);
	if (firstNonEmpty === -1) return lines;
	let lastNonEmpty = lines.length - 1;
	while (lastNonEmpty > firstNonEmpty && lines[lastNonEmpty].replace(/^[ \t]*(?:>[ \t]*)*/, '').trim().length === 0) {
		lastNonEmpty--;
	}

	const result = lines.slice();
	if (firstNonEmpty === lastNonEmpty) {
		const line = result[firstNonEmpty];
		const quotePrefix = line.match(/^[ \t]*(?:>[ \t]*)*/)?.[0] ?? '';
		result[firstNonEmpty] = quotePrefix + wrapSegment(line.slice(quotePrefix.length), open, false);
		return result;
	}

	const firstLine = result[firstNonEmpty];
	const firstQuote = firstLine.match(/^[ \t]*(?:>[ \t]*)*/)?.[0] ?? '';
	const firstRest = firstLine.slice(firstQuote.length);
	const firstStart = firstRest.length - firstRest.trimStart().length;
	result[firstNonEmpty] = firstQuote + firstRest.slice(0, firstStart) + open + firstRest.slice(firstStart);

	const lastLine = result[lastNonEmpty];
	const lastTrimmedEnd = lastLine.trimEnd();
	result[lastNonEmpty] = lastTrimmedEnd + closeToken + lastLine.slice(lastTrimmedEnd.length);
	return result;
}

export function wrapClozeLines(
	content: string,
	firstColumn: number,
	hint?: string,
	options?: WrapClozeOptions,
): string {
	const open = formatOpenToken(hint);
	const lines = content.split('\n');

	if (options?.insideDisplayMath) {
		return wrapDisplayMathBody(lines, open).join('\n');
	}

	const hasTableSeparator = lines.some((line, index) => (index > 0 || firstColumn === 0) && isTableSeparatorLine(line));
	const result: string[] = [];
	let fence: { char: string; length: number } | null = null;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		const atLineStart = index > 0 || firstColumn === 0;

		if (fence) {
			result.push(line);
			const closeMatch = line.match(/^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})[ \t]*$/);
			if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.length) {
				fence = null;
			}
			continue;
		}

		if (atLineStart) {
			const openFence = line.match(/^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})(.*)$/);
			if (openFence && (openFence[1][0] === '~' || !openFence[2].includes('`'))) {
				fence = { char: openFence[1][0], length: openFence[1].length };
				result.push(line);
				continue;
			}

			// Multi-line display math block $$ ... $$
			if (/^[ \t]*(?:>[ \t]*)*\$\$[ \t]*$/.test(line)) {
				let closing = -1;
				for (let j = index + 1; j < lines.length; j++) {
					if (/^[ \t]*(?:>[ \t]*)*\$\$[ \t]*$/.test(lines[j])) {
						closing = j;
						break;
					}
				}
				result.push(line);
				if (closing !== -1) {
					const innerWrapped = wrapDisplayMathBody(lines.slice(index + 1, closing), open);
					result.push(...innerWrapped);
					result.push(lines[closing]);
					index = closing;
				}
				continue;
			}

			// Single-line display math $$expr$$
			const singleMath = line.match(/^([ \t]*(?:>[ \t]*)*\$\$)(.+?)(\$\$[ \t]*)$/);
			if (singleMath) {
				result.push(singleMath[1] + wrapSegment(singleMath[2], open, false) + singleMath[3]);
				continue;
			}

			// Skip horizontal rules and table alignment separator rows.
			if (horizontalRulePattern.test(line) || isTableSeparatorLine(line)) {
				result.push(line);
				continue;
			}

			// Markdown table data/header rows: wrap each non-empty cell individually.
			if (isMarkdownTableRow(line, hasTableSeparator)) {
				const quotePrefix = line.match(/^[ \t]*(?:>[ \t]*)*/)?.[0] ?? '';
				const rest = line.slice(quotePrefix.length);
				const trailingWs = rest.slice(rest.trimEnd().length);
				const { cells, leadingPipe, trailingPipe } = splitTableCells(rest.trimEnd());
				const wrappedCells = cells.map(cell => wrapSegment(cell, open, false));
				result.push(
					quotePrefix +
					(leadingPipe ? '|' : '') +
					wrappedCells.join('|') +
					(trailingPipe ? '|' : '') +
					trailingWs,
				);
				continue;
			}
		}

		const prefix = atLineStart ? extractLineBlockPrefix(line) : '';
		const rest = line.slice(prefix.length);
		result.push(prefix + wrapSegment(rest, open, atLineStart));
	}

	return result.join('\n');
}

import { MathRange, markerPattern } from './cloze-markers';

export interface TexToken {
	kind: 'cmd' | 'lbrace' | 'rbrace' | 'amp' | 'script' | 'comment' | 'ws' | 'other';
	from: number;
	to: number;
	raw: string;
}

const ONE_ARG_COMMANDS = new Set([
	'sqrt', 'boldsymbol', 'bm', 'mathbf', 'mathrm', 'mathit', 'mathsf', 'mathtt',
	'mathbb', 'mathcal', 'mathfrak', 'mathscr', 'mathnormal', 'mathord', 'mathop',
	'mathbin', 'mathrel', 'mathopen', 'mathclose', 'mathpunct', 'mathinner',
	'text', 'textrm', 'textbf', 'textit', 'texttt', 'textsf', 'textsc', 'textup',
	'textnormal', 'mbox', 'hbox', 'operatorname', 'vec', 'hat', 'widehat', 'bar',
	'overline', 'underline', 'tilde', 'widetilde', 'dot', 'ddot', 'dddot', 'acute',
	'grave', 'breve', 'check', 'overbrace', 'underbrace', 'overrightarrow',
	'overleftarrow', 'overleftrightarrow', 'underrightarrow', 'underleftarrow',
	'boxed', 'cancel', 'bcancel', 'xcancel', 'phantom', 'hphantom', 'vphantom',
	'smash', 'mathclap', 'llap', 'rlap', 'color', 'style', 'class', 'cssId',
	'href', 'xrightarrow', 'xleftarrow', 'xRightarrow', 'xLeftarrow',
	'xleftrightarrow', 'xLeftrightarrow', 'xhookrightarrow', 'xhookleftarrow',
	'xmapsto', 'not', 'pmod', 'bmod', 'pod', 'mod', 'tag',
]);

const TWO_ARG_COMMANDS = new Set([
	'frac', 'dfrac', 'tfrac', 'cfrac', 'binom', 'dbinom', 'tbinom',
	'overset', 'underset', 'stackrel', 'textcolor', 'colorbox', 'sideset',
	'raisebox', 'scalebox', 'rotatebox',
]);

const DELIM_SIZE_COMMANDS = new Set([
	'left', 'right', 'middle',
	'big', 'Big', 'bigg', 'Bigg',
	'bigl', 'Bigl', 'biggl', 'Biggl',
	'bigr', 'Bigr', 'biggr', 'Biggr',
	'bigm', 'Bigm', 'biggm', 'Biggm',
]);

const ENV_EXTRA_ARG_NAMES = new Set([
	'array', 'tabular', 'alignedat', 'alignat', 'alignat*', 'xalignat', 'xalignat*',
	'xxalignat', 'subarray',
]);

// Display-only environments that MathJax cannot wrap inside \textcolor{...}{...}.
const DISPLAY_ONLY_ENVIRONMENTS = new Set([
	'align', 'align*', 'alignat', 'alignat*', 'flalign', 'flalign*',
	'xalignat', 'xalignat*', 'xxalignat', 'gather', 'gather*',
	'eqnarray', 'eqnarray*', 'multline', 'multline*', 'equation', 'equation*', 'split',
]);

export function tokenizeTex(tex: string): TexToken[] {
	const tokens: TexToken[] = [];
	const len = tex.length;
	let i = 0;

	while (i < len) {
		const ch = tex[i];

		if (ch === '\\') {
			if (i + 1 >= len) {
				tokens.push({ kind: 'cmd', from: i, to: i + 1, raw: '\\' });
				i++;
				continue;
			}
			const next = tex[i + 1];
			if (next === '\\') {
				tokens.push({ kind: 'cmd', from: i, to: i + 2, raw: '\\\\' });
				i += 2;
				continue;
			}
			if (/[a-zA-Z]/.test(next)) {
				let j = i + 2;
				while (j < len && /[a-zA-Z]/.test(tex[j])) j++;
				// Include trailing * for commands like \operatorname* or \tag*
				if (j < len && tex[j] === '*' && (tex.slice(i + 1, j) === 'operatorname' || tex.slice(i + 1, j) === 'tag')) {
					j++;
				}
				tokens.push({ kind: 'cmd', from: i, to: j, raw: tex.slice(i, j) });
				i = j;
				continue;
			}
			tokens.push({ kind: 'cmd', from: i, to: i + 2, raw: tex.slice(i, i + 2) });
			i += 2;
			continue;
		}

		if (ch === '{') {
			tokens.push({ kind: 'lbrace', from: i, to: i + 1, raw: '{' });
			i++;
			continue;
		}
		if (ch === '}') {
			tokens.push({ kind: 'rbrace', from: i, to: i + 1, raw: '}' });
			i++;
			continue;
		}
		if (ch === '&') {
			tokens.push({ kind: 'amp', from: i, to: i + 1, raw: '&' });
			i++;
			continue;
		}
		if (ch === '^' || ch === '_') {
			tokens.push({ kind: 'script', from: i, to: i + 1, raw: ch });
			i++;
			continue;
		}
		if (ch === '%') {
			let j = i + 1;
			while (j < len && tex[j] !== '\n') j++;
			tokens.push({ kind: 'comment', from: i, to: j, raw: tex.slice(i, j) });
			i = j;
			continue;
		}
		if (/[ \t\r\n]/.test(ch)) {
			let j = i + 1;
			while (j < len && /[ \t\r\n]/.test(tex[j])) j++;
			tokens.push({ kind: 'ws', from: i, to: j, raw: tex.slice(i, j) });
			i = j;
			continue;
		}

		tokens.push({ kind: 'other', from: i, to: i + 1, raw: ch });
		i++;
	}

	return tokens;
}

function cmdName(token: TexToken): string {
	if (token.kind !== 'cmd' || !token.raw.startsWith('\\')) return '';
	const name = token.raw.slice(1);
	return name.endsWith('*') ? name.slice(0, -1) : name;
}

function skipWs(tokens: readonly TexToken[], idx: number): number {
	let i = idx;
	while (i < tokens.length && (tokens[i].kind === 'ws' || tokens[i].kind === 'comment')) i++;
	return i;
}

function skipWsBack(tokens: readonly TexToken[], idx: number): number {
	let i = idx;
	while (i >= 0 && (tokens[i].kind === 'ws' || tokens[i].kind === 'comment')) i--;
	return i;
}

function findMatchingRBrace(tokens: readonly TexToken[], openIdx: number): number {
	let depth = 0;
	for (let i = openIdx; i < tokens.length; i++) {
		if (tokens[i].kind === 'lbrace') depth++;
		else if (tokens[i].kind === 'rbrace') {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function findMatchingLBrace(tokens: readonly TexToken[], closeIdx: number): number {
	let depth = 0;
	for (let i = closeIdx; i >= 0; i--) {
		if (tokens[i].kind === 'rbrace') depth++;
		else if (tokens[i].kind === 'lbrace') {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function consumeOptionalBracket(tokens: readonly TexToken[], idx: number): number | null {
	const start = skipWs(tokens, idx);
	if (start >= tokens.length || tokens[start].kind !== 'other' || tokens[start].raw !== '[') {
		return null;
	}
	let depth = 0;
	for (let i = start + 1; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok.kind === 'lbrace') depth++;
		else if (tok.kind === 'rbrace') {
			if (depth === 0) return null;
			depth--;
		} else if (depth === 0 && tok.kind === 'other' && tok.raw === ']') {
			return i;
		} else if (depth === 0 && (tok.kind === 'amp' || (tok.kind === 'cmd' && tok.raw === '\\\\'))) {
			return null;
		}
	}
	return null;
}

function consumeSingleArg(tokens: readonly TexToken[], idx: number): { start: number; end: number } | null {
	const start = skipWs(tokens, idx);
	if (start >= tokens.length) return null;
	const tok = tokens[start];
	if (tok.kind === 'rbrace' || tok.kind === 'amp' || (tok.kind === 'cmd' && tok.raw === '\\\\')) {
		return null;
	}
	if (tok.kind === 'lbrace') {
		const close = findMatchingRBrace(tokens, start);
		return { start, end: close !== -1 ? close : tokens.length - 1 };
	}
	if (tok.kind === 'cmd') {
		const arity = commandMandatoryArity(tok);
		if (arity > 0) {
			const end = consumeCommandUnit(tokens, start);
			return { start, end };
		}
	}
	return { start, end: start };
}

function commandMandatoryArity(token: TexToken): number {
	const name = cmdName(token);
	if (!name) return 0;
	if (TWO_ARG_COMMANDS.has(name)) return 2;
	if (ONE_ARG_COMMANDS.has(name)) return 1;
	return 0;
}

interface EnvMarker {
	kind: 'begin' | 'end';
	name: string;
	startIdx: number;
	endIdx: number;
	from: number;
	to: number;
}

function parseEnvMarkerAt(tokens: readonly TexToken[], idx: number): EnvMarker | null {
	const tok = tokens[idx];
	if (!tok || tok.kind !== 'cmd' || (tok.raw !== '\\begin' && tok.raw !== '\\end')) return null;
	const arg = consumeSingleArg(tokens, idx + 1);
	if (!arg || tokens[arg.start].kind !== 'lbrace' || tokens[arg.end].kind !== 'rbrace') return null;
	const name = tokens.slice(arg.start + 1, arg.end).map(t => t.raw).join('').trim();
	let endIdx = arg.end;

	if (tok.raw === '\\begin' && ENV_EXTRA_ARG_NAMES.has(name)) {
		const opt = consumeOptionalBracket(tokens, endIdx + 1);
		if (opt !== null) endIdx = opt;
		const extra = consumeSingleArg(tokens, endIdx + 1);
		if (extra && tokens[extra.start].kind === 'lbrace') endIdx = extra.end;
	}

	return {
		kind: tok.raw === '\\begin' ? 'begin' : 'end',
		name,
		startIdx: idx,
		endIdx,
		from: tok.from,
		to: tokens[endIdx].to,
	};
}

function consumeCommandUnit(tokens: readonly TexToken[], idx: number): number {
	const tok = tokens[idx];
	if (tok.kind !== 'cmd') return idx;

	const env = parseEnvMarkerAt(tokens, idx);
	if (env) return env.endIdx;

	const name = cmdName(tok);
	if (DELIM_SIZE_COMMANDS.has(name)) {
		const next = skipWs(tokens, idx + 1);
		return next < tokens.length ? next : idx;
	}

	const arity = commandMandatoryArity(tok);
	if (arity === 0) return idx;

	let cursor = idx;
	// Allow optional [...] argument before mandatory argument(s), e.g. \sqrt[3]{x}, \xrightarrow[below]{above}.
	const opt = consumeOptionalBracket(tokens, cursor + 1);
	if (opt !== null) cursor = opt;

	for (let a = 0; a < arity; a++) {
		const arg = consumeSingleArg(tokens, cursor + 1);
		if (!arg) break;
		cursor = arg.end;
	}
	return cursor;
}

interface CommandWithArgs {
	cmdIdx: number;
	unitEndIdx: number;
	argRanges: { startIdx: number; endIdx: number; isBrace: boolean }[];
}

function collectCommandsWithArgs(tokens: readonly TexToken[]): CommandWithArgs[] {
	const result: CommandWithArgs[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok.kind !== 'cmd') continue;
		if (tok.raw === '\\begin' || tok.raw === '\\end') continue;

		const name = cmdName(tok);
		if (DELIM_SIZE_COMMANDS.has(name)) {
			const next = skipWs(tokens, i + 1);
			if (next < tokens.length) {
				result.push({
					cmdIdx: i,
					unitEndIdx: next,
					argRanges: [{ startIdx: next, endIdx: next, isBrace: false }],
				});
			}
			continue;
		}

		const arity = commandMandatoryArity(tok);
		if (arity === 0) continue;

		let cursor = i;
		const opt = consumeOptionalBracket(tokens, cursor + 1);
		if (opt !== null) cursor = opt;

		const argRanges: CommandWithArgs['argRanges'] = [];
		for (let a = 0; a < arity; a++) {
			const arg = consumeSingleArg(tokens, cursor + 1);
			if (!arg) break;
			argRanges.push({
				startIdx: arg.start,
				endIdx: arg.end,
				isBrace: tokens[arg.start].kind === 'lbrace' && tokens[arg.end].kind === 'rbrace',
			});
			cursor = arg.end;
		}
		if (argRanges.length > 0) {
			result.push({ cmdIdx: i, unitEndIdx: cursor, argRanges });
		}
	}
	return result;
}

function collectLeftRightPairs(tokens: readonly TexToken[]): { leftStart: number; leftEnd: number; rightStart: number; rightEnd: number }[] {
	const stack: { start: number; end: number }[] = [];
	const pairs: { leftStart: number; leftEnd: number; rightStart: number; rightEnd: number }[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok.kind !== 'cmd') continue;
		if (tok.raw === '\\left') {
			const delim = skipWs(tokens, i + 1);
			stack.push({ start: tok.from, end: delim < tokens.length ? tokens[delim].to : tok.to });
		} else if (tok.raw === '\\right') {
			const delim = skipWs(tokens, i + 1);
			const rightEnd = delim < tokens.length ? tokens[delim].to : tok.to;
			const open = stack.pop();
			if (open) {
				pairs.push({
					leftStart: open.start,
					leftEnd: open.end,
					rightStart: tok.from,
					rightEnd,
				});
			}
		}
	}
	return pairs;
}

function collectEnvMarkers(tokens: readonly TexToken[]): {
	markers: EnvMarker[];
	pairs: { begin: EnvMarker; end: EnvMarker }[];
} {
	const markers: EnvMarker[] = [];
	const stack: EnvMarker[] = [];
	const pairs: { begin: EnvMarker; end: EnvMarker }[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const env = parseEnvMarkerAt(tokens, i);
		if (!env) continue;
		markers.push(env);
		if (env.kind === 'begin') {
			stack.push(env);
		} else {
			for (let k = stack.length - 1; k >= 0; k--) {
				if (stack[k].name === env.name) {
					const [open] = stack.splice(k, 1);
					pairs.push({ begin: open, end: env });
					break;
				}
			}
		}
		i = env.endIdx;
	}
	return { markers, pairs };
}

function findScriptBaseStart(tokens: readonly TexToken[], scriptIdx: number): number | null {
	const baseEnd = skipWsBack(tokens, scriptIdx - 1);
	if (baseEnd < 0) return null;
	const tok = tokens[baseEnd];
	if (tok.kind === 'rbrace') {
		const open = findMatchingLBrace(tokens, baseEnd);
		if (open === -1) return null;
		// Include preceding command if this brace is its argument (e.g. \boldsymbol{n}_2).
		const before = skipWsBack(tokens, open - 1);
		if (before >= 0 && tokens[before].kind === 'cmd' && commandMandatoryArity(tokens[before]) > 0) {
			return tokens[before].from;
		}
		return tokens[open].from;
	}
	if (tok.kind === 'lbrace' || tok.kind === 'amp' || (tok.kind === 'cmd' && tok.raw === '\\\\')) {
		return null;
	}
	return tok.from;
}

/**
 * Align a selection strictly inside a TeX math body so it never cuts a TeX command,
 * mandatory command argument, braced group, script operator, \left...\right pair,
 * or \begin{...}/\end{...} header in half.
 */
export function alignTexRange(tex: string, from: number, to: number): { from: number; to: number } {
	let s = Math.max(0, Math.min(from, to));
	let e = Math.min(tex.length, Math.max(from, to));
	while (s < e && /[ \t\r\n]/.test(tex[s])) s++;
	while (e > s && /[ \t\r\n]/.test(tex[e - 1])) e--;
	if (s >= e) return { from: s, to: e };

	// Mask existing cloze markers with equal-length spaces so URL-encoded `%XX` hints
	// never trigger TeX `%` comment lexing while preserving exact character offsets.
	const maskedTex = tex.includes('⟦')
		? tex.replace(markerPattern, match => ' '.repeat(match.length))
		: tex;
	const tokens = tokenizeTex(maskedTex);
	if (!tokens.length) return { from: s, to: e };

	const commands = collectCommandsWithArgs(tokens);
	const leftRightPairs = collectLeftRightPairs(tokens);
	const { markers: envMarkers, pairs: envPairs } = collectEnvMarkers(tokens);

	// Special case: if user selected strictly inside a single mandatory {...} argument including its outer braces
	// (e.g. `{a+b}` in `\frac{a+b}{c+d}`), shrink to inside the braces so only that argument is clozed cleanly.
	for (const cmd of commands) {
		for (const arg of cmd.argRanges) {
			if (!arg.isBrace) continue;
			const openTok = tokens[arg.startIdx];
			const closeTok = tokens[arg.endIdx];
			if (s === openTok.from && e === closeTok.to) {
				let innerS = openTok.to;
				let innerE = closeTok.from;
				while (innerS < innerE && /[ \t\r\n]/.test(tex[innerS])) innerS++;
				while (innerE > innerS && /[ \t\r\n]/.test(tex[innerE - 1])) innerE--;
				if (innerS < innerE) {
					return { from: innerS, to: innerE };
				}
			}
		}
	}

	for (let iter = 0; iter < 16; iter++) {
		const prevS = s;
		const prevE = e;

		// 1. Never cut any TeX token in half (e.g. \bold|symbol -> \boldsymbol).
		for (const tok of tokens) {
			if (tok.from < s && s < tok.to) s = tok.from;
			if (tok.from < e && e < tok.to) e = tok.to;
		}

		// 2. Never cut inside a \begin{env} or \end{env} header itself.
		for (const env of envMarkers) {
			if (s >= env.from && e <= env.to) {
				// Selection was entirely inside the \begin{env} or \end{env} header itself: expand to full environment pair.
				const pair = envPairs.find(p => p.begin === env || p.end === env);
				if (pair) {
					s = Math.min(s, pair.begin.from);
					e = Math.max(e, pair.end.to);
				} else {
					s = Math.min(s, env.from);
					e = Math.max(e, env.to);
				}
			} else {
				if (env.from < s && s < env.to) s = env.from;
				if (env.from < e && e < env.to) e = env.to;
			}
		}

		// 3. Balance braces {...} crossed by [s, e].
		let depth = 0;
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok.to <= s) continue;
			if (tok.from >= e) break;
			if (tok.kind === 'lbrace') {
				depth++;
			} else if (tok.kind === 'rbrace') {
				if (depth > 0) {
					depth--;
				} else {
					const openIdx = findMatchingLBrace(tokens, i);
					if (openIdx !== -1) s = Math.min(s, tokens[openIdx].from);
				}
			}
		}
		if (depth > 0) {
			let openCount = 0;
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i];
				if (tok.to <= s) continue;
				if (tok.kind === 'lbrace') {
					openCount++;
				} else if (tok.kind === 'rbrace') {
					if (openCount > 0) openCount--;
					if (tok.from >= e && openCount === 0) {
						e = Math.max(e, tok.to);
						break;
					}
				}
			}
		}

		// 4. Keep commands with mandatory arguments (e.g. \boldsymbol{n}, \frac{a}{b}, \sqrt[3]{x}, \Big() complete.
		for (const cmd of commands) {
			const cmdTok = tokens[cmd.cmdIdx];
			const unitEnd = tokens[cmd.unitEndIdx].to;
			if (s <= cmdTok.from && e >= cmdTok.to && e < unitEnd) {
				// Command token is inside [s, e], but its mandatory argument(s) extend past e.
				e = unitEnd;
			} else if (s > cmdTok.from && s < unitEnd && e >= unitEnd) {
				// Selection starts partway through command's arguments (e.g. after first brace) and exits past unit end.
				const insideSingleArg = cmd.argRanges.some(arg => {
					if (!arg.isBrace) return false;
					const openTok = tokens[arg.startIdx];
					const closeTok = tokens[arg.endIdx];
					return s >= openTok.to && e <= closeTok.from;
				});
				if (!insideSingleArg) {
					s = cmdTok.from;
					e = Math.max(e, unitEnd);
				}
			} else if (s > cmdTok.from && s < unitEnd && e < unitEnd) {
				// Selection starts on a brace of one arg and crosses into another arg (e.g. `{a}{b}` without `\frac`).
				const strictlyInsideOneArg = cmd.argRanges.some(arg => {
					if (!arg.isBrace) return false;
					const openTok = tokens[arg.startIdx];
					const closeTok = tokens[arg.endIdx];
					return s >= openTok.to && e <= closeTok.from;
				});
				if (!strictlyInsideOneArg) {
					s = cmdTok.from;
					e = Math.max(e, unitEnd);
				}
			}
		}

		// Also handle unknown \command{...} when e lands right after an unknown \command immediately followed by {.
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok.kind !== 'cmd' || !/^\\[a-zA-Z]+$/.test(tok.raw)) continue;
			if (tok.raw === '\\begin' || tok.raw === '\\end') continue;
			if (tok.from >= s && tok.to === e && i + 1 < tokens.length && tokens[i + 1].kind === 'lbrace') {
				const close = findMatchingRBrace(tokens, i + 1);
				if (close !== -1) e = tokens[close].to;
			}
		}

		// 5. Never start on a bare ^ / _ or end on a bare ^ / _.
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok.kind !== 'script') continue;
			if (tok.from === s) {
				const baseStart = findScriptBaseStart(tokens, i);
				if (baseStart !== null) s = Math.min(s, baseStart);
			}
			if (tok.to === e) {
				const arg = consumeSingleArg(tokens, i + 1);
				if (arg) e = Math.max(e, tokens[arg.end].to);
			}
		}

		// 6. Balance \left ... \right pairs crossed by [s, e].
		for (const pair of leftRightPairs) {
			const hasLeft = s <= pair.leftStart && pair.leftEnd <= e;
			const hasRight = s <= pair.rightStart && pair.rightEnd <= e;
			if (hasLeft && !hasRight) e = Math.max(e, pair.rightEnd);
			else if (!hasLeft && hasRight) s = Math.min(s, pair.leftStart);
		}

		if (s === prevS && e === prevE) break;
	}

	return { from: s, to: e };
}

/**
 * Align a document selection against all $...$ and $$...$$ math ranges:
 * - If strictly inside a math body, align to valid TeX syntax units inside that body.
 * - If crossing any $ / $$ delimiter boundary, expand to include the entire overlapping math formula(s)
 *   so an unmatched $ / $$ delimiter is never trapped inside a cloze.
 */
export function alignSelectionForMath(
	doc: string,
	from: number,
	to: number,
	mathRanges: readonly MathRange[],
): { from: number; to: number } {
	let s = Math.min(from, to);
	let e = Math.max(from, to);
	if (s >= e || !mathRanges.length) return { from: s, to: e };

	// Strictly inside a single math formula's body: perform fine-grained TeX syntax alignment.
	const enclosing = mathRanges.find(m => m.innerFrom <= s && e <= m.innerTo);
	if (enclosing) {
		const body = doc.slice(enclosing.innerFrom, enclosing.innerTo);
		const aligned = alignTexRange(body, s - enclosing.innerFrom, e - enclosing.innerFrom);
		return {
			from: enclosing.innerFrom + aligned.from,
			to: enclosing.innerFrom + aligned.to,
		};
	}

	// Otherwise, expand any partially crossed math formula to its full outer delimiters.
	for (const math of mathRanges) {
		if (math.to <= s || math.from >= e) continue;
		s = Math.min(s, math.from);
		e = Math.max(e, math.to);
	}
	return { from: s, to: e };
}

function consumeLineBreakSpan(tokens: readonly TexToken[], idx: number): number {
	let endIdx = idx;
	let next = skipWs(tokens, idx + 1);
	if (next < tokens.length && tokens[next].kind === 'other' && tokens[next].raw === '*') {
		endIdx = next;
		next = skipWs(tokens, next + 1);
	}
	const opt = consumeOptionalBracket(tokens, next);
	if (opt !== null) endIdx = opt;
	return endIdx;
}

/**
 * Check whether the TeX immediately preceding a cloze requires a braced argument
 * (e.g. `x^`, `A_`, or a bare mandatory-arg command like `\frac` without `{`).
 */
export function needsBracedColorWrapper(precedingTex: string): boolean {
	const tokens = tokenizeTex(precedingTex);
	const lastIdx = skipWsBack(tokens, tokens.length - 1);
	if (lastIdx < 0) return false;
	const last = tokens[lastIdx];
	if (last.kind === 'script') return true;
	if (last.kind === 'cmd' && commandMandatoryArity(last) > 0) return true;
	return false;
}

/**
 * Wrap a TeX cloze slice with `\textcolor{#hex}{...}`, automatically splitting around
 * alignment tabs (`&`), line breaks (`\\`), display-only environments, and unmatched
 * `\begin{...}` / `\end{...}` delimiters so multi-row / cross-environment selections
 * compile cleanly in MathJax while sharing one color key.
 */
export function wrapTexWithColor(content: string, colorHex: string, wrapFirstInBraces: boolean): { tex: string; coloredCount: number } {
	const tokens = tokenizeTex(content);
	if (!tokens.length) return { tex: content, coloredCount: 0 };

	// Match \begin/\end pairs inside this cloze content.
	const envMarkersByStart = new Map<number, EnvMarker>();
	const stack: EnvMarker[] = [];
	const matchedEnvs = new Map<EnvMarker, EnvMarker>();

	for (let i = 0; i < tokens.length; i++) {
		const env = parseEnvMarkerAt(tokens, i);
		if (!env) continue;
		envMarkersByStart.set(i, env);
		if (env.kind === 'begin') {
			stack.push(env);
		} else {
			for (let k = stack.length - 1; k >= 0; k--) {
				if (stack[k].name === env.name) {
					const [open] = stack.splice(k, 1);
					matchedEnvs.set(open, env);
					matchedEnvs.set(env, open);
					break;
				}
			}
		}
		i = env.endIdx;
	}

	// Collect structural split ranges [from, to] in content that must remain outside \textcolor{...}{...}.
	const splitSpans: { from: number; to: number }[] = [];
	let braceDepth = 0;
	let inlineEnvDepth = 0;

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		const env = envMarkersByStart.get(i);
		if (env) {
			const isMatched = matchedEnvs.has(env);
			const isDisplayOnly = DISPLAY_ONLY_ENVIRONMENTS.has(env.name);
			if (isMatched && !isDisplayOnly) {
				// Complete inline-able environment (e.g. \begin{cases}...\end{cases} fully inside cloze):
				// keep intact inside \textcolor so even the outer delimiters are masked.
				if (env.kind === 'begin') inlineEnvDepth++;
				else inlineEnvDepth = Math.max(0, inlineEnvDepth - 1);
			} else if (inlineEnvDepth === 0 && braceDepth === 0) {
				// Unmatched \begin/\end or top-level display-only env header/footer: split around it.
				splitSpans.push({ from: env.from, to: env.to });
			}
			i = env.endIdx;
			continue;
		}

		if (tok.kind === 'lbrace') {
			braceDepth++;
			continue;
		}
		if (tok.kind === 'rbrace') {
			braceDepth = Math.max(0, braceDepth - 1);
			continue;
		}

		if (braceDepth === 0 && inlineEnvDepth === 0) {
			if (tok.kind === 'amp') {
				splitSpans.push({ from: tok.from, to: tok.to });
			} else if (tok.kind === 'cmd' && tok.raw === '\\\\') {
				const endIdx = consumeLineBreakSpan(tokens, i);
				splitSpans.push({ from: tok.from, to: tokens[endIdx].to });
				i = endIdx;
			}
		}
	}

	let tex = '';
	let cursor = 0;
	let coloredCount = 0;

	const emitPiece = (piece: string, isFirstAtStart: boolean) => {
		const trimmed = piece.trim();
		if (!trimmed) {
			tex += piece;
			return;
		}
		const leadingLen = piece.length - piece.trimStart().length;
		const trailingStart = leadingLen + trimmed.length;
		const colored = `\\textcolor{#${colorHex}}{${trimmed}}`;
		tex += piece.slice(0, leadingLen)
			+ (isFirstAtStart && wrapFirstInBraces ? `{${colored}}` : colored)
			+ piece.slice(trailingStart);
		coloredCount++;
	};

	for (const span of splitSpans) {
		if (span.from > cursor) {
			emitPiece(content.slice(cursor, span.from), cursor === 0);
		}
		tex += content.slice(span.from, span.to);
		cursor = span.to;
	}
	if (cursor < content.length) {
		emitPiece(content.slice(cursor), cursor === 0);
	}

	return { tex, coloredCount };
}

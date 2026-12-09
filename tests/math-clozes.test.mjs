import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { transform } from 'esbuild';

async function loadModule(name, deps = {}) {
	const raw = await readFile(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
	const { code } = await transform(raw, { loader: 'ts', format: 'cjs' });
	const mod = { exports: {} };
	new Function('module', 'exports', 'require', code)(mod, mod.exports, id => {
		if (id in deps) return deps[id];
		throw new Error(`Unexpected dependency: ${id}`);
	});
	return mod.exports;
}

const markers = await loadModule('cloze-markers');
const consts = await loadModule('const');
const texCloze = await loadModule('tex-cloze', { './cloze-markers': markers });
const ops = await loadModule('cloze-operations', {
	'./cloze-markers': markers,
	'./tex-cloze': texCloze,
});

const notices = [];
class MockNotice {
	constructor(message, duration) {
		notices.push({ message, duration });
	}
}

const mathClozes = await loadModule('math-clozes', {
	obsidian: { renderMath: () => null, Notice: MockNotice },
	'./const': consts,
	'./cloze-markers': markers,
	'./tex-cloze': texCloze,
	'./lang': {
		__esModule: true,
		default: {
			math_cloze_fallback_warning: 'FALLBACK_WARN',
		},
	},
});

function toggleAt(doc, substring) {
	const from = doc.indexOf(substring);
	assert.ok(from >= 0, `Substring not found: ${substring}`);
	const plan = ops.planToggleCloze(doc, [{ from, to: from + substring.length }]);
	return { doc: ops.applyTextEdits(doc, plan.edits), plan };
}

test('findMathRanges detects inline $...$, single-line $$...$$, and multi-line $$ blocks while ignoring code and currency', () => {
	const doc = [
		'---',
		'price: $a+b$',
		'---',
		'Cost is $5 and $10, escaped \\$x\\$, code `$y$`, math $a+b$ and $$c+d$$.',
		'$$',
		'\\begin{cases} x = 1 \\\\ y = 2 \\end{cases}',
		'$$',
	].join('\n');

	const ranges = markers.findMathRanges(doc);
	assert.equal(ranges.length, 3);
	assert.equal(doc.slice(ranges[0].from, ranges[0].to), '$a+b$');
	assert.equal(ranges[0].display, false);
	assert.equal(doc.slice(ranges[1].from, ranges[1].to), '$$c+d$$');
	assert.equal(ranges[1].display, true);
	assert.equal(doc.slice(ranges[2].innerFrom, ranges[2].innerTo).trim(), '\\begin{cases} x = 1 \\\\ y = 2 \\end{cases}');
	assert.equal(ranges[2].display, true);
});

test('alignSelectionForMath snaps cut LaTeX commands, braces, scripts, \\left...\\right, and crossed $ delimiters', () => {
	// 1. User screenshot scenario: cutting across \end{cases} and mid-\boldsymbol{n}_2
	const doc1 =
		'- 一般式: $\\begin{cases}A_1x+B_1y+C_1z+D_1=0,\\:\\boldsymbol{n}_1=(A_1,\\:B_1,\\:C_1),\\\\A_2x+B_2y+C_2z+D_2=0,\\:\\boldsymbol{n}_2=(A_2,\\:B_2,\\:C_2)\\end{cases},\\:\\boldsymbol{s}=\\boldsymbol{n}_1\\times\\boldsymbol{n}_2$';
	const cutSel =
		'x+B_2y+C_2z+D_2=0,\\:\\boldsymbol{n}_2=(A_2,\\:B_2,\\:C_2)\\end{cases},\\:\\boldsymbol{s}=\\boldsymbol{n}_1\\times\\bold';
	const res1 = toggleAt(doc1, cutSel);
	assert.ok(
		res1.doc.includes('\\\\A_2⟦cloze⟧x+B_2y+C_2z+D_2=0,\\:\\boldsymbol{n}_2=(A_2,\\:B_2,\\:C_2)\\end{cases},\\:\\boldsymbol{s}=\\boldsymbol{n}_1\\times\\boldsymbol{n}⟦/cloze⟧_2$'),
		`Unexpected aligned doc1: ${res1.doc}`,
	);

	// 2. Cutting \frac{a+b}{c+d}
	const fracDoc = '$x + \\frac{a+b}{c+d} + y$';
	// Strictly inside numerator stays exact
	assert.equal(toggleAt(fracDoc, 'a+b').doc, '$x + \\frac{⟦cloze⟧a+b⟦/cloze⟧}{c+d} + y$');
	// Selecting `{a+b}` shrinks cleanly inside braces
	assert.equal(toggleAt(fracDoc, '{a+b}').doc, '$x + \\frac{⟦cloze⟧a+b⟦/cloze⟧}{c+d} + y$');
	// Cutting `\frac{a` expands to whole `\frac{a+b}{c+d}`
	assert.equal(toggleAt(fracDoc, '\\frac{a').doc, '$x + ⟦cloze⟧\\frac{a+b}{c+d}⟦/cloze⟧ + y$');
	// Cutting `b}{c` expands to whole `\frac{a+b}{c+d}`
	assert.equal(toggleAt(fracDoc, 'b}{c').doc, '$x + ⟦cloze⟧\\frac{a+b}{c+d}⟦/cloze⟧ + y$');

	// 3. Bare scripts ^ / _
	const scriptDoc = '$E = mc^2$';
	assert.equal(toggleAt(scriptDoc, '2').doc, '$E = mc^⟦cloze⟧2⟦/cloze⟧$');
	assert.equal(toggleAt(scriptDoc, '^2').doc, '$E = m⟦cloze⟧c^2⟦/cloze⟧$');
	assert.equal(toggleAt(scriptDoc, 'c^').doc, '$E = m⟦cloze⟧c^2⟦/cloze⟧$');

	// 4. \left( ... \right)
	const lrDoc = '$\\left(a + b\\right) = c$';
	assert.equal(toggleAt(lrDoc, 'a + b').doc, '$\\left(⟦cloze⟧a + b⟦/cloze⟧\\right) = c$');
	assert.equal(toggleAt(lrDoc, '\\left(a').doc, '$⟦cloze⟧\\left(a + b\\right)⟦/cloze⟧ = c$');
	assert.equal(toggleAt(lrDoc, 'b\\right)').doc, '$⟦cloze⟧\\left(a + b\\right)⟦/cloze⟧ = c$');

	// 5. Crossing $ delimiter expands to whole formula
	const crossDoc = '前缀 $a + b = c$ 后缀';
	assert.equal(toggleAt(crossDoc, '前缀 $a +').doc, '⟦cloze⟧前缀 $a + b = c$⟦/cloze⟧ 后缀');
	assert.equal(toggleAt(crossDoc, 'b = c$ 后缀').doc, '前缀 ⟦cloze⟧$a + b = c$ 后缀⟦/cloze⟧');

	// 6. Existing cloze with URL-encoded %XX Chinese hint earlier in same formula does not break alignment
	const hintedDoc = '$⟦cloze:%E6%8F%90%E7%A4%BA⟧A_1x⟦/cloze⟧ + \\boldsymbol{n}_2$';
	const resHinted = toggleAt(hintedDoc, '\\bold');
	assert.equal(resHinted.doc, '$⟦cloze:%E6%8F%90%E7%A4%BA⟧A_1x⟦/cloze⟧ + ⟦cloze⟧\\boldsymbol{n}⟦/cloze⟧_2$');
});

test('prepareMathClozes splits \\textcolor cleanly across \\\\, &, unmatched \\begin/\\end, and display-only envs while bracing scripts', () => {
	// 1. Cross-\end{cases} partial cloze (user's exact formula)
	const src1 =
		'\\begin{cases}A_1x=0,\\\\A_2⟦cloze⟧x+B_2y=0\\end{cases},\\:\\boldsymbol{s}=\\boldsymbol{n}_1\\times\\boldsymbol{n}⟦/cloze⟧_2';
	const clozes1 = markers.parseClozes(src1, { skipCode: false });
	const prep1 = mathClozes.prepareMathClozes(src1, 0, clozes1);
	assert.equal(
		prep1.tex,
		'\\begin{cases}A_1x=0,\\\\A_2\\textcolor{#1d4e00}{x+B_2y=0}\\end{cases}\\textcolor{#1d4e00}{,\\:\\boldsymbol{s}=\\boldsymbol{n}_1\\times\\boldsymbol{n}}_2',
	);
	assert.equal(prep1.answers[0].segments, 2);

	// 2. Multi-row & multi-column inside cases/aligned
	const src2 = '\\begin{aligned}x &⟦cloze⟧= 1 \\\\[4pt] y &= 2⟦/cloze⟧\\end{aligned}';
	const prep2 = mathClozes.prepareMathClozes(src2, 0, markers.parseClozes(src2, { skipCode: false }));
	assert.equal(
		prep2.tex,
		'\\begin{aligned}x &\\textcolor{#1d4e00}{= 1} \\\\[4pt] \\textcolor{#1d4e00}{y} &\\textcolor{#1d4e00}{= 2}\\end{aligned}',
	);
	assert.equal(prep2.answers[0].segments, 3);

	// 3. Complete inline-able \begin{cases}...\end{cases} strictly inside cloze stays intact
	const src3 = 'f(x) = ⟦cloze⟧\\begin{cases}1 \\\\ 2\\end{cases}⟦/cloze⟧';
	const prep3 = mathClozes.prepareMathClozes(src3, 0, markers.parseClozes(src3, { skipCode: false }));
	assert.equal(prep3.tex, 'f(x) = \\textcolor{#1d4e00}{\\begin{cases}1 \\\\ 2\\end{cases}}');
	assert.equal(prep3.answers[0].segments, 1);

	// 4. Display-only \begin{align}...\end{align} splits into cells even when complete
	const src4 = '⟦cloze⟧\\begin{align}a &= 1 \\\\ b &= 2\\end{align}⟦/cloze⟧';
	const prep4 = mathClozes.prepareMathClozes(src4, 0, markers.parseClozes(src4, { skipCode: false }));
	assert.equal(
		prep4.tex,
		'\\begin{align}\\textcolor{#1d4e00}{a} &\\textcolor{#1d4e00}{= 1} \\\\ \\textcolor{#1d4e00}{b} &\\textcolor{#1d4e00}{= 2}\\end{align}',
	);
	assert.equal(prep4.answers[0].segments, 4);

	// 5. Bare subscript / superscript wraps \textcolor in braces
	const src5 = 'A_⟦cloze⟧1⟦/cloze⟧ + x^⟦cloze⟧2⟦/cloze⟧';
	const prep5 = mathClozes.prepareMathClozes(src5, 0, markers.parseClozes(src5, { skipCode: false }));
	assert.equal(prep5.tex, 'A_{\\textcolor{#1d4e00}{1}} + x^{\\textcolor{#1d4e01}{2}}');
});

test('markMathAnswers binds multi-segment math nodes into one shared group and reportMathClozeFallback deduplicates notices', () => {
	// Lightweight DOM mock for mjx-mstyle nodes
	class El {
		constructor(tag, color = '') {
			this.tagName = tag;
			this.parentNode = null;
			this.childNodes = [];
			this.children = [];
			this.classes = new Set();
			this.attrs = new Map();
			this.dataset = {};
			this.style = {
				color,
				removeProperty: prop => { if (prop === 'color') this.style.color = ''; },
			};
			this.classList = {
				add: (...c) => c.forEach(x => this.classes.add(x)),
				contains: c => this.classes.has(c),
			};
			this.ownerDocument = { createElement: t => new El(t) };
		}
		set className(v) { this.classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
		get className() { return Array.from(this.classes).join(' '); }
		setAttribute(k, v) { this.attrs.set(k, String(v)); }
		getAttribute(k) { return this.attrs.get(k) ?? null; }
		append(...nodes) {
			for (const n of nodes) {
				if (n.parentNode) {
					const prev = n.parentNode;
					prev.childNodes = prev.childNodes.filter(c => c !== n);
					prev.children = prev.children.filter(c => c !== n);
				}
				n.parentNode = this;
				this.childNodes.push(n);
				this.children.push(n);
			}
		}
		appendChild(n) { this.append(n); return n; }
		contains(other) {
			if (other === this) return true;
			return this.children.some(c => c.contains(other));
		}
		querySelectorAll(sel) {
			const res = [];
			const walk = node => {
				for (const ch of node.children) {
					if (sel === '[style*="color"]' && ch.style.color) res.push(ch);
					if (sel === 'mjx-merror' && ch.tagName === 'mjx-merror') res.push(ch);
					walk(ch);
				}
			};
			walk(this);
			return res;
		}
		querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
	}

	const src = '\\begin{cases}a \\\\ ⟦cloze:tip⟧b \\end{cases}, c⟦/cloze⟧';
	const prep = mathClozes.prepareMathClozes(src, 0, markers.parseClozes(src, { skipCode: false }));
	const root = new El('mjx-container');
	const seg1 = new El('mjx-mstyle', prep.answers[0].color);
	const nestedDup = new El('mjx-mstyle', prep.answers[0].color);
	seg1.append(nestedDup);
	const seg2 = new El('mjx-mstyle', prep.answers[0].color);
	seg2.append(new El('mjx-mi'));
	root.append(seg1, seg2);

	const ok = mathClozes.markMathAnswers(root, prep, true);
	assert.equal(ok, true);
	assert.equal(seg1.classList.contains('cloze-custom'), true);
	assert.equal(seg2.classList.contains('cloze-custom'), true);
	// Nested duplicate color node must NOT be promoted into a separate cloze-custom
	assert.equal(nestedDup.classList.contains('cloze-custom'), false);
	// Both top-level segments share one cloze group; hint only on first segment
	assert.ok(seg1.dataset.clozeGroup);
	assert.equal(seg1.dataset.clozeGroup, seg2.dataset.clozeGroup);
	assert.equal(seg1.getAttribute('data-cloze-hint'), 'tip');
	assert.equal(seg2.getAttribute('data-cloze-hint'), null);
	// Live Preview answer index set on inner content wrapper
	assert.equal(seg1.children[0].dataset.clozeAnswerIndex, '0');
	assert.equal(seg2.children[0].dataset.clozeAnswerIndex, '0');

	// Error case triggers false & deduplicated warning notice
	const errRoot = new El('mjx-container');
	errRoot.append(new El('mjx-merror'));
	assert.equal(mathClozes.markMathAnswers(errRoot, prep, true), false);

	notices.length = 0;
	const origWarn = console.warn;
	const warns = [];
	console.warn = (...args) => warns.push(args);
	try {
		mathClozes.reportMathClozeFallback(prep);
		mathClozes.reportMathClozeFallback(prep);
	} finally {
		console.warn = origWarn;
	}
	assert.equal(notices.length, 1);
	assert.equal(notices[0].message, 'FALLBACK_WARN');
	assert.equal(warns.length, 2);
});

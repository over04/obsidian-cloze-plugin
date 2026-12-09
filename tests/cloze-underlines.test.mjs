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

class MarkdownRenderChild {
	constructor(containerEl) {
		this.containerEl = containerEl;
		this.cleanups = [];
	}
	register(fn) { this.cleanups.push(fn); }
	unload() {
		this.onunload?.();
		for (const fn of this.cleanups) fn();
	}
}

const underlines = await loadModule('cloze-underlines', {
	obsidian: { MarkdownRenderChild },
});

const settingTabMod = await loadModule('settings/settingTab', {
	obsidian: { App: class {}, Setting: class {}, PluginSettingTab: class {} },
	'src/lang': {},
	'./settingData': { HINT_STRATEGY: { none: 0, count: 1, percentage: 2 } },
});

const editorExt = await loadModule('editor-extension', {
	obsidian: { finishRenderMath: async () => {}, renderMath: () => ({}) },
	'@codemirror/state': {
		Annotation: { define: () => ({ of: () => ({}) }) },
		ChangeSet: { of: () => ({}) },
		EditorSelection: { create: () => ({}), range: () => ({}), cursor: () => ({}) },
		EditorState: { transactionFilter: { of: () => ({}) } },
		Prec: { high: x => x, highest: x => x },
		StateEffect: { define: () => ({ is: () => false, of: () => ({}) }) },
		Transaction: { remote: {}, userEvent: {} },
	},
	'@codemirror/view': {
		Decoration: { none: {}, mark: () => ({ range: () => ({}) }), replace: () => ({ range: () => ({}) }), set: () => ({}) },
		EditorView: { domEventHandlers: () => ({}), atomicRanges: { of: () => ({}) } },
		RectangleMarker: class {},
		ViewPlugin: { define: () => ({}) },
		keymap: { of: () => ({}) },
		layer: () => ({}),
	},
	'./cloze-underlines': underlines,
	'./math-clozes': { markMathAnswers: () => false, prepareMathClozes: () => null, renderCleanMath: () => ({}), reportMathClozeFallback: () => {} },
	'./cloze-markers': { closeToken: '', extractLineBlockPrefix: () => '', findDisplayMathRanges: () => [], findMathRanges: () => [], parseClozes: () => [] },
	'./cloze-operations': { computeLivePreviewRepairs: () => [] },
	'./lang': {},
});

// ---------- computeTextBox ----------

test('computeTextBox clamps negative actualBoundingBoxDescent so punctuation never produces strikethrough or negative heights', () => {
	// Simulate "-" or "^" whose actualBoundingBoxDescent is -6px (entirely above baseline)
	const rect = { top: 100, bottom: 120, height: 20 };
	const metrics = {
		fontBoundingBoxAscent: 16,
		fontBoundingBoxDescent: 4,
		actualBoundingBoxDescent: -6,
	};
	const box = underlines.computeTextBox(rect, metrics);
	assert.equal(box.baseline, 116);
	assert.equal(box.bottom, 116);
	assert.ok(box.bottom >= box.baseline);
	assert.ok(box.bottom > rect.top);
});

// ---------- measureUnderlineRows (multi-line + inline math merging) ----------

test('measureUnderlineRows merges tall inline math fractions with same-line text and splits wrapped lines cleanly', () => {
	const makeTextNode = (data, rects) => ({
		nodeType: 3,
		data,
		_rects: rects,
		parentElement: { style: {} },
	});

	const makeEl = (tag, opts = {}) => ({
		nodeType: 1,
		tagName: tag.toUpperCase(),
		childNodes: opts.children ?? [],
		matches: sel => sel.split(',').some(s => {
			const t = s.trim();
			if (t === tag) return true;
			if (t.startsWith('.') && (opts.classes ?? []).includes(t.slice(1))) return true;
			return false;
		}),
		getAttribute: name => opts.attrs?.[name] ?? null,
		getBoundingClientRect: () => opts.rect ?? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 },
		querySelector: sel => opts.subMath && sel.includes('mjx-math') ? opts.subMath : null,
		querySelectorAll: () => opts.inkGlyphs ?? [],
	});

	const ownerDocument = {
		defaultView: {
			getComputedStyle: () => ({ fontStyle: 'normal', fontWeight: '400', fontSize: '16px', fontFamily: 'sans-serif' }),
		},
		createElement: () => ({
			getContext: () => ({
				measureText: () => ({ fontBoundingBoxAscent: 14, fontBoundingBoxDescent: 4, actualBoundingBoxDescent: 3 }),
			}),
		}),
		createRange: () => {
			let target;
			return {
				setStart: node => { target = node; },
				setEnd: () => {},
				getClientRects: () => target._rects,
			};
		},
	};

	// Line 1: "prefix " (y=10..28) + tall inline fraction (y=0..40) + " suffix" (y=10..28)
	// Line 2: wrapped text (y=46..64)
	const subMath = {
		getBoundingClientRect: () => ({ left: 65, right: 95, top: 0, bottom: 40, width: 30, height: 40 }),
		querySelectorAll: () => [],
	};
	const mathContainer = makeEl('mjx-container', { subMath });
	const t1 = makeTextNode('prefix ', [{ left: 10, right: 60, top: 10, bottom: 28, width: 50, height: 18 }]);
	const t2 = makeTextNode(' suffix and line 2', [
		{ left: 100, right: 160, top: 10, bottom: 28, width: 60, height: 18 },
		{ left: 10, right: 120, top: 46, bottom: 64, width: 110, height: 18 },
	]);

	const fragment = {
		nodeType: 1,
		ownerDocument,
		childNodes: [t1, mathContainer, t2],
		matches: () => false,
	};

	const rows = underlines.measureUnderlineRows([fragment]);
	// Expect exactly 2 visual rows: Line 1 (text + tall fraction merged!) and Line 2
	assert.equal(rows.length, 2);
	assert.equal(rows[0].left, 10);
	assert.equal(rows[0].right, 160);
	assert.equal(rows[0].top, 0);
	assert.equal(rows[0].underline, 40);
	assert.equal(rows[1].left, 10);
	assert.equal(rows[1].right, 120);
	assert.equal(rows[1].top, 46);
});

test('measureUnderlineRows merges inline math appearing BEFORE text on the same line', () => {
	const ownerDocument = {
		defaultView: {
			getComputedStyle: () => ({ fontStyle: 'normal', fontWeight: '400', fontSize: '16px', fontFamily: 'sans-serif' }),
		},
		createElement: () => ({
			getContext: () => ({
				measureText: () => ({ fontBoundingBoxAscent: 14, fontBoundingBoxDescent: 4, actualBoundingBoxDescent: 3 }),
			}),
		}),
		createRange: () => {
			let target;
			return {
				setStart: node => { target = node; },
				setEnd: () => {},
				getClientRects: () => target._rects,
			};
		},
	};

	const subMath = {
		getBoundingClientRect: () => ({ left: 10, right: 40, top: 0, bottom: 40, width: 30, height: 40 }),
		querySelectorAll: () => [],
	};
	const mathContainer = {
		nodeType: 1,
		matches: sel => sel.includes('mjx-container'),
		getAttribute: () => null,
		querySelector: () => subMath,
		childNodes: [],
	};
	const afterText = {
		nodeType: 3,
		data: ' equals x',
		_rects: [{ left: 45, right: 110, top: 12, bottom: 30, width: 65, height: 18 }],
		parentElement: {},
	};
	const fragment = { nodeType: 1, ownerDocument, childNodes: [mathContainer, afterText], matches: () => false };

	const rows = underlines.measureUnderlineRows([fragment]);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].left, 10);
	assert.equal(rows[0].right, 110);
	assert.equal(rows[0].underline, 40);
});

// ---------- ReadingClozeUnderlines block anchoring, scale normalization, and WeakMap hit-area lookup ----------

test('ReadingClozeUnderlines anchors to block host, normalizes CSS transform scale, maps hit areas via WeakMap, and cleans up on unload', () => {
	function makeClassList(initial = []) {
		const set = new Set(initial);
		return {
			add: (...c) => c.forEach(x => set.add(x)),
			remove: (...c) => c.forEach(x => set.delete(x)),
			contains: c => set.has(c),
			toggle: (c, force) => {
				const on = force === undefined ? !set.has(c) : Boolean(force);
				if (on) set.add(c);
				else set.delete(c);
				return on;
			},
			_set: set,
		};
	}

	function makeMockEl(tag, opts = {}) {
		const el = {
			nodeType: 1,
			tagName: tag.toUpperCase(),
			classList: makeClassList(opts.classes ?? []),
			attrs: new Map(Object.entries(opts.attrs ?? {})),
			style: {},
			childNodes: [],
			parentElement: null,
			isConnected: true,
			offsetWidth: opts.offsetWidth ?? 200,
			offsetHeight: opts.offsetHeight ?? 60,
			get className() { return Array.from(this.classList._set).join(' '); },
			set className(v) {
				this.classList._set.clear();
				String(v).split(/\s+/).filter(Boolean).forEach(c => this.classList._set.add(c));
			},
			getAttribute: name => el.attrs.get(name) ?? null,
			setAttribute: (name, val) => el.attrs.set(name, String(val)),
			hasAttribute: name => el.attrs.has(name),
			removeAttribute: name => el.attrs.delete(name),
			appendChild(child) {
				child.parentElement = el;
				el.childNodes.push(child);
				return child;
			},
			replaceChildren(...nodes) {
				el.childNodes = [];
				for (const n of nodes) el.appendChild(n);
			},
			remove() {
				if (el.parentElement) {
					const idx = el.parentElement.childNodes.indexOf(el);
					if (idx >= 0) el.parentElement.childNodes.splice(idx, 1);
					el.parentElement = null;
				}
				el.isConnected = false;
			},
			contains(other) {
				let cur = other;
				while (cur) {
					if (cur === el) return true;
					cur = cur.parentElement;
				}
				return false;
			},
			matches(sel) {
				return sel.split(',').some(s => {
					const t = s.trim();
					if (t.startsWith('.')) return el.classList.contains(t.slice(1));
					return t.toLowerCase() === el.tagName.toLowerCase();
				});
			},
			closest(sel) {
				let cur = el;
				while (cur) {
					if (cur.matches(sel)) return cur;
					cur = cur.parentElement;
				}
				return null;
			},
			querySelector(sel) {
				if (sel === ':scope > .cloze-content') {
					return el.childNodes.find(c => c.nodeType === 1 && c.classList.contains('cloze-content')) ?? null;
				}
				return null;
			},
			querySelectorAll: () => [],
			addEventListener: () => {},
			removeEventListener: () => {},
			getBoundingClientRect: () => opts.rect ?? { left: 100, top: 50, right: 200, bottom: 80, width: 100, height: 30 },
		};
		return el;
	}

	const ownerDocument = {
		defaultView: {
			getComputedStyle: () => ({ position: 'static', fontStyle: 'normal', fontWeight: '400', fontSize: '16px', fontFamily: 'sans-serif' }),
			requestAnimationFrame: fn => { fn(); return 1; },
			cancelAnimationFrame: () => {},
		},
		fonts: { addEventListener: () => {}, removeEventListener: () => {} },
		createElement: tag => {
			const created = makeMockEl(tag, { rect: { left: 100, top: 50, right: 100, bottom: 50, width: 0, height: 0 } });
			created.ownerDocument = ownerDocument;
			return created;
		},
		createRange: () => {
			let target;
			return {
				setStart: n => { target = n; },
				setEnd: () => {},
				getClientRects: () => target._rects,
			};
		},
	};

	// Simulate Canvas 0.5x zoom: offsetWidth=200, rect.width=100 => scaleX=0.5, scaleY=0.5!
	const container = makeMockEl('div', { rect: { left: 100, top: 50, right: 200, bottom: 80, width: 100, height: 30 } });
	container.ownerDocument = ownerDocument;
	const p = makeMockEl('p', {
		offsetWidth: 200,
		offsetHeight: 60,
		rect: { left: 100, top: 50, right: 200, bottom: 80, width: 100, height: 30 },
	});
	p.ownerDocument = ownerDocument;
	container.appendChild(p);

	const cloze = makeMockEl('span', {
		classes: ['cloze-custom', 'cloze', 'cloze-hide'],
		attrs: { 'data-cloze-hide': 'true' },
	});
	cloze.ownerDocument = ownerDocument;
	const content = makeMockEl('span', { classes: ['cloze-content'] });
	content.ownerDocument = ownerDocument;
	const textNode = {
		nodeType: 3,
		data: 'line one line two',
		parentElement: content,
		_rects: [
			{ left: 150, right: 200, top: 50, bottom: 60, width: 50, height: 10 },
			{ left: 100, right: 180, top: 65, bottom: 75, width: 80, height: 10 },
		],
	};
	content.childNodes.push(textNode);
	cloze.appendChild(content);
	p.appendChild(cloze);

	const controller = new underlines.ReadingClozeUnderlines(container, [cloze]);
	controller.onload();

	// Layer is mounted on block <p> (NOT inside inline <span>!)
	const layer = p.childNodes.find(c => c.classList?.contains('cloze-underline-layer'));
	assert.ok(layer);
	assert.ok(p.classList.contains('cloze-underline-host'));
	assert.equal(cloze.childNodes.find(c => c.classList?.contains('cloze-underline-layer')), undefined);

	// 2 scaled hit areas created for the 2 wrapped lines
	assert.equal(layer.childNodes.length, 2);
	const [hit1, hit2] = layer.childNodes;
	assert.equal(hit1.style.left, '100px'); // (150 - 100) / 0.5
	assert.equal(hit1.style.top, '0px');    // (50 - 50) / 0.5
	assert.equal(hit1.style.width, '100px'); // 50 / 0.5
	assert.equal(hit2.style.left, '0px');   // (100 - 100) / 0.5
	assert.equal(hit2.style.top, '30px');   // (65 - 50) / 0.5
	assert.equal(hit2.style.width, '160px'); // 80 / 0.5

	// Both hit areas map back to cloze via WeakMap
	assert.equal(underlines.getClozeForElement(hit1), cloze);
	assert.equal(underlines.getClozeForElement(hit2), cloze);
	assert.ok(hit1.classList.contains('is-cloze-hidden'));

	// Hovering does NOT disable hit-area (data-cloze-hide still set -> no hover flicker)
	cloze.classList.remove('cloze-hide');
	underlines.syncClozeHitAreaState(cloze);
	assert.ok(hit1.classList.contains('is-cloze-hidden'));

	// Permanently revealing removes data-cloze-hide -> disables hit-area pointer capture so links work
	cloze.removeAttribute('data-cloze-hide');
	underlines.syncClozeHitAreaState(cloze);
	assert.ok(!hit1.classList.contains('is-cloze-hidden'));

	// Cleanup restores host class and removes layer
	controller.unload();
	assert.ok(!p.classList.contains('cloze-underline-host'));
	assert.ok(!cloze.classList.contains('cloze-measured-underline'));
	assert.equal(p.childNodes.find(c => c.classList?.contains('cloze-underline-layer')), undefined);
});

// ---------- SettingTab.sanitizeTag ----------

test('SettingTab.sanitizeTag preserves nested slashes and Unicode/CJK tags', () => {
	const tab = Object.create(settingTabMod.default.prototype);
	assert.equal(tab.sanitizeTag('#study/math'), '#study/math');
	assert.equal(tab.sanitizeTag('复习/历史'), '#复习/历史');
	assert.equal(tab.sanitizeTag('  '), '#');
	assert.equal(tab.sanitizeTag('#'), '#');
	assert.equal(tab.sanitizeTag('my tag!'), '#my_tag_');
});

// ---------- Shared mock DOM helper for table & scale tests ----------

function makeRichMockDom() {
	const counters = { appendChild: 0, insertBefore: 0, replaceChildren: 0, remove: 0 };

	function makeClassList(initial = []) {
		const set = new Set(initial);
		return {
			add: (...c) => c.forEach(x => set.add(x)),
			remove: (...c) => c.forEach(x => set.delete(x)),
			contains: c => set.has(c),
			toggle: (c, force) => {
				const on = force === undefined ? !set.has(c) : Boolean(force);
				if (on) set.add(c);
				else set.delete(c);
				return on;
			},
			_set: set,
		};
	}

	function matchSimple(el, sel) {
		return sel.split(',').some(s => {
			const t = s.trim();
			if (t.startsWith('.')) return el.classList.contains(t.slice(1));
			return t.toLowerCase() === el.tagName.toLowerCase();
		});
	}

	const ownerDocument = {
		defaultView: null,
		fonts: { addEventListener: () => {}, removeEventListener: () => {} },
		createElement: tag => makeEl(tag),
		createRange: () => {
			let target;
			return {
				setStart: n => { target = n; },
				setEnd: () => {},
				getClientRects: () => target._rects,
			};
		},
	};

	function makeEl(tag, opts = {}) {
		const el = {
			nodeType: 1,
			tagName: tag.toUpperCase(),
			ownerDocument,
			classList: makeClassList(opts.classes ?? []),
			attrs: new Map(Object.entries(opts.attrs ?? {})),
			style: { ...(opts.style ?? {}) },
			computedStyle: {
				position: opts.position ?? 'static',
				transform: opts.transform ?? 'none',
				scale: opts.scale ?? 'none',
				zoom: opts.zoom ?? '1',
				fontStyle: 'normal',
				fontWeight: '400',
				fontSize: '16px',
				fontFamily: 'sans-serif',
			},
			childNodes: [],
			parentElement: null,
			isConnected: opts.isConnected ?? true,
			offsetWidth: opts.offsetWidth ?? 200,
			offsetHeight: opts.offsetHeight ?? 40,
			get className() { return Array.from(this.classList._set).join(' '); },
			set className(v) {
				this.classList._set.clear();
				String(v).split(/\s+/).filter(Boolean).forEach(c => this.classList._set.add(c));
			},
			getAttribute: name => el.attrs.get(name) ?? null,
			setAttribute: (name, val) => el.attrs.set(name, String(val)),
			hasAttribute: name => el.attrs.has(name),
			removeAttribute: name => el.attrs.delete(name),
			appendChild(child) {
				if (el.trackMutations) counters.appendChild++;
				if (child.parentElement) {
					const idx = child.parentElement.childNodes.indexOf(child);
					if (idx >= 0) child.parentElement.childNodes.splice(idx, 1);
				}
				child.parentElement = el;
				el.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (el.trackMutations) counters.insertBefore++;
				if (child.parentElement) {
					const oldIdx = child.parentElement.childNodes.indexOf(child);
					if (oldIdx >= 0) child.parentElement.childNodes.splice(oldIdx, 1);
				}
				child.parentElement = el;
				if (!ref) {
					el.childNodes.push(child);
				} else {
					const idx = el.childNodes.indexOf(ref);
					if (idx >= 0) el.childNodes.splice(idx, 0, child);
					else el.childNodes.push(child);
				}
				return child;
			},
			replaceChildren(...nodes) {
				if (el.trackMutations) counters.replaceChildren++;
				el.childNodes = [];
				for (const n of nodes) el.appendChild(n);
			},
			remove() {
				if (el.parentElement?.trackMutations || el.trackMutations) counters.remove++;
				if (el.parentElement) {
					const idx = el.parentElement.childNodes.indexOf(el);
					if (idx >= 0) el.parentElement.childNodes.splice(idx, 1);
					el.parentElement = null;
				}
				el.isConnected = false;
			},
			contains(other) {
				let cur = other;
				while (cur) {
					if (cur === el) return true;
					cur = cur.parentElement;
				}
				return false;
			},
			matches: sel => matchSimple(el, sel),
			closest(sel) {
				let cur = el;
				while (cur) {
					if (cur.matches(sel)) return cur;
					cur = cur.parentElement;
				}
				return null;
			},
			querySelector(sel) {
				if (sel === ':scope > .cloze-content') {
					return el.childNodes.find(c => c.nodeType === 1 && c.classList.contains('cloze-content')) ?? null;
				}
				return null;
			},
			querySelectorAll: () => [],
			addEventListener: () => {},
			removeEventListener: () => {},
			getBoundingClientRect: () => {
				if (typeof opts.getRect === 'function') return opts.getRect();
				if (el.classList.contains('cloze-underline-layer') && el.parentElement) {
					return el.parentElement.getBoundingClientRect();
				}
				return opts.rect ?? { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 };
			},
		};
		return el;
	}

	ownerDocument.defaultView = {
		getComputedStyle: el => {
			if (!el.isConnected) {
				return {
					position: '',
					transform: '',
					scale: '',
					zoom: '',
					fontStyle: 'normal',
					fontWeight: '400',
					fontSize: '16px',
					fontFamily: 'sans-serif',
				};
			}
			return el.computedStyle;
		},
		requestAnimationFrame: fn => { fn(); return 1; },
		cancelAnimationFrame: () => {},
	};

	return { makeEl, ownerDocument, counters };
}

// ---------- Detached onload() + table host positioning ----------

test('ReadingClozeUnderlines defers host positioning until connected and leaves sticky headers untouched', () => {
	const { makeEl } = makeRichMockDom();
	const container = makeEl('div', { isConnected: false });
	const table = makeEl('table', { isConnected: false });
	const th = makeEl('th', {
		isConnected: false,
		position: 'sticky',
		rect: { left: 100, top: 200, right: 300, bottom: 240, width: 200, height: 40 },
	});
	const td = makeEl('td', {
		isConnected: false,
		position: 'static',
		rect: { left: 100, top: 240, right: 300, bottom: 280, width: 200, height: 40 },
	});
	container.appendChild(table);
	table.appendChild(th);
	table.appendChild(td);

	function makeCloze(text, rect) {
		const cloze = makeEl('span', { classes: ['cloze-custom', 'cloze', 'cloze-hide'], attrs: { 'data-cloze-hide': 'true' }, isConnected: false });
		const content = makeEl('span', { classes: ['cloze-content'], isConnected: false });
		content.childNodes.push({ nodeType: 3, data: text, parentElement: content, _rects: [rect] });
		cloze.appendChild(content);
		return cloze;
	}

	const thCloze = makeCloze('Header', { left: 120, top: 210, right: 180, bottom: 228, width: 60, height: 18 });
	const tdCloze = makeCloze('Cell', { left: 120, top: 250, right: 170, bottom: 268, width: 50, height: 18 });
	th.appendChild(thCloze);
	td.appendChild(tdCloze);

	const controller = new underlines.ReadingClozeUnderlines(container, [thCloze, tdCloze]);
	controller.onload();

	// While detached, getComputedStyle returns "" so neither host should be forced yet.
	assert.ok(!td.classList.contains('cloze-underline-host'));
	assert.ok(!th.classList.contains('cloze-underline-host'));

	// Simulate Obsidian mounting container into DOM, then refreshing.
	for (const node of [container, table, th, td, thCloze, tdCloze]) node.isConnected = true;
	controller.refresh();

	assert.ok(td.classList.contains('cloze-underline-host'));
	assert.ok(!th.classList.contains('cloze-underline-host'));

	const tdLayer = td.childNodes.find(c => c.classList?.contains('cloze-underline-layer'));
	const tdHit = tdLayer.childNodes[0];
	assert.equal(tdHit.style.left, '20px');
	assert.equal(tdHit.style.top, '10px');
	assert.equal(tdHit.style.width, '50px');

	controller.unload();
	assert.ok(!td.classList.contains('cloze-underline-host'));
});

// ---------- getElementScale subpixel & transform/scale/zoom ----------

test('getElementScale ignores subpixel rect vs offsetWidth rounding and reads CSS transform, scale, and zoom', () => {
	const { makeEl } = makeRichMockDom();

	// 1. Subpixel table cell height (rect.height = 29.4 vs offsetHeight = 30) at 100% zoom -> exact 1:1
	const td = makeEl('td', {
		offsetWidth: 200,
		offsetHeight: 30,
		rect: { left: 0, top: 0, right: 199.6, bottom: 29.4, width: 199.6, height: 29.4 },
	});
	assert.deepEqual(underlines.getElementScale(td), { scaleX: 1, scaleY: 1 });

	// 2. Ancestor CSS transform matrix(0.5, 0, 0, 0.5, 0, 0) (Canvas zoom)
	const canvas = makeEl('div', { transform: 'matrix(0.5, 0, 0, 0.5, 0, 0)' });
	canvas.appendChild(td);
	assert.deepEqual(underlines.getElementScale(td), { scaleX: 0.5, scaleY: 0.5 });

	// 3. Ancestor CSS zoom + standalone scale property
	const zoomWrap = makeEl('div', { zoom: '1.5', scale: '0.8 0.6' });
	zoomWrap.appendChild(canvas);
	const combined = underlines.getElementScale(td);
	assert.ok(Math.abs(combined.scaleX - 0.5 * 1.5 * 0.8) < 1e-9);
	assert.ok(Math.abs(combined.scaleY - 0.5 * 1.5 * 0.6) < 1e-9);
});

// ---------- In-place hit-area reuse (TableTune MutationObserver loop prevention) ----------

test('ReadingClozeUnderlines reuses hit-area elements in place without childList churn on unchanged row count', () => {
	const { makeEl, counters } = makeRichMockDom();
	const container = makeEl('div');
	const td = makeEl('td', { rect: { left: 100, top: 100, right: 300, bottom: 160, width: 200, height: 60 } });
	container.appendChild(td);

	const cloze = makeEl('span', { classes: ['cloze-custom', 'cloze', 'cloze-hide'], attrs: { 'data-cloze-hide': 'true' } });
	const content = makeEl('span', { classes: ['cloze-content'] });
	const textNode = {
		nodeType: 3,
		data: 'answer text',
		parentElement: content,
		_rects: [{ left: 110, top: 112, right: 190, bottom: 130, width: 80, height: 18 }],
	};
	content.childNodes.push(textNode);
	cloze.appendChild(content);
	td.appendChild(cloze);

	const controller = new underlines.ReadingClozeUnderlines(container, [cloze]);
	controller.onload();

	const layer = td.childNodes.find(c => c.classList?.contains('cloze-underline-layer'));
	assert.equal(layer.childNodes.length, 1);
	const initialHit = layer.childNodes[0];
	assert.equal(initialHit.style.left, '10px');
	assert.equal(underlines.getClozeForElement(initialHit), cloze);

	// Start tracking mutations on layer after initial mount
	layer.trackMutations = true;

	// Simulate TableTune reflow moving the cell rect without changing line count
	textNode._rects = [{ left: 135, top: 120, right: 225, bottom: 138, width: 90, height: 18 }];
	controller.refresh();

	assert.equal(layer.childNodes.length, 1);
	assert.equal(layer.childNodes[0], initialHit);
	assert.equal(initialHit.style.left, '35px');
	assert.equal(initialHit.style.top, '20px');
	assert.equal(initialHit.style.width, '90px');
	assert.deepEqual(counters, { appendChild: 0, insertBefore: 0, replaceChildren: 0, remove: 0 });

	// Expanding 1 -> 2 lines reuses initialHit and inserts only 1 new element
	textNode._rects = [
		{ left: 135, top: 120, right: 280, bottom: 138, width: 145, height: 18 },
		{ left: 105, top: 140, right: 165, bottom: 158, width: 60, height: 18 },
	];
	controller.refresh();
	assert.equal(layer.childNodes.length, 2);
	assert.equal(layer.childNodes[0], initialHit);
	assert.equal(counters.insertBefore, 1);
	assert.equal(counters.remove, 0);

	// Shrinking 2 -> 1 line reuses initialHit and removes only the extra element
	textNode._rects = [{ left: 135, top: 120, right: 225, bottom: 138, width: 90, height: 18 }];
	controller.refresh();
	assert.equal(layer.childNodes.length, 1);
	assert.equal(layer.childNodes[0], initialHit);
	assert.equal(counters.remove, 1);
	assert.equal(underlines.getClozeForElement(initialHit), cloze);

	controller.unload();
});

// ---------- Live Preview nested table EditorView scoping ----------

test('belongsToEditor isolates outer EditorView from nested table cell EditorViews', () => {
	const { makeEl } = makeRichMockDom();
	const outerContent = makeEl('div', { classes: ['cm-content'] });
	const outerLine = makeEl('span', { classes: ['cm-cloze-content'] });
	const tableWidget = makeEl('div', { classes: ['cm-table-widget'] });
	const cellContent = makeEl('div', { classes: ['cm-content'] });
	const cellLine = makeEl('span', { classes: ['cm-cloze-content'] });
	const cellMath = makeEl('div', { classes: ['math'] });

	outerContent.appendChild(outerLine);
	outerContent.appendChild(tableWidget);
	tableWidget.appendChild(cellContent);
	cellContent.appendChild(cellLine);
	cellContent.appendChild(cellMath);

	const outerView = { contentDOM: outerContent };
	const cellView = { contentDOM: cellContent };

	assert.equal(editorExt.belongsToEditor(outerLine, outerView), true);
	assert.equal(editorExt.belongsToEditor(cellLine, outerView), false);
	assert.equal(editorExt.belongsToEditor(cellMath, outerView), false);
	assert.equal(editorExt.belongsToEditor(cellLine, cellView), true);
	assert.equal(editorExt.belongsToEditor(cellMath, cellView), true);
});

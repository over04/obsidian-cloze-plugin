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

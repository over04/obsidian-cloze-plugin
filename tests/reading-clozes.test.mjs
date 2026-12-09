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

// Lightweight DOM mock supporting the exact DOM APIs used by reading-clozes.ts
class MockNode {
	constructor(nodeType, ownerDocument) {
		this.nodeType = nodeType;
		this.ownerDocument = ownerDocument;
		this.parentNode = null;
		this.childNodes = [];
	}
	get parentElement() {
		return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
	}
	get firstChild() {
		return this.childNodes[0] ?? null;
	}
	get nextSibling() {
		if (!this.parentNode) return null;
		const idx = this.parentNode.childNodes.indexOf(this);
		return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
	}
	get isConnected() {
		let cur = this;
		while (cur.parentNode) cur = cur.parentNode;
		return cur.nodeType === 9 || cur._root === true;
	}
	appendChild(child) {
		return this.insertBefore(child, null);
	}
	insertBefore(child, ref) {
		if (child.parentNode) child.parentNode.removeChild(child);
		child.parentNode = this;
		if (ref === null || ref === undefined) {
			this.childNodes.push(child);
		} else {
			const idx = this.childNodes.indexOf(ref);
			if (idx < 0) throw new Error('Reference node not found');
			this.childNodes.splice(idx, 0, child);
		}
		return child;
	}
	removeChild(child) {
		const idx = this.childNodes.indexOf(child);
		if (idx >= 0) {
			this.childNodes.splice(idx, 1);
			child.parentNode = null;
		}
		return child;
	}
}

class MockText extends MockNode {
	constructor(data, doc) {
		super(3, doc);
		this.data = String(data);
	}
	get textContent() { return this.data; }
	set textContent(v) { this.data = String(v); }
	deleteData(offset, count) {
		if (offset < 0 || offset > this.data.length) throw new RangeError('IndexSizeError');
		this.data = this.data.slice(0, offset) + this.data.slice(offset + count);
	}
	splitText(offset) {
		if (offset < 0 || offset > this.data.length) throw new RangeError('IndexSizeError');
		const tail = new MockText(this.data.slice(offset), this.ownerDocument);
		this.data = this.data.slice(0, offset);
		if (this.parentNode) {
			this.parentNode.insertBefore(tail, this.nextSibling);
		}
		return tail;
	}
	toHTML() { return this.data; }
}

class MockComment extends MockNode {
	constructor(data, doc) {
		super(8, doc);
		this.data = data;
	}
	toHTML() { return `<!--${this.data}-->`; }
}

class MockClassList {
	constructor(el) {
		this.el = el;
		this.set = new Set();
	}
	syncFromString(str) {
		this.set = new Set(str.split(/\s+/).filter(Boolean));
	}
	toString() {
		return Array.from(this.set).join(' ');
	}
	add(...cls) { cls.forEach(c => c && this.set.add(c)); }
	remove(...cls) { cls.forEach(c => this.set.delete(c)); }
	contains(c) { return this.set.has(c); }
	replace(a, b) {
		if (!this.set.has(a)) return false;
		this.set.delete(a);
		this.set.add(b);
		return true;
	}
}

function matchesSimple(el, part) {
	const trimmed = part.trim();
	if (!trimmed) return false;
	const attrMatch = trimmed.match(/\[([^\]=]+)(?:="([^"]*)")?\]/);
	let rest = trimmed;
	if (attrMatch) {
		const val = el.getAttribute(attrMatch[1]);
		if (val === null) return false;
		if (attrMatch[2] !== undefined && val !== attrMatch[2]) return false;
		rest = trimmed.replace(attrMatch[0], '');
	}
	const classes = rest.match(/\.[a-zA-Z0-9_-]+/g) ?? [];
	const tag = rest.replace(/\.[a-zA-Z0-9_-]+/g, '');
	if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
	for (const cls of classes) {
		if (!el.classList.contains(cls.slice(1))) return false;
	}
	return true;
}

class MockElement extends MockNode {
	constructor(tagName, doc) {
		super(1, doc);
		this.tagName = tagName.toUpperCase();
		this.classList = new MockClassList(this);
		this.attrs = new Map();
		this.dataset = new Proxy({}, {
			get: (_t, prop) => {
				const key = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
				return this.attrs.has(key) ? this.attrs.get(key) : undefined;
			},
			set: (_t, prop, val) => {
				const key = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
				this.attrs.set(key, String(val));
				return true;
			},
		});
	}
	get className() { return this.classList.toString(); }
	set className(v) { this.classList.syncFromString(String(v)); }
	getAttribute(name) {
		if (name === 'class') return this.className || null;
		return this.attrs.has(name) ? this.attrs.get(name) : null;
	}
	setAttribute(name, val) {
		if (name === 'class') this.className = val;
		else this.attrs.set(name, String(val));
	}
	get textContent() {
		return this.childNodes.map(c => c.nodeType === 3 ? c.data : c.nodeType === 1 ? c.textContent : '').join('');
	}
	set textContent(v) {
		this.childNodes = [];
		if (v) this.appendChild(this.ownerDocument.createTextNode(String(v)));
	}
	matches(selector) {
		return selector.split(',').some(sel => matchesSimple(this, sel));
	}
	querySelectorAll(selector) {
		const out = [];
		const walk = node => {
			for (const child of node.childNodes) {
				if (child.nodeType === 1) {
					if (child.matches(selector)) out.push(child);
					walk(child);
				}
			}
		};
		walk(this);
		return out;
	}
	querySelector(selector) {
		return this.querySelectorAll(selector)[0] ?? null;
	}
	toHTML() {
		const attrs = [];
		if (this.className) attrs.push(`class="${this.className}"`);
		for (const [k, v] of this.attrs.entries()) attrs.push(`${k}="${v}"`);
		const open = attrs.length ? `<${this.tagName.toLowerCase()} ${attrs.join(' ')}>` : `<${this.tagName.toLowerCase()}>`;
		const voidTags = new Set(['BR', 'IMG', 'INPUT', 'HR']);
		if (voidTags.has(this.tagName)) return open;
		return `${open}${this.childNodes.map(c => c.toHTML()).join('')}</${this.tagName.toLowerCase()}>`;
	}
}

class MockDocument {
	createElement(tag) { return new MockElement(tag, this); }
	createTextNode(text) { return new MockText(text, this); }
	createComment(text) { return new MockComment(text, this); }
}

function h(doc, tag, props = {}, ...children) {
	const el = doc.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (k === 'class') el.className = v;
		else el.setAttribute(k, v);
	}
	for (const ch of children) {
		el.appendChild(typeof ch === 'string' ? doc.createTextNode(ch) : ch);
	}
	return el;
}

const markers = await loadModule('cloze-markers');
const consts = await loadModule('const');
const texCloze = await loadModule('tex-cloze', { './cloze-markers': markers });
const mathClozes = await loadModule('math-clozes', {
	obsidian: { renderMath: () => null },
	'./const': consts,
	'./cloze-markers': markers,
	'./tex-cloze': texCloze,
	'./lang': { default: {} },
});
const reading = await loadModule('reading-clozes', {
	'./cloze-markers': markers,
	'./math-clozes': mathClozes,
});

test('prepareReadingClozes wraps multi-line <br> cloze as one span without corruption', () => {
	const doc = new MockDocument();
	const root = h(doc, 'div', {},
		h(doc, 'p', {},
			'prefix ⟦cloze:%E6%8F%90%E7%A4%BA⟧line 1',
			h(doc, 'br'),
			'line 2',
			h(doc, 'br'),
			'line 3⟦/cloze⟧ suffix',
		),
	);

	reading.prepareReadingClozes(root);
	assert.equal(
		root.toHTML(),
		'<div><p>prefix <span class="cloze-custom" data-cloze-hint="提示">line 1<br>line 2<br>line 3</span> suffix</p></div>',
	);
});

test('prepareReadingClozes does NOT corrupt inline tags (<strong>, <a>) when a cloze crosses tag boundaries', () => {
	const doc = new MockDocument();
	const root = h(doc, 'div', {},
		h(doc, 'p', {},
			h(doc, 'strong', {}, '⟦cloze:h1⟧bold part'),
			' normal part⟦/cloze⟧ after',
		),
	);

	reading.prepareReadingClozes(root);
	const clozes = root.querySelectorAll('.cloze-custom');
	assert.equal(clozes.length, 2);
	assert.equal(clozes[0].parentElement.tagName, 'STRONG');
	assert.equal(clozes[0].textContent, 'bold part');
	assert.equal(clozes[0].getAttribute('data-cloze-hint'), 'h1');
	assert.equal(clozes[1].parentElement.tagName, 'P');
	assert.equal(clozes[1].textContent, ' normal part');
	assert.equal(clozes[1].getAttribute('data-cloze-hint'), null);
	assert.equal(clozes[0].dataset.clozeGroup, clozes[1].dataset.clozeGroup);
	assert.ok(!root.textContent.includes('⟦'));
});

test('prepareReadingClozes supports cross-block clozes across list items and blockquotes while preserving chrome', () => {
	const doc = new MockDocument();
	const root = h(doc, 'div', {},
		h(doc, 'ul', {},
			h(doc, 'li', {}, h(doc, 'div', { class: 'list-bullet' }), '⟦cloze⟧first item'),
			h(doc, 'li', {}, h(doc, 'div', { class: 'list-bullet' }), 'second item⟦/cloze⟧'),
		),
	);

	reading.prepareReadingClozes(root);
	const clozes = root.querySelectorAll('.cloze-custom');
	assert.equal(clozes.length, 2);
	assert.equal(clozes[0].textContent, 'first item');
	assert.equal(clozes[1].textContent, 'second item');
	assert.equal(clozes[0].dataset.clozeGroup, clozes[1].dataset.clozeGroup);
	assert.equal(root.querySelectorAll('.list-bullet').length, 2);
	// Bullets remain outside .cloze-custom
	for (const bullet of root.querySelectorAll('.list-bullet')) {
		assert.notEqual(bullet.parentElement.className, 'cloze-custom');
	}
});

test('prepareReadingClozes handles markers split across multiple text nodes without IndexSizeError', () => {
	const doc = new MockDocument();
	const root = h(doc, 'div', {},
		h(doc, 'p', {},
			'pre ⟦cloze:a',
			h(doc, 'em', {}, 'b'),
			'c⟧hello⟦/cloze⟧ post',
		),
	);

	reading.prepareReadingClozes(root);
	const clozes = root.querySelectorAll('.cloze-custom');
	assert.equal(clozes.length, 1);
	assert.equal(clozes[0].textContent, 'hello');
	assert.equal(clozes[0].getAttribute('data-cloze-hint'), 'abc');
	assert.ok(!root.textContent.includes('⟦'));
});

test('prepareReadingClozes links text and math segments with shared data-cloze-group', () => {
	const doc = new MockDocument();
	const mathEl = h(doc, 'span', { class: 'math math-inline' }, 'x + y⟦/cloze⟧ = z');
	const root = h(doc, 'div', {},
		h(doc, 'p', {}, 'see ⟦cloze⟧value ', mathEl, ' end'),
	);

	const pending = reading.prepareReadingClozes(root);
	assert.equal(pending.size, 1);
	assert.ok(pending.has(mathEl));
	const prepared = pending.get(mathEl);
	assert.equal(prepared.answers.length, 1);
	const textCloze = root.querySelector('.cloze-custom');
	assert.ok(textCloze);
	assert.equal(textCloze.textContent, 'value ');
	assert.equal(textCloze.dataset.clozeGroup, prepared.answers[0].group);
});

test('transformAutoBracketClozes converts text safely without corrupting attributes, MathJax, pre, or existing clozes', () => {
	const doc = new MockDocument();
	const root = h(doc, 'div', {},
		h(doc, 'h6', {}, 'Title [secret]'),
		h(doc, 'p', {},
			'Normal [one] ',
			h(doc, 'a', { href: '/path/[keep]' }, 'link [two]'),
			' ',
			h(doc, 'span', { class: 'cloze-custom', 'data-cloze-hint': '[hint]' }, 'inside [do not nest]'),
			' ',
			h(doc, 'span', { class: 'math' }, 'a[0] + b[1]'),
		),
		h(doc, 'pre', {}, h(doc, 'code', {}, 'arr[0]')),
	);

	reading.transformAutoBracketClozes(root, /\[([^\[\]\r\n]+)\]/g);
	const autos = root.querySelectorAll('.cloze-auto-span');
	assert.deepEqual(autos.map(a => a.textContent), ['secret', 'one', 'two']);
	assert.equal(root.querySelector('a').getAttribute('href'), '/path/[keep]');
	assert.equal(root.querySelector('.cloze-custom').getAttribute('data-cloze-hint'), '[hint]');
	assert.equal(root.querySelector('.cloze-custom').querySelector('.cloze-auto-span'), null);
	assert.equal(root.querySelector('.math').textContent, 'a[0] + b[1]');
	assert.equal(root.querySelector('pre').querySelector('code').textContent, 'arr[0]');
});

test('prepareReadingClozes handles zero-gap adjacent clozes in the same text node', () => {
	const doc = new MockDocument();
	const root = h(doc, 'div', {},
		h(doc, 'p', {}, '⟦cloze⟧first⟦/cloze⟧⟦cloze:two⟧second⟦/cloze⟧'),
	);

	reading.prepareReadingClozes(root);
	assert.equal(
		root.toHTML(),
		'<div><p><span class="cloze-custom">first</span><span class="cloze-custom" data-cloze-hint="two">second</span></p></div>',
	);
});

test('prepareReadingClozes handles cloze ending inside <strong> without pulling outside text into bold', () => {
	const doc = new MockDocument();
	const root = h(doc, 'div', {},
		h(doc, 'p', {},
			'prefix ⟦cloze⟧text ',
			h(doc, 'strong', {}, 'bold⟦/cloze⟧ tail'),
		),
	);

	reading.prepareReadingClozes(root);
	const clozes = root.querySelectorAll('.cloze-custom');
	assert.equal(clozes.length, 2);
	assert.equal(clozes[0].parentElement.tagName, 'P');
	assert.equal(clozes[0].textContent, 'text ');
	assert.equal(clozes[1].parentElement.tagName, 'STRONG');
	assert.equal(clozes[1].textContent, 'bold');
	assert.equal(clozes[0].dataset.clozeGroup, clozes[1].dataset.clozeGroup);
	assert.equal(root.querySelector('strong').textContent, 'bold tail');
});

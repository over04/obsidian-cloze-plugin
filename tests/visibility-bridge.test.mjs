import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { transform } from 'esbuild';

function evaluate(source, load) {
	const module = { exports: {} };
	new Function('module', 'exports', 'require', source)(module, module.exports, load);
	return module.exports;
}
const compile = async name => (await transform(await readFile(new URL('../src/' + name + '.ts', import.meta.url), 'utf8'), {
	loader: 'ts', format: 'cjs',
})).code;
const bridge = evaluate(await compile('visibility-bridge'), () => { throw Error('Unexpected dependency'); });

class Doc extends EventTarget {
	createEvent(type) {
		assert.equal(type, 'CustomEvent');
		// Use Node's EventTarget but the same initialization contract as DOM CustomEvent.
		return { initCustomEvent(name, bubbles, cancelable, detail) {
			this.event = new CustomEvent(name, { bubbles, cancelable, detail });
		} };
	}
	dispatchEvent(event) { return super.dispatchEvent(event.event ?? event); }
	query(sourcePath) {
		const detail = { sourcePath };
		this.dispatchEvent(new CustomEvent('over04-cloze:query-v1', { detail }));
		return detail.state;
	}
}

class TFile {
	constructor(path) { this.path = path; }
}
class Plugin {
	events = [];
	disposers = [];
	commands = new Map();
	register(dispose) { this.disposers.push(dispose); }
	registerEvent(dispose) { this.register(dispose); }
	addCommand(command) { this.commands.set(command.id, command); }
	addRibbonIcon(_icon, _label, fn) { this.ribbon = fn; }
	addSettingTab() {}
	registerMarkdownPostProcessor() {}
	registerDomEvent() {}
	registerEditorExtension() {}
	async loadData() { return this.data; }
	async saveData(data) { this.saved = { ...data }; }
	stop() { for (const dispose of this.disposers) dispose(); }
}

const Cloze = evaluate(await compile('main'), id => {
	if (id === './visibility-bridge') return bridge;
	if (id === 'obsidian') return {
		Plugin, TFile, getAllTags: cache => [...(cache.tags ?? []), ...(cache.frontmatter?.tags ?? [])],
	};
	if (id === './settings/settingTab') return class {};
	if (id === './editor-extension') return () => ({});
	if (id === './lang' || id === './lang/en') return {};
	return {};
}).default;

function subscribe() {
	const listeners = new Map();
	return {
		on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); },
		fire(name, ...args) { listeners.get(name)?.(...args); },
	};
}

test('installed Cloze bridge responds per note and broadcasts real global visibility changes', async () => {
	const main = new Doc();
	const existing = new Doc();
	const newlyOpened = new Doc();
	globalThis.document = main;
	const tagged = new TFile('nested/Tagged.md');
	const untagged = new TFile('Untagged.md');
	const cached = new Map([[tagged, { frontmatter: { tags: ['#study'] } }], [untagged, { tags: ['#other'] }]]);
	const workspace = { ...subscribe(),
		getActiveViewOfType: () => ({ file: tagged }),
		getMostRecentLeaf: () => ({ containerEl: { querySelectorAll: () => [{ querySelectorAll: () => [] }] } }),
		getLeavesOfType: () => [{ view: { containerEl: { ownerDocument: existing } } }],
		onLayoutReady: fn => { workspace.layoutReady = fn; },
		updateOptions: () => { workspace.updates++; },
		updates: 0,
	};
	const cloze = new Cloze();
	cloze.data = { defaultHide: true, selectorTag: '#Study' };
	cloze.app = {
		workspace,
		vault: { getAbstractFileByPath: path => [tagged, untagged].find(file => file.path === path) },
		metadataCache: { ...subscribe(), getFileCache: file => cached.get(file) },
	};
	const docs = [main, existing, newlyOpened];
	const events = [];
	for (const doc of docs) doc.addEventListener('over04-cloze:change-v1', event => {
		events.push({ doc, detail: event.detail, state: doc.query(tagged.path) });
	});
	await cloze.onload();
	assert.deepEqual(events.map(event => event.detail), [{ reason: 'availability' }, { reason: 'availability' }]);
	assert.equal(newlyOpened.query(tagged.path), undefined);
	workspace.fire('window-open', null, { document: newlyOpened });
	assert.deepEqual(events.pop().state, { enabled: true, hidden: true });
	for (const doc of docs) {
		assert.deepEqual(doc.query(tagged.path), { enabled: true, hidden: true });
		assert.deepEqual(doc.query(untagged.path), { enabled: false, hidden: false });
		assert.equal(doc.query(2), undefined);
		doc.dispatchEvent(new CustomEvent('over04-cloze:query-v1', { detail: Object.freeze({ sourcePath: tagged.path }) }));
	}
	events.length = 0;
	cloze.commands.get('toggle-cloze').callback();
	assert.equal(workspace.updates, 1);
	assert.deepEqual(events.map(event => event.detail), docs.map(() => ({ reason: 'toggle' })));
	assert.deepEqual(events.map(event => event.state), docs.map(() => ({ enabled: true, hidden: false })));
	cloze.ribbon();
	assert.deepEqual(existing.query(tagged.path), { enabled: true, hidden: true });
	events.length = 0;
	cached.set(untagged, { tags: ['#STUDY'] });
	cloze.app.metadataCache.fire('changed', untagged);
	assert.deepEqual(events.map(event => event.detail), docs.map(() => ({ reason: 'availability', sourcePath: untagged.path })));
	assert.deepEqual(existing.query(untagged.path), { enabled: true, hidden: true });
	events.length = 0;
	cloze.settings.selectorTag = '';
	cloze.settings.defaultHide = false;
	await cloze.saveSettings();
	assert.deepEqual(events.map(event => event.detail), docs.map(() => ({ reason: 'settings' })));
	assert.deepEqual(existing.query(untagged.path), { enabled: true, hidden: false });
	events.length = 0;
	workspace.fire('window-close', null, { document: newlyOpened });
	assert.equal(events[0].state, undefined);
	cloze.stop();
	workspace.layoutReady();
	for (const doc of docs) assert.equal(doc.query(tagged.path), undefined);
	assert.equal(events.length, 3);
});

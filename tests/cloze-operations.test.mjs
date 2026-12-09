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
const texCloze = await loadModule('tex-cloze', { './cloze-markers': markers });
const ops = await loadModule('cloze-operations', {
	'./cloze-markers': markers,
	'./tex-cloze': texCloze,
});

function applyAdd(doc, selections, options) {
	const plan = ops.planAddCloze(doc, selections, options);
	return { doc: ops.applyTextEdits(doc, plan.edits), plan };
}

function applyRemove(doc, selections) {
	const plan = ops.planRemoveCloze(doc, selections);
	return { doc: ops.applyTextEdits(doc, plan.edits), plan };
}

function applyToggle(doc, selections) {
	const plan = ops.planToggleCloze(doc, selections);
	return { doc: ops.applyTextEdits(doc, plan.edits), plan };
}

function simulateLiveEdit(oldDoc, rawChanges) {
	// rawChanges: [{ from, to, insert }] sorted ascending, non-overlapping.
	let newDoc = '';
	let cursor = 0;
	let delta = 0;
	const docChanges = [];
	for (const ch of rawChanges) {
		newDoc += oldDoc.slice(cursor, ch.from) + ch.insert;
		const fromB = ch.from + delta;
		const toB = fromB + ch.insert.length;
		docChanges.push({ fromA: ch.from, toA: ch.to, fromB, toB, inserted: ch.insert });
		delta += ch.insert.length - (ch.to - ch.from);
		cursor = ch.to;
	}
	newDoc += oldDoc.slice(cursor);
	const repairs = ops.computeLivePreviewRepairs(oldDoc, newDoc, docChanges);
	return {
		afterRaw: newDoc,
		finalDoc: ops.applyTextEdits(newDoc, repairs),
		repairs,
	};
}

// ---------- parseClozes & parseMarkerTokens ----------

test('parseClozes ignores frontmatter, fenced code blocks, inline code, and newline-spanning broken openers', () => {
	const doc = [
		'---',
		'title: ⟦cloze⟧frontmatter⟦/cloze⟧',
		'---',
		'Normal ⟦cloze:tip%201⟧answer⟦/cloze⟧ and `⟦cloze⟧inline code⟦/cloze⟧`.',
		'```js',
		'const s = "⟦cloze⟧fenced⟦/cloze⟧";',
		'```',
		'~~~',
		'⟦cloze⟧tilde fenced⟦/cloze⟧',
		'~~~',
		'Broken ⟦cloze:unclosed',
		'next line⟧ text',
		'Math $x + ⟦cloze⟧y⟦/cloze⟧$',
	].join('\n');

	const clozes = markers.parseClozes(doc);
	assert.equal(clozes.length, 2);
	assert.equal(doc.slice(clozes[0].contentFrom, clozes[0].contentTo), 'answer');
	assert.equal(markers.decodeClozeHint(clozes[0].hint), 'tip 1');
	assert.equal(doc.slice(clozes[1].contentFrom, clozes[1].contentTo), 'y');
});

// ---------- wrapClozeLines ----------

test('wrapClozeLines preserves Markdown headings, lists, tasks, quotes, callouts, tables, math, code fences, HR, and block IDs', () => {
	const input = [
		'## Heading Title',
		'- list item ^block-1',
		'  - [x] task item',
		'1. ordered item',
		'> [!note]+ Callout Title',
		'> [!tip]',
		'> > nested quote',
		'| Col A | Col B |',
		'| --- | :---: |',
		'| val `a|b` | val 2 |',
		'---',
		'```ts',
		'const a = 1;',
		'```',
		'$$',
		'\\begin{aligned}',
		'a &= b',
		'\\end{aligned}',
		'$$',
		'$$x + y$$',
	].join('\n');

	const expected = [
		'## ⟦cloze⟧Heading Title⟦/cloze⟧',
		'- ⟦cloze⟧list item⟦/cloze⟧ ^block-1',
		'  - [x] ⟦cloze⟧task item⟦/cloze⟧',
		'1. ⟦cloze⟧ordered item⟦/cloze⟧',
		'> [!note]+ ⟦cloze⟧Callout Title⟦/cloze⟧',
		'> [!tip]',
		'> > ⟦cloze⟧nested quote⟦/cloze⟧',
		'| ⟦cloze⟧Col A⟦/cloze⟧ | ⟦cloze⟧Col B⟦/cloze⟧ |',
		'| --- | :---: |',
		'| ⟦cloze⟧val `a|b`⟦/cloze⟧ | ⟦cloze⟧val 2⟦/cloze⟧ |',
		'---',
		'```ts',
		'const a = 1;',
		'```',
		'$$',
		'⟦cloze⟧\\begin{aligned}',
		'a &= b',
		'\\end{aligned}⟦/cloze⟧',
		'$$',
		'$$⟦cloze⟧x + y⟦/cloze⟧$$',
	].join('\n');

	assert.equal(markers.wrapClozeLines(input, 0), expected);
});

test('wrapClozeLines omits empty hint suffix and respects mid-line selections', () => {
	assert.equal(markers.wrapClozeLines('  hello  ', 5, ''), '  ⟦cloze⟧hello⟦/cloze⟧  ');
	assert.equal(markers.wrapClozeLines('  hello  ', 5, '   '), '  ⟦cloze⟧hello⟦/cloze⟧  ');
	assert.equal(markers.wrapClozeLines('---', 4), '⟦cloze⟧---⟦/cloze⟧');
	assert.equal(markers.wrapClozeLines('hello', 0, '提示 A/B'), '⟦cloze:%E6%8F%90%E7%A4%BA%20A%2FB⟧hello⟦/cloze⟧');
});

// ---------- planAddCloze (exhaustive anti-duplication & combination tests) ----------

test('planAddCloze never duplicates clozes across raw, Live Preview visual, subset, or whitespace-padded selections', () => {
	const doc = 'foo ⟦cloze:tip⟧hello world⟦/cloze⟧ bar';
	const c = markers.parseClozes(doc)[0];

	// 1. Exact raw range [c.from, c.to]
	assert.equal(applyAdd(doc, [{ from: c.from, to: c.to }]).plan.changed, false);
	// 2. Exact Live Preview visual range [c.contentFrom, c.contentTo]
	assert.equal(applyAdd(doc, [{ from: c.contentFrom, to: c.contentTo }]).plan.changed, false);
	// 3. Strict subset "world"
	const worldStart = doc.indexOf('world');
	assert.equal(applyAdd(doc, [{ from: worldStart, to: worldStart + 5 }]).plan.changed, false);
	// 4. Padded with surrounding spaces " ⟦cloze:tip⟧hello world⟦/cloze⟧ "
	assert.equal(applyAdd(doc, [{ from: c.from - 1, to: c.to + 1 }]).plan.changed, false);
	// 5. Partial marker selection inside opening marker
	assert.equal(applyAdd(doc, [{ from: c.from + 2, to: c.contentFrom + 3 }]).plan.changed, false);

	// 6. Selecting full list line including "- " prefix & trailing block ID preserves existing hint and does not duplicate
	const listLine = '- ⟦cloze:keep⟧list item⟦/cloze⟧ ^id-1\n';
	assert.equal(applyAdd(listLine, [{ from: 0, to: listLine.length }]).plan.changed, false);
	const listInfo = ops.inspectAddClozeTarget(listLine, [{ from: 0, to: listLine.length }]);
	assert.deepEqual(listInfo, { hasTarget: true, previewText: 'list item', existingHint: 'keep' });

	// 7. Selecting two already-clozed lines together is a no-op
	const twoLines = '⟦cloze⟧line 1⟦/cloze⟧\n⟦cloze⟧line 2⟦/cloze⟧';
	assert.equal(applyAdd(twoLines, [{ from: 7, to: twoLines.length - 8 }]).plan.changed, false);

	// 8. Selecting from visual start of an existing list cloze onto the next plain list item wraps line 2 without duplicating line 1
	const mixedList = '- ⟦cloze⟧item 1⟦/cloze⟧\n- item 2';
	assert.equal(
		applyAdd(mixedList, [{ from: mixedList.indexOf('item 1'), to: mixedList.length }]).doc,
		'- ⟦cloze⟧item 1⟦/cloze⟧\n- ⟦cloze⟧item 2⟦/cloze⟧',
	);
});

test('planAddCloze with updateHint updates or clears existing cloze hint cleanly', () => {
	const doc = 'foo ⟦cloze:old⟧hello world⟦/cloze⟧ bar';
	const c = markers.parseClozes(doc)[0];

	// Pre-fill inspection
	const info = ops.inspectAddClozeTarget(doc, [{ from: c.contentFrom, to: c.contentTo }]);
	assert.deepEqual(info, { hasTarget: true, previewText: 'hello world', existingHint: 'old' });

	// Update hint via visual selection
	const updated = applyAdd(doc, [{ from: c.contentFrom, to: c.contentTo }], { hint: 'new hint', updateHint: true });
	assert.equal(updated.doc, 'foo ⟦cloze:new%20hint⟧hello world⟦/cloze⟧ bar');

	// Clear hint via collapsed cursor inside cloze
	const cleared = applyAdd(updated.doc, [{ from: c.contentFrom + 2, to: c.contentFrom + 2 }], { hint: '', updateHint: true });
	assert.equal(cleared.doc, 'foo ⟦cloze⟧hello world⟦/cloze⟧ bar');
});

test('planAddCloze cleanly merges left-overlap, right-overlap, span-two-clozes, and superset selections', () => {
	// Left partial overlap: "[abc ⟦cloze⟧def] ghi⟦/cloze⟧"
	const leftDoc = 'abc ⟦cloze⟧def ghi⟦/cloze⟧';
	assert.equal(
		applyAdd(leftDoc, [{ from: 0, to: leftDoc.indexOf('def') + 3 }]).doc,
		'⟦cloze⟧abc def ghi⟦/cloze⟧',
	);

	// Right partial overlap: "⟦cloze⟧abc [def⟦/cloze⟧ ghi]"
	const rightDoc = '⟦cloze⟧abc def⟦/cloze⟧ ghi';
	assert.equal(
		applyAdd(rightDoc, [{ from: rightDoc.indexOf('def'), to: rightDoc.length }]).doc,
		'⟦cloze⟧abc def ghi⟦/cloze⟧',
	);

	// Span from inside cloze 1 to inside cloze 2
	const twoDoc = '⟦cloze⟧aa bb⟦/cloze⟧ mid ⟦cloze⟧cc dd⟦/cloze⟧';
	assert.equal(
		applyAdd(twoDoc, [{ from: twoDoc.indexOf('bb'), to: twoDoc.indexOf('cc') + 2 }]).doc,
		'⟦cloze⟧aa bb mid cc dd⟦/cloze⟧',
	);

	// Superset enclosing 2 clozes with surrounding text
	const supDoc = 'pre ⟦cloze⟧a⟦/cloze⟧ mid ⟦cloze⟧b⟦/cloze⟧ post';
	assert.equal(
		applyAdd(supDoc, [{ from: 0, to: supDoc.length }]).doc,
		'⟦cloze⟧pre a mid b post⟦/cloze⟧',
	);
});

test('planAddCloze snaps zero-content adjacent boundary bleeds without touching neighboring clozes', () => {
	// Live Preview selected "foo" plus trailing hidden "⟦cloze⟧" of adjacent cloze
	const beforeDoc = 'foo⟦cloze⟧bar⟦/cloze⟧';
	const cBefore = markers.parseClozes(beforeDoc)[0];
	assert.equal(
		applyAdd(beforeDoc, [{ from: 0, to: cBefore.contentFrom }]).doc,
		'⟦cloze⟧foo⟦/cloze⟧⟦cloze⟧bar⟦/cloze⟧',
	);

	// Live Preview selected hidden "⟦/cloze⟧" of previous cloze plus "bar"
	const afterDoc = '⟦cloze⟧foo⟦/cloze⟧bar';
	const cAfter = markers.parseClozes(afterDoc)[0];
	assert.equal(
		applyAdd(afterDoc, [{ from: cAfter.contentTo, to: afterDoc.length }]).doc,
		'⟦cloze⟧foo⟦/cloze⟧⟦cloze⟧bar⟦/cloze⟧',
	);

	// Two adjacent clozes: visually selecting the second one with start bled to first.contentTo
	const adjDoc = '⟦cloze⟧a⟦/cloze⟧⟦cloze⟧b⟦/cloze⟧';
	const [c1, c2] = markers.parseClozes(adjDoc);
	const res = applyAdd(adjDoc, [{ from: c1.contentTo, to: c2.contentTo }], { hint: 'B', updateHint: true });
	assert.equal(res.doc, '⟦cloze⟧a⟦/cloze⟧⟦cloze:B⟧b⟦/cloze⟧');
});

test('planAddCloze cleans orphaned stray markers, handles multi-cursor, and respects display math', () => {
	const strayDoc = 'hello ⟦cloze⟧ world';
	assert.equal(
		applyAdd(strayDoc, [{ from: 0, to: strayDoc.length }]).doc,
		'⟦cloze⟧hello  world⟦/cloze⟧',
	);

	const multiDoc = 'one two three';
	const multi = applyAdd(multiDoc, [{ from: 0, to: 3 }, { from: 8, to: 13 }]);
	assert.equal(multi.doc, '⟦cloze⟧one⟦/cloze⟧ two ⟦cloze⟧three⟦/cloze⟧');

	const mathDoc = '$$\na + b\nc + d\n$$';
	const innerFrom = mathDoc.indexOf('a');
	const innerTo = mathDoc.indexOf('d') + 1;
	assert.equal(
		applyAdd(mathDoc, [{ from: innerFrom, to: innerTo }]).doc,
		'$$\n⟦cloze⟧a + b\nc + d⟦/cloze⟧\n$$',
	);
});

// ---------- planRemoveCloze (all combinations) ----------

test('planRemoveCloze works on visual selection, raw selection, superset, partial overlap, collapsed cursor, and stray markers', () => {
	const doc = 'pre ⟦cloze:tip⟧hello world⟦/cloze⟧ mid ⟦cloze⟧second⟦/cloze⟧ post';
	const [c1, c2] = markers.parseClozes(doc);

	// 1. Live Preview visual selection of c1 (markers outside selection!)
	assert.equal(
		applyRemove(doc, [{ from: c1.contentFrom, to: c1.contentTo }]).doc,
		'pre hello world mid ⟦cloze⟧second⟦/cloze⟧ post',
	);

	// 2. Superset containing c1 (previously blocked by protectClozeMarkers!)
	assert.equal(
		applyRemove(doc, [{ from: 0, to: c1.to + 4 }]).doc,
		'pre hello world mid ⟦cloze⟧second⟦/cloze⟧ post',
	);

	// 3. Partial selection strictly inside c1 ("world")
	const w = doc.indexOf('world');
	assert.equal(
		applyRemove(doc, [{ from: w, to: w + 5 }]).doc,
		'pre hello world mid ⟦cloze⟧second⟦/cloze⟧ post',
	);

	// 4. Visual selection spanning from inside c1 to inside c2 (missing BOTH outer markers!)
	assert.equal(
		applyRemove(doc, [{ from: w, to: c2.contentFrom + 3 }]).doc,
		'pre hello world mid second post',
	);

	// 5. Collapsed cursor inside c2
	assert.equal(
		applyRemove(doc, [{ from: c2.contentFrom + 2, to: c2.contentFrom + 2 }]).doc,
		'pre ⟦cloze:tip⟧hello world⟦/cloze⟧ mid second post',
	);

	// 6. Zero-content boundary bleed next to c2 does NOT remove c2
	assert.equal(
		applyRemove(doc, [{ from: c1.to, to: c2.contentFrom }]).plan.changed,
		false,
	);

	// 7. Orphan stray marker cleanup
	const broken = 'alpha ⟦cloze⟧ beta ⟦/cloze⟧ gamma ⟦/cloze⟧';
	assert.equal(
		applyRemove(broken, [{ from: 0, to: broken.length }]).doc,
		'alpha  beta  gamma ',
	);
});

// ---------- computeLivePreviewRepairs ----------

test('computeLivePreviewRepairs allows whole-cloze deletes, removes empty shells, repairs one-sided breaks, and blocks nested paste', () => {
	// 1. Whole cloze deletion is allowed cleanly (no leftover markers!)
	const doc1 = 'foo ⟦cloze⟧bar⟦/cloze⟧ baz';
	assert.equal(simulateLiveEdit(doc1, [{ from: 0, to: doc1.length, insert: '' }]).finalDoc, '');
	assert.equal(simulateLiveEdit(doc1, [{ from: 0, to: doc1.length, insert: 'replaced' }]).finalDoc, 'replaced');

	// 2. Emptying a cloze deletes its invisible empty shell
	const doc2 = 'foo ⟦cloze⟧a⟦/cloze⟧ bar';
	const c2 = markers.parseClozes(doc2)[0];
	assert.equal(
		simulateLiveEdit(doc2, [{ from: c2.contentFrom, to: c2.contentTo, insert: '' }]).finalDoc,
		'foo  bar',
	);

	// 3. Replacing content inside a cloze preserves the cloze
	assert.equal(
		simulateLiveEdit(doc2, [{ from: c2.contentFrom, to: c2.contentTo, insert: 'xyz' }]).finalDoc,
		'foo ⟦cloze⟧xyz⟦/cloze⟧ bar',
	);

	// 4. Deleting across right boundary preserves balanced cloze around remaining left text
	const doc4 = '⟦cloze⟧hello world⟦/cloze⟧ tail';
	assert.equal(
		simulateLiveEdit(doc4, [{ from: doc4.indexOf(' world'), to: doc4.length, insert: '' }]).finalDoc,
		'⟦cloze⟧hello⟦/cloze⟧',
	);

	// 5. Deleting across left boundary preserves balanced cloze around remaining right text
	const doc5 = 'head ⟦cloze:h⟧hello world⟦/cloze⟧';
	assert.equal(
		simulateLiveEdit(doc5, [{ from: 0, to: doc5.indexOf('world'), insert: '' }]).finalDoc,
		'⟦cloze:h⟧world⟦/cloze⟧',
	);

	// 6. Deleting from inside cloze 1 across gap into inside cloze 2 repairs BOTH cleanly
	const doc6 = '⟦cloze⟧aaa bbb⟦/cloze⟧ mid ⟦cloze⟧ccc ddd⟦/cloze⟧';
	assert.equal(
		simulateLiveEdit(doc6, [{ from: doc6.indexOf('bbb'), to: doc6.indexOf(' ddd'), insert: '' }]).finalDoc,
		'⟦cloze⟧aaa ⟦/cloze⟧⟦cloze⟧ ddd⟦/cloze⟧',
	);

	// 7. Anti-nested paste inside an existing cloze strips pasted markers
	const doc7 = '⟦cloze⟧outer text⟦/cloze⟧';
	const insertAt = doc7.indexOf('text');
	assert.equal(
		simulateLiveEdit(doc7, [{ from: insertAt, to: insertAt, insert: '⟦cloze:tip⟧inner⟦/cloze⟧ ' }]).finalDoc,
		'⟦cloze⟧outer inner text⟦/cloze⟧',
	);

	// 8. Pasting empty cloze markers replacing all content removes the empty shell cleanly
	assert.equal(
		simulateLiveEdit(doc2, [{ from: c2.contentFrom, to: c2.contentTo, insert: '⟦cloze⟧⟦/cloze⟧' }]).finalDoc,
		'foo  bar',
	);

	// 9. Pasting a cloze in plain text outside existing clozes stays intact
	const doc9 = 'plain  ⟦cloze⟧existing⟦/cloze⟧';
	assert.equal(
		simulateLiveEdit(doc9, [{ from: 6, to: 6, insert: '⟦cloze⟧pasted⟦/cloze⟧' }]).finalDoc,
		'plain ⟦cloze⟧pasted⟦/cloze⟧ ⟦cloze⟧existing⟦/cloze⟧',
	);

	// 10. Partially damaging an opening marker restores the clean marker
	const doc10 = '⟦cloze⟧hello⟦/cloze⟧';
	assert.equal(
		simulateLiveEdit(doc10, [{ from: 5, to: 9, insert: '' }]).finalDoc,
		'⟦cloze⟧llo⟦/cloze⟧',
	);
});

// ---------- planToggleCloze (unified single-hotkey add/remove toggle) ----------

test('planToggleCloze cancels clozes whenever selection contains/overlaps any cloze, preserves selection, and re-wraps on second press', () => {
	// 1. Plain text -> Press 1 adds cloze (cursor placed at end) -> Press 2 immediately removes it
	const plain = 'hello world';
	const p1 = applyToggle(plain, [{ from: 0, to: 5 }]);
	assert.equal(p1.plan.action, 'add');
	assert.equal(p1.doc, '⟦cloze⟧hello⟦/cloze⟧ world');
	assert.deepEqual(p1.plan.resultingSelections, [{ from: 20, to: 20 }]);

	const p2 = applyToggle(p1.doc, p1.plan.resultingSelections);
	assert.equal(p2.plan.action, 'remove');
	assert.equal(p2.doc, 'hello world');
	assert.deepEqual(p2.plan.resultingSelections, [{ from: 5, to: 5 }]);

	// 2. Mixed selection (plain text + existing cloze) -> Press 1 cancels inner cloze & preserves whole selection -> Press 2 wraps whole selection
	const mixed = 'pre ⟦cloze⟧inner⟦/cloze⟧ post';
	const m1 = applyToggle(mixed, [{ from: 0, to: mixed.length }]);
	assert.equal(m1.plan.action, 'remove');
	assert.equal(m1.doc, 'pre inner post');
	assert.deepEqual(m1.plan.resultingSelections, [{ from: 0, to: 'pre inner post'.length }]);

	const m2 = applyToggle(m1.doc, m1.plan.resultingSelections);
	assert.equal(m2.plan.action, 'add');
	assert.equal(m2.doc, '⟦cloze⟧pre inner post⟦/cloze⟧');

	// 3. Partial overlap (plain + half of cloze) -> Press 1 cancels cloze & preserves selection -> Press 2 wraps selected slice
	const partial = 'abc ⟦cloze⟧def ghi⟦/cloze⟧';
	const part1 = applyToggle(partial, [{ from: 0, to: partial.indexOf('def') + 3 }]);
	assert.equal(part1.plan.action, 'remove');
	assert.equal(part1.doc, 'abc def ghi');
	assert.deepEqual(part1.plan.resultingSelections, [{ from: 0, to: 7 }]);

	const part2 = applyToggle(part1.doc, part1.plan.resultingSelections);
	assert.equal(part2.plan.action, 'add');
	assert.equal(part2.doc, '⟦cloze⟧abc def⟦/cloze⟧ ghi');

	// 4. Visual selection in Live Preview (inside hidden markers) -> Press 1 cancels & keeps text selected -> Press 2 re-wraps
	const visual = 'foo ⟦cloze⟧bar⟦/cloze⟧ baz';
	const vc = markers.parseClozes(visual)[0];
	const v1 = applyToggle(visual, [{ from: vc.contentFrom, to: vc.contentTo }]);
	assert.equal(v1.plan.action, 'remove');
	assert.equal(v1.doc, 'foo bar baz');
	assert.deepEqual(v1.plan.resultingSelections, [{ from: 4, to: 7 }]);

	const v2 = applyToggle(v1.doc, v1.plan.resultingSelections);
	assert.equal(v2.plan.action, 'add');
	assert.equal(v2.doc, 'foo ⟦cloze⟧bar⟦/cloze⟧ baz');

	// 5. Collapsed cursor inside cloze -> removes it cleanly
	const collapsed = applyToggle(visual, [{ from: vc.contentFrom + 1, to: vc.contentFrom + 1 }]);
	assert.equal(collapsed.plan.action, 'remove');
	assert.equal(collapsed.doc, 'foo bar baz');

	// 6. Zero-content boundary bleed next to existing cloze adds new cloze without cancelling neighbor
	const adjacent = 'foo⟦cloze⟧bar⟦/cloze⟧';
	const ac = markers.parseClozes(adjacent)[0];
	const a1 = applyToggle(adjacent, [{ from: 0, to: ac.contentFrom }]);
	assert.equal(a1.plan.action, 'add');
	assert.equal(a1.doc, '⟦cloze⟧foo⟦/cloze⟧⟦cloze⟧bar⟦/cloze⟧');
});

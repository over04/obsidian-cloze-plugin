import {
	ClozeRange,
	MarkerToken,
	MathRange,
	TextRange,
	closeToken,
	decodeClozeHint,
	extractLineBlockPrefix,
	findIgnoredRanges,
	findMathRanges,
	formatOpenToken,
	markerPattern,
	parseClozes,
	parseMarkerTokens,
	stripClozeMarkers,
	wrapClozeLines,
} from './cloze-markers';
import { alignSelectionForMath } from './tex-cloze';

export interface SelectionRange {
	from: number;
	to: number;
}

export interface TextEdit {
	from: number;
	to: number;
	insert: string;
}

export interface ClozeEditPlan {
	action?: 'add' | 'remove' | 'none';
	edits: TextEdit[];
	/** Resulting cursor offsets in the updated document (placed right after modified ranges). */
	cursorPositions: number[];
	/** Resulting selection ranges in the updated document (collapsed after add, preserved after remove). */
	resultingSelections: SelectionRange[];
	changed: boolean;
}

export interface AddClozeOptions {
	hint?: string;
	/**
	 * When true (add-cloze-with-hint), selecting inside or across a single existing cloze
	 * updates its hint instead of being a no-op.
	 */
	updateHint?: boolean;
}

export interface AddClozeTargetInfo {
	hasTarget: boolean;
	previewText: string;
	existingHint: string;
}

export interface DocChange {
	fromA: number;
	toA: number;
	fromB: number;
	toB: number;
	inserted: string;
}

function normalizeRange(range: SelectionRange): SelectionRange {
	return range.from <= range.to ? { from: range.from, to: range.to } : { from: range.to, to: range.from };
}

/**
 * In Live Preview, a selection visually ending right before a cloze (or starting right after one)
 * can accidentally include the zero-width hidden opening/closing marker with zero content selected.
 * Snap those zero-content boundary bleeds back outside the adjacent cloze so it is never touched.
 */
export function normalizeSelectionAgainstClozes(
	from: number,
	to: number,
	clozes: readonly ClozeRange[],
): SelectionRange {
	let s = Math.min(from, to);
	let e = Math.max(from, to);
	if (s === e) return { from: s, to: e };

	for (const c of clozes) {
		if (e > c.to && s >= c.contentTo && s < c.to) {
			s = c.to;
		}
		if (s < c.from && e > c.from && e <= c.contentFrom) {
			e = c.from;
		}
	}
	return s <= e ? { from: s, to: e } : { from: s, to: s };
}

function trimWhitespaceRange(doc: string, from: number, to: number): SelectionRange {
	let s = from;
	let e = to;
	while (s < e && /\s/.test(doc[s])) s++;
	while (e > s && /\s/.test(doc[e - 1])) e--;
	return { from: s, to: e };
}

function insideAnyRange(from: number, to: number, ranges: readonly TextRange[]): boolean {
	return ranges.some(r => r.from <= from && to <= r.to);
}

interface PlannedRegion {
	from: number;
	to: number;
}

function collectAddRegions(
	doc: string,
	selections: readonly SelectionRange[],
	clozes: readonly ClozeRange[],
	tokens: readonly MarkerToken[],
	ignored: readonly TextRange[],
	mathRanges: readonly MathRange[],
	allowCollapsedInsideCloze: boolean,
): PlannedRegion[] {
	const rawRegions: PlannedRegion[] = [];

	for (const raw of selections) {
		const { from, to } = normalizeRange(raw);

		if (from === to) {
			if (!allowCollapsedInsideCloze) continue;
			const enclosing = clozes.find(c => c.from <= from && from <= c.to);
			if (enclosing) rawRegions.push({ from: enclosing.from, to: enclosing.to });
			continue;
		}

		const snapped = normalizeSelectionAgainstClozes(from, to, clozes);
		const trimmed = trimWhitespaceRange(doc, snapped.from, snapped.to);
		if (trimmed.from >= trimmed.to) continue;
		if (insideAnyRange(trimmed.from, trimmed.to, ignored)) continue;

		// Align selections touching or inside $...$ / $$...$$ so TeX commands, braces,
		// \left...\right pairs, and $ delimiters are never cut in half.
		const aligned = alignSelectionForMath(doc, trimmed.from, trimmed.to, mathRanges);

		const overlapping = clozes.filter(c => c.from < aligned.to && c.to > aligned.from);
		let unionFrom = overlapping.length ? Math.min(aligned.from, overlapping[0].from) : aligned.from;
		let unionTo = overlapping.length ? Math.max(aligned.to, overlapping[overlapping.length - 1].to) : aligned.to;

		// Expand if a boundary cuts partway through an orphaned marker token.
		for (const token of tokens) {
			if (token.from < unionFrom && unionFrom < token.to) unionFrom = token.from;
			if (token.from < unionTo && unionTo < token.to) unionTo = token.to;
		}

		rawRegions.push({ from: unionFrom, to: unionTo });
	}

	if (!rawRegions.length) return [];
	rawRegions.sort((a, b) => a.from - b.from || a.to - b.to);

	const merged: PlannedRegion[] = [rawRegions[0]];
	for (let i = 1; i < rawRegions.length; i++) {
		const prev = merged[merged.length - 1];
		const curr = rawRegions[i];
		if (curr.from <= prev.to) {
			prev.to = Math.max(prev.to, curr.to);
		} else {
			merged.push(curr);
		}
	}
	return merged;
}

function findSingleEquivalentCloze(
	doc: string,
	region: PlannedRegion,
	overlappingClozes: readonly ClozeRange[],
	innerTokens: readonly MarkerToken[],
): ClozeRange | null {
	if (overlappingClozes.length !== 1 || innerTokens.length !== 2) return null;
	const c = overlappingClozes[0];
	if (c.from === region.from && c.to === region.to) return c;

	// Also treat selecting a single line including its Markdown prefix (e.g. "- ⟦cloze:tip⟧item⟦/cloze⟧")
	// and/or trailing block ID as targeting that exact existing cloze.
	const lineStart = doc.lastIndexOf('\n', region.from - 1) + 1;
	const prefixOk =
		region.from === c.from ||
		(region.from === lineStart &&
			region.from < c.from &&
			doc.slice(region.from, c.from) === extractLineBlockPrefix(doc.slice(region.from, region.to)));
	const suffix = doc.slice(c.to, region.to);
	const suffixOk = region.to === c.to || /^[ \t]*(?:\^[a-zA-Z0-9-]+)?[ \t]*$/.test(suffix);
	return prefixOk && suffixOk ? c : null;
}

/**
 * Inspect selection(s) before opening the Hint modal to get clean preview text and any existing hint.
 */
export function inspectAddClozeTarget(
	doc: string,
	selections: readonly SelectionRange[],
): AddClozeTargetInfo {
	const clozes = parseClozes(doc, { skipCode: true });
	const tokens = parseMarkerTokens(doc, { skipCode: true });
	const ignored = findIgnoredRanges(doc);
	const mathRanges = findMathRanges(doc);
	const regions = collectAddRegions(doc, selections, clozes, tokens, ignored, mathRanges, true);
	if (!regions.length) {
		return { hasTarget: false, previewText: '', existingHint: '' };
	}

	let existingHint = '';
	const previewParts = regions.map(region => {
		const overlapping = clozes.filter(c => c.from < region.to && c.to > region.from);
		const innerTokens = tokens.filter(t => t.from >= region.from && t.to <= region.to);
		const exact = findSingleEquivalentCloze(doc, region, overlapping, innerTokens);
		if (exact) {
			if (regions.length === 1 && exact.hint !== undefined) {
				existingHint = decodeClozeHint(exact.hint);
			}
			return doc.slice(exact.contentFrom, exact.contentTo);
		}
		return stripClozeMarkers(doc.slice(region.from, region.to));
	});

	return {
		hasTarget: previewParts.some(p => p.trim().length > 0),
		previewText: previewParts.join('\n'),
		existingHint,
	};
}

/**
 * Plan document edits for adding clozes (or updating hint) across one or more selections.
 * Guarantees no duplicate, nested, or orphaned cloze markers can ever be created.
 */
export function planAddCloze(
	doc: string,
	selections: readonly SelectionRange[],
	options?: AddClozeOptions,
): ClozeEditPlan {
	const clozes = parseClozes(doc, { skipCode: true });
	const tokens = parseMarkerTokens(doc, { skipCode: true });
	const ignored = findIgnoredRanges(doc);
	const mathRanges = findMathRanges(doc);
	const displayMath = mathRanges.filter(m => m.display);
	const updateHint = Boolean(options?.updateHint);
	const hint = options?.hint;

	const regions = collectAddRegions(doc, selections, clozes, tokens, ignored, mathRanges, updateHint);
	if (!regions.length) {
		return { action: 'none', edits: [], cursorPositions: [], resultingSelections: [], changed: false };
	}

	const edits: TextEdit[] = [];
	const endTargetsOld: number[] = [];

	for (const region of regions) {
		const overlappingClozes = clozes.filter(c => c.from < region.to && c.to > region.from);
		const innerTokens = tokens.filter(t => t.from >= region.from && t.to <= region.to);

		// Check if the resolved region is equivalent to a single clean existing cloze (no extra stray markers).
		const existing = findSingleEquivalentCloze(doc, region, overlappingClozes, innerTokens);
		if (existing) {
			endTargetsOld.push(existing.to);
			if (updateHint) {
				const newOpen = formatOpenToken(hint);
				const oldOpen = doc.slice(existing.from, existing.contentFrom);
				if (newOpen !== oldOpen) {
					edits.push({ from: existing.from, to: existing.contentFrom, insert: newOpen });
				}
			}
			continue;
		}

		const rawSlice = doc.slice(region.from, region.to);
		const cleaned = stripClozeMarkers(rawSlice);
		if (!cleaned.trim()) {
			// Selection only contained stray markers with no text: clean up the stray markers.
			if (rawSlice.length > 0) {
				edits.push({ from: region.from, to: region.to, insert: cleaned });
			}
			endTargetsOld.push(region.to);
			continue;
		}

		const lineStart = doc.lastIndexOf('\n', region.from - 1) + 1;
		const firstColumn = region.from - lineStart;
		const insideDisplayMath = displayMath.some(m => m.innerFrom <= region.from && region.to <= m.innerTo);
		const wrapped = wrapClozeLines(cleaned, firstColumn, hint, { insideDisplayMath });

		if (wrapped !== rawSlice) {
			edits.push({ from: region.from, to: region.to, insert: wrapped });
		}
		endTargetsOld.push(region.to);
	}

	const cursorPositions = endTargetsOld.map(pos => mapPosThroughEdits(pos, edits));
	const resultingSelections = cursorPositions.map(pos => ({ from: pos, to: pos }));
	return {
		action: edits.length > 0 ? 'add' : 'none',
		edits,
		cursorPositions,
		resultingSelections,
		changed: edits.length > 0,
	};
}

/**
 * Check whether any selection or collapsed cursor targets at least one removable cloze or stray marker.
 */
export function hasRemovableCloze(doc: string, selections: readonly SelectionRange[]): boolean {
	return planRemoveCloze(doc, selections).changed;
}

/**
 * Plan document edits for removing clozes overlapping any selection or enclosing a collapsed cursor.
 * Only deletes marker tokens — never alters or duplicates user content.
 * Preserves mapped selection ranges so pressing Toggle Cloze again immediately re-wraps the whole selection.
 */
export function planRemoveCloze(
	doc: string,
	selections: readonly SelectionRange[],
): ClozeEditPlan {
	const clozes = parseClozes(doc, { skipCode: true });
	const tokens = parseMarkerTokens(doc, { skipCode: true });
	if (!tokens.length) {
		return { action: 'none', edits: [], cursorPositions: [], resultingSelections: [], changed: false };
	}

	const pairedTokenStarts = new Set<number>();
	for (const c of clozes) {
		pairedTokenStarts.add(c.from);
		pairedTokenStarts.add(c.contentTo);
	}
	const orphanTokens = tokens.filter(t => !pairedTokenStarts.has(t.from));

	const deleteMap = new Map<number, TextRange>();
	const addTokenDeletion = (from: number, to: number) => {
		deleteMap.set(from, { from, to });
	};

	const normalizedSelections: SelectionRange[] = [];

	for (const raw of selections) {
		const { from, to } = normalizeRange(raw);
		normalizedSelections.push({ from, to });

		if (from === to) {
			const enclosing = clozes.find(c => c.from <= from && from <= c.to);
			if (enclosing) {
				addTokenDeletion(enclosing.from, enclosing.contentFrom);
				addTokenDeletion(enclosing.contentTo, enclosing.to);
				continue;
			}
			const orphan = orphanTokens.find(t => t.from <= from && from <= t.to);
			if (orphan) {
				addTokenDeletion(orphan.from, orphan.to);
			}
			continue;
		}

		const snapped = normalizeSelectionAgainstClozes(from, to, clozes);
		if (snapped.from === snapped.to) {
			// Pure marker-only selection (e.g., Source Mode selecting "⟦cloze⟧"): check original range.
			for (const c of clozes) {
				if (c.from < to && c.to > from) {
					addTokenDeletion(c.from, c.contentFrom);
					addTokenDeletion(c.contentTo, c.to);
				}
			}
			for (const t of orphanTokens) {
				if (t.from < to && t.to > from) {
					addTokenDeletion(t.from, t.to);
				}
			}
			continue;
		}

		for (const c of clozes) {
			if (c.from < snapped.to && c.to > snapped.from) {
				addTokenDeletion(c.from, c.contentFrom);
				addTokenDeletion(c.contentTo, c.to);
			}
		}
		for (const t of orphanTokens) {
			if (t.from < snapped.to && t.to > snapped.from) {
				addTokenDeletion(t.from, t.to);
			}
		}
	}

	const edits: TextEdit[] = Array.from(deleteMap.values())
		.sort((a, b) => a.from - b.from)
		.map(range => ({ from: range.from, to: range.to, insert: '' }));

	const resultingSelections = normalizedSelections.map(sel => ({
		from: mapPosThroughEdits(sel.from, edits),
		to: mapPosThroughEdits(sel.to, edits),
	}));
	const cursorPositions = resultingSelections.map(sel => sel.to);
	return {
		action: edits.length > 0 ? 'remove' : 'none',
		edits,
		cursorPositions,
		resultingSelections,
		changed: edits.length > 0,
	};
}

/**
 * Unified single-hotkey toggle operation:
 * - If any selection or cursor contains, overlaps, or sits inside any cloze (or stray marker),
 *   remove all targeted clozes and preserve the mapped selection so a second press re-wraps cleanly.
 * - Otherwise, wrap the selected plain text into clean cloze(s).
 */
export function planToggleCloze(
	doc: string,
	selections: readonly SelectionRange[],
): ClozeEditPlan {
	const removePlan = planRemoveCloze(doc, selections);
	if (removePlan.changed) {
		return removePlan;
	}
	return planAddCloze(doc, selections);
}

export function applyTextEdits(doc: string, edits: readonly TextEdit[]): string {
	if (!edits.length) return doc;
	const sorted = edits.slice().sort((a, b) => a.from - b.from || a.to - b.to);
	let result = '';
	let cursor = 0;
	for (const edit of sorted) {
		result += doc.slice(cursor, edit.from) + edit.insert;
		cursor = edit.to;
	}
	result += doc.slice(cursor);
	return result;
}

function mapPosThroughEdits(pos: number, edits: readonly TextEdit[]): number {
	let offset = 0;
	for (const edit of edits) {
		if (pos < edit.from) break;
		if (pos <= edit.to) {
			return edit.from + offset + edit.insert.length;
		}
		offset += edit.insert.length - (edit.to - edit.from);
	}
	return pos + offset;
}

export function mapPositionThroughChanges(
	pos: number,
	assoc: -1 | 1,
	changes: readonly DocChange[],
): number {
	let offset = 0;
	for (const ch of changes) {
		if (pos < ch.fromA) return pos + offset;
		if (pos === ch.fromA) {
			if (ch.fromA === ch.toA) {
				return assoc < 0 ? ch.fromB : ch.toB;
			}
			if (assoc < 0) return ch.fromB;
			return ch.toB;
		}
		if (pos < ch.toA) {
			return assoc < 0 ? ch.fromB : ch.toB;
		}
		if (pos === ch.toA) {
			// Right edge of a non-empty deletion/replacement: assoc > 0 sticks to text after it (toB).
			return assoc < 0 ? ch.fromB : ch.toB;
		}
		offset += (ch.toB - ch.fromB) - (ch.toA - ch.fromA);
	}
	return pos + offset;
}

type MarkerStatus = 'intact' | 'deleted' | 'damaged';

function classifyMarker(from: number, to: number, changes: readonly DocChange[]): MarkerStatus {
	let touched = false;
	for (const ch of changes) {
		if (ch.fromA <= from && ch.toA >= to) {
			return 'deleted';
		}
		const overlapsBody = ch.fromA < to && ch.toA > from;
		const insertsInside = ch.fromA === ch.toA && ch.fromA > from && ch.fromA < to;
		if (overlapsBody || insertsInside) {
			touched = true;
		}
	}
	return touched ? 'damaged' : 'intact';
}

function anyChangeTouchedRange(from: number, to: number, changes: readonly DocChange[]): boolean {
	for (const ch of changes) {
		if (ch.fromA <= to && ch.toA >= from) return true;
	}
	return false;
}

/**
 * Given a Live Preview user edit (oldDoc + changes -> newDoc), compute secondary repair edits
 * in newDoc coordinates so that:
 * - Pasting/inserting cloze markers inside an existing surviving cloze strips nested markers.
 * - Deleting both markers of a cloze (e.g. selecting a whole paragraph and pressing Backspace/Cut)
 *   is allowed without blocking or leaving ghosts.
 * - Deleting/damaging only ONE marker of a cloze restores balance around any remaining content,
 *   or cleans up the other marker if no content remains.
 * - Emptying a cloze's content removes its now-empty ⟦cloze⟧⟦/cloze⟧ shell.
 */
export function computeLivePreviewRepairs(
	oldDoc: string,
	newDoc: string,
	changes: readonly DocChange[],
): TextEdit[] {
	if (!changes.length) return [];
	const oldClozes = parseClozes(oldDoc, { skipCode: true });
	if (!oldClozes.length) return [];

	const rawEdits: TextEdit[] = [];

	// Track which old clozes still enclose text in newDoc (for anti-nested insertion checks).
	const survivingClozeRanges: { oldCloze: ClozeRange; openStatus: MarkerStatus; closeStatus: MarkerStatus }[] = [];

	for (const c of oldClozes) {
		const openStatus = classifyMarker(c.from, c.contentFrom, changes);
		const closeStatus = classifyMarker(c.contentTo, c.to, changes);
		survivingClozeRanges.push({ oldCloze: c, openStatus, closeStatus });

		if (openStatus === 'deleted' && closeStatus === 'deleted') {
			// Whole cloze was intentionally deleted/replaced: allow cleanly.
			continue;
		}

		const openRaw = oldDoc.slice(c.from, c.contentFrom);

		if (openStatus === 'intact' && closeStatus === 'intact') {
			if (!anyChangeTouchedRange(c.from, c.to, changes)) continue;
			const newOpenFrom = mapPositionThroughChanges(c.from, 1, changes);
			const newContentFrom = mapPositionThroughChanges(c.contentFrom, -1, changes);
			const newContentTo = mapPositionThroughChanges(c.contentTo, 1, changes);
			const newCloseTo = mapPositionThroughChanges(c.to, -1, changes);
			if (newContentTo <= newContentFrom) {
				// Content was completely deleted: clean up empty ⟦cloze⟧⟦/cloze⟧ shell.
				rawEdits.push({ from: newOpenFrom, to: newCloseTo, insert: '' });
			}
			continue;
		}

		if (openStatus === 'intact' && (closeStatus === 'deleted' || closeStatus === 'damaged')) {
			const newOpenFrom = mapPositionThroughChanges(c.from, 1, changes);
			const newContentFrom = mapPositionThroughChanges(c.contentFrom, -1, changes);
			const remainEnd = mapPositionThroughChanges(c.contentTo, -1, changes);
			const damagedFrom = mapPositionThroughChanges(c.contentTo, 1, changes);
			const damagedTo = mapPositionThroughChanges(c.to, -1, changes);

			const remaining = newDoc.slice(newContentFrom, Math.max(newContentFrom, remainEnd));
			if (closeStatus === 'damaged' && damagedTo > damagedFrom) {
				rawEdits.push({ from: damagedFrom, to: damagedTo, insert: '' });
			}
			if (remaining.trim().length > 0) {
				rawEdits.push({ from: remainEnd, to: remainEnd, insert: closeToken });
			} else {
				// Nothing meaningful remains: remove the orphaned opening marker too.
				rawEdits.push({ from: newOpenFrom, to: newContentFrom, insert: '' });
			}
			continue;
		}

		if ((openStatus === 'deleted' || openStatus === 'damaged') && closeStatus === 'intact') {
			const damagedFrom = mapPositionThroughChanges(c.from, 1, changes);
			const damagedTo = mapPositionThroughChanges(c.contentFrom, -1, changes);
			const remainStart = mapPositionThroughChanges(c.contentFrom, 1, changes);
			const newCloseFrom = mapPositionThroughChanges(c.contentTo, 1, changes);
			const newCloseTo = mapPositionThroughChanges(c.to, -1, changes);

			const remaining = newDoc.slice(Math.min(remainStart, newCloseFrom), newCloseFrom);
			if (openStatus === 'damaged' && damagedTo > damagedFrom) {
				rawEdits.push({ from: damagedFrom, to: damagedTo, insert: '' });
			}
			if (remaining.trim().length > 0) {
				rawEdits.push({ from: remainStart, to: remainStart, insert: openRaw });
			} else {
				// Nothing meaningful remains: remove the orphaned closing marker too.
				rawEdits.push({ from: newCloseFrom, to: newCloseTo, insert: '' });
			}
			continue;
		}

		// Both markers were damaged (or one damaged + one deleted): strip damaged remnants
		// and re-wrap only if non-empty content survived between them.
		const openDamagedFrom = mapPositionThroughChanges(c.from, 1, changes);
		const openDamagedTo = mapPositionThroughChanges(c.contentFrom, -1, changes);
		const remainStart = mapPositionThroughChanges(c.contentFrom, 1, changes);
		const remainEnd = mapPositionThroughChanges(c.contentTo, -1, changes);
		const closeDamagedFrom = mapPositionThroughChanges(c.contentTo, 1, changes);
		const closeDamagedTo = mapPositionThroughChanges(c.to, -1, changes);

		if (openStatus === 'damaged' && openDamagedTo > openDamagedFrom) {
			rawEdits.push({ from: openDamagedFrom, to: openDamagedTo, insert: '' });
		}
		if (closeStatus === 'damaged' && closeDamagedTo > closeDamagedFrom) {
			rawEdits.push({ from: closeDamagedFrom, to: closeDamagedTo, insert: '' });
		}
		if (remainEnd > remainStart && newDoc.slice(remainStart, remainEnd).trim().length > 0) {
			rawEdits.push({ from: remainStart, to: remainStart, insert: openRaw });
			rawEdits.push({ from: remainEnd, to: remainEnd, insert: closeToken });
		}
	}

	// Anti-nested paste/insert check: if text containing markers was inserted strictly inside
	// a surviving cloze, strip the inserted markers so nesting can never occur.
	const markerCheck = new RegExp(markerPattern.source);
	for (const ch of changes) {
		if (!ch.inserted || !markerCheck.test(ch.inserted)) continue;
		const enclosing = survivingClozeRanges.find(({ oldCloze: c, openStatus, closeStatus }) =>
			openStatus === 'intact' &&
			closeStatus === 'intact' &&
			c.contentFrom <= ch.fromA &&
			ch.toA <= c.contentTo,
		);
		if (!enclosing) continue;

		const stripped = stripClozeMarkers(ch.inserted);
		if (stripped !== ch.inserted) {
			const c = enclosing.oldCloze;
			const newOpenFrom = mapPositionThroughChanges(c.from, 1, changes);
			const newContentFrom = mapPositionThroughChanges(c.contentFrom, -1, changes);
			const newContentTo = mapPositionThroughChanges(c.contentTo, 1, changes);
			const newCloseTo = mapPositionThroughChanges(c.to, -1, changes);
			const remainingLen = (newContentTo - newContentFrom) - (ch.toB - ch.fromB) + stripped.length;
			const overlapsExisting = rawEdits.some(e => e.from < ch.toB && e.to > ch.fromB);
			if (!overlapsExisting) {
				if (remainingLen <= 0) {
					rawEdits.push({ from: newOpenFrom, to: newCloseTo, insert: '' });
				} else {
					rawEdits.push({ from: ch.fromB, to: ch.toB, insert: stripped });
				}
			}
		}
	}

	return coalesceRepairs(rawEdits);
}

/**
 * Sort and merge adjacent/same-position repairs into valid non-overlapping edits for ChangeSet.of.
 */
function coalesceRepairs(edits: readonly TextEdit[]): TextEdit[] {
	if (edits.length <= 1) return edits.slice();
	// Preserve relative order for identical (from, to) insertions (e.g., closeToken before openToken).
	const indexed = edits.map((edit, index) => ({ edit, index }));
	indexed.sort((a, b) => a.edit.from - b.edit.from || a.edit.to - b.edit.to || a.index - b.index);

	const merged: TextEdit[] = [];
	for (const { edit } of indexed) {
		const prev = merged[merged.length - 1];
		if (!prev) {
			merged.push({ ...edit });
			continue;
		}
		if (edit.from < prev.to || (edit.from === prev.to && (edit.from === edit.to || prev.from === prev.to))) {
			prev.to = Math.max(prev.to, edit.to);
			prev.insert += edit.insert;
		} else {
			merged.push({ ...edit });
		}
	}
	return merged;
}

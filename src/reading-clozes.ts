import { ClozeRange, parseClozes } from './cloze-markers';
import { PreparedMath, prepareMathClozes, setClozeHint } from './math-clozes';

const skipWalkSelector = 'code, pre, script, style, .cloze, .math.is-loaded';
const blockTagNames = new Set([
	'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
	'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
	'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE',
	'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
]);
const chromeClasses = ['list-bullet', 'list-collapse-indicator', 'collapse-indicator', 'callout-icon', 'callout-fold'];

let nextGroup = 0;

interface TextPart {
	node: Text;
	from: number;
	to: number;
	math: HTMLElement | null;
}

function isElement(node: Node): node is HTMLElement {
	return node.nodeType === 1;
}

function isText(node: Node): node is Text {
	return node.nodeType === 3;
}

function isChromeElement(el: HTMLElement): boolean {
	return chromeClasses.some(cls => el.classList.contains(cls));
}

function isBlockElement(el: HTMLElement): boolean {
	return blockTagNames.has(el.tagName.toUpperCase());
}

function collectTextParts(root: HTMLElement): { source: string; parts: TextPart[] } {
	let source = '';
	const parts: TextPart[] = [];

	const walk = (node: Node, math: HTMLElement | null) => {
		if (isText(node)) {
			if (!node.data.length) return;
			const from = source.length;
			source += node.data;
			parts.push({ node, from, to: source.length, math });
			return;
		}
		if (!isElement(node)) return;
		if (node !== root && node.matches(skipWalkSelector)) return;
		const nextMath = math ?? (node.classList.contains('math') ? node : null);
		for (const child of Array.from(node.childNodes)) {
			walk(child, nextMath);
		}
	};

	walk(root, null);
	return { source, parts };
}

function deleteRangeAcrossParts(parts: readonly TextPart[], delFrom: number, delTo: number) {
	for (let i = parts.length - 1; i >= 0; i--) {
		const part = parts[i];
		if (part.math) continue;
		const overlapFrom = Math.max(part.from, delFrom);
		const overlapTo = Math.min(part.to, delTo);
		if (overlapTo <= overlapFrom) continue;
		const localStart = overlapFrom - part.from;
		const localLen = overlapTo - overlapFrom;
		if (localStart < part.node.data.length) {
			part.node.deleteData(localStart, Math.min(localLen, part.node.data.length - localStart));
		}
	}
}

function hasVisibleContent(nodes: readonly Node[]): boolean {
	for (const node of nodes) {
		if (isText(node)) {
			if (node.data.trim().length > 0) return true;
		} else if (isElement(node)) {
			if ((node.textContent?.trim().length ?? 0) > 0) return true;
			if (node.matches('img, svg, .math, mjx-container, input, canvas, video, code')) return true;
			if (node.querySelector('img, svg, .math, mjx-container, input, canvas, video, code')) return true;
		}
	}
	return false;
}

function containsNode(ancestor: Node, target: Node): boolean {
	let cur: Node | null = target;
	while (cur) {
		if (cur === ancestor) return true;
		cur = cur.parentNode;
	}
	return false;
}

function nextInDocumentOrder(node: Node, root: Node): Node | null {
	if (node.firstChild) return node.firstChild;
	let cur: Node | null = node;
	while (cur && cur !== root) {
		if (cur.nextSibling) return cur.nextSibling;
		cur = cur.parentNode;
	}
	return null;
}

function nextAfterSubtree(node: Node, root: Node): Node | null {
	let cur: Node | null = node;
	while (cur && cur !== root) {
		if (cur.nextSibling) return cur.nextSibling;
		cur = cur.parentNode;
	}
	return null;
}

/**
 * Collect maximal contiguous sibling runs of inline/atomic content strictly between
 * startAnchor and endAnchor without ever splitting or corrupting crossed HTML tags or blocks.
 */
function collectContentRuns(
	root: HTMLElement,
	startAnchor: Node,
	endAnchor: Node,
	pendingMath: ReadonlyMap<HTMLElement, PreparedMath>,
): Node[][] {
	const runs: Node[][] = [];
	let currentRun: Node[] = [];
	let currentParent: Node | null = null;

	const flush = () => {
		if (currentRun.length > 0 && hasVisibleContent(currentRun)) {
			runs.push(currentRun);
		}
		currentRun = [];
		currentParent = null;
	};

	const pushNode = (node: Node) => {
		if (node.parentNode !== currentParent) {
			flush();
			currentParent = node.parentNode;
		}
		currentRun.push(node);
	};

	let cur = nextAfterSubtree(startAnchor, root);
	while (cur && cur !== endAnchor) {
		if (containsNode(cur, endAnchor)) {
			// Ancestor of endAnchor: must descend into it, flushing any run from outside.
			flush();
			cur = cur.firstChild;
			continue;
		}

		if (isElement(cur)) {
			if (
				cur.matches('script, style, .cloze, .math.is-loaded') ||
				isChromeElement(cur) ||
				pendingMath.has(cur)
			) {
				flush();
				cur = nextAfterSubtree(cur, root);
				continue;
			}
			// If this element is a block container or contains a pending math element or nested block,
			// descend into its children so we wrap inline segments inside each block legally.
			const el = cur;
			const containsPending = Array.from(pendingMath.keys()).some(m => containsNode(el, m));
			const containsBlock = el.querySelector('p, div, li, ul, ol, blockquote, table, h1, h2, h3, h4, h5, h6') !== null;
			if (isBlockElement(cur) || containsPending || containsBlock) {
				flush();
				cur = nextInDocumentOrder(cur, root);
				continue;
			}
			// Safe inline/atomic element completely inside the cloze (e.g. <strong>, <em>, <a>, <code>, <img>, <br>, plain .math).
			pushNode(cur);
			cur = nextAfterSubtree(cur, root);
			continue;
		}

		if (isText(cur)) {
			if (cur.data.length > 0) {
				pushNode(cur);
			}
			cur = nextAfterSubtree(cur, root);
			continue;
		}

		cur = nextAfterSubtree(cur, root);
	}

	flush();
	return runs;
}

function wrapSiblingRun(doc: Document, nodes: readonly Node[], group?: string, hint?: string): HTMLElement | null {
	if (!nodes.length) return null;
	const parent = nodes[0].parentNode;
	if (!parent) return null;

	const wrapper = doc.createElement('span');
	wrapper.className = 'cloze-custom';
	if (group !== undefined) wrapper.dataset.clozeGroup = group;
	if (hint !== undefined) setClozeHint(wrapper, hint);

	parent.insertBefore(wrapper, nodes[0]);
	for (const node of nodes) {
		wrapper.appendChild(node);
	}
	return wrapper;
}

export function prepareReadingClozes(element: HTMLElement): Map<HTMLElement, PreparedMath> {
	const doc = element.ownerDocument;
	const { source, parts } = collectTextParts(element);
	const pending = new Map<HTMLElement, PreparedMath>();
	if (!source.includes('⟦')) return pending;

	const clozes = parseClozes(source, { skipCode: false });
	if (!clozes.length) return pending;

	const groups = new Map<ClozeRange, string>();
	const getGroup = (cloze: ClozeRange) => {
		let group = groups.get(cloze);
		if (!group) {
			group = String(nextGroup++);
			groups.set(cloze, group);
		}
		return group;
	};

	// 1. Prepare any math elements that contain cloze markers.
	const mathEntries = new Map<HTMLElement, { from: number; source: string }>();
	for (const part of parts) {
		if (!part.math) continue;
		const existing = mathEntries.get(part.math);
		if (existing) {
			existing.source += part.node.data;
		} else {
			mathEntries.set(part.math, { from: part.from, source: part.node.data });
		}
	}
	for (const [mathEl, info] of mathEntries.entries()) {
		const prepared = prepareMathClozes(info.source, info.from, clozes, getGroup);
		if (prepared) pending.set(mathEl, prepared);
	}

	// 2. Wrap non-math cloze segments in reverse document order so earlier TextPart offsets stay intact.
	for (let i = clozes.length - 1; i >= 0; i--) {
		const cloze = clozes[i];
		const openParts = parts.filter(part => part.from < cloze.contentFrom && part.to > cloze.from);
		const closeParts = parts.filter(part => part.from < cloze.to && part.to > cloze.contentTo);
		if (!openParts.length || !closeParts.length) continue;

		const openFirst = openParts[0];
		const openLast = openParts[openParts.length - 1];
		const closeFirst = closeParts[0];
		const closeLast = closeParts[closeParts.length - 1];

		if (openFirst.math && openFirst.math === closeLast.math) continue;

		// Place endAnchor FIRST (right-to-left) so deleting closing markers does not shift opening offsets.
		const endAnchor = doc.createComment('cloze-end');
		if (closeLast.math) {
			closeLast.math.parentNode?.insertBefore(endAnchor, closeLast.math);
		} else {
			const endLocalOffset = cloze.contentTo - closeFirst.from;
			deleteRangeAcrossParts(closeParts, cloze.contentTo, cloze.to);
			const node = closeFirst.node;
			if (!node.parentNode) continue;
			if (endLocalOffset <= 0) {
				node.parentNode.insertBefore(endAnchor, node);
			} else if (endLocalOffset >= node.data.length) {
				node.parentNode.insertBefore(endAnchor, node.nextSibling);
			} else {
				const trailing = node.splitText(endLocalOffset);
				node.parentNode.insertBefore(endAnchor, trailing);
			}
		}

		// Place startAnchor and delete opening markers.
		const startAnchor = doc.createComment('cloze-start');
		if (openFirst.math) {
			openFirst.math.parentNode?.insertBefore(startAnchor, openFirst.math.nextSibling);
		} else {
			const startLocalOffset = cloze.from - openFirst.from;
			deleteRangeAcrossParts(openParts, cloze.from, cloze.contentFrom);

			if (openFirst === openLast) {
				const node = openFirst.node;
				if (!node.parentNode) {
					endAnchor.parentNode?.removeChild(endAnchor);
					continue;
				}
				if (startLocalOffset <= 0) {
					node.parentNode.insertBefore(startAnchor, node);
				} else if (startLocalOffset >= node.data.length) {
					node.parentNode.insertBefore(startAnchor, node.nextSibling);
				} else {
					const contentStart = node.splitText(startLocalOffset);
					node.parentNode.insertBefore(startAnchor, contentStart);
				}
			} else {
				// Opening marker spanned multiple text nodes; content starts at offset 0 of openLast (after deletion)
				// or right after openLast if openLast became empty.
				const lastNode = openLast.node;
				if (!lastNode.parentNode) {
					endAnchor.parentNode?.removeChild(endAnchor);
					continue;
				}
				if (lastNode.data.length > 0) {
					lastNode.parentNode.insertBefore(startAnchor, lastNode);
				} else {
					lastNode.parentNode.insertBefore(startAnchor, lastNode.nextSibling);
				}
			}
		}

		// Fast path: startAnchor and endAnchor are siblings in the same parent and contain no block/pending-math splits.
		if (startAnchor.parentNode && startAnchor.parentNode === endAnchor.parentNode) {
			const siblings: Node[] = [];
			let cur = startAnchor.nextSibling;
			let needsSplitWalk = false;
			while (cur && cur !== endAnchor) {
				if (isElement(cur)) {
					const el = cur;
					if (
						isBlockElement(el) ||
						isChromeElement(el) ||
						el.matches('script, style, .cloze, .math.is-loaded') ||
						pending.has(el) ||
						Array.from(pending.keys()).some(m => containsNode(el, m))
					) {
						needsSplitWalk = true;
						break;
					}
				}
				siblings.push(cur);
				cur = cur.nextSibling;
			}

			if (!needsSplitWalk) {
				if (hasVisibleContent(siblings)) {
					const group = openFirst.math || closeLast.math ? getGroup(cloze) : undefined;
					wrapSiblingRun(doc, siblings, group, openFirst.math ? undefined : cloze.hint);
				}
				startAnchor.parentNode.removeChild(startAnchor);
				endAnchor.parentNode?.removeChild(endAnchor);
				continue;
			}
		}

		// General cross-element / cross-block path: wrap each safe inline run and link via data-cloze-group.
		const runs = collectContentRuns(element, startAnchor, endAnchor, pending);
		if (runs.length > 0) {
			const needsGroup = runs.length > 1 || Boolean(openFirst.math || closeLast.math);
			const group = needsGroup ? getGroup(cloze) : undefined;
			runs.forEach((run, runIndex) => {
				const hint = !openFirst.math && runIndex === 0 ? cloze.hint : undefined;
				wrapSiblingRun(doc, run, group, hint);
			});
		}

		startAnchor.parentNode?.removeChild(startAnchor);
		endAnchor.parentNode?.removeChild(endAnchor);
	}

	return pending;
}

const autoBracketSkipSelector = 'pre, script, style, .cloze, .cloze-custom, .cloze-auto-span, .math, mjx-container, .cloze-underline-layer';
const autoBracketHostSelector = 'p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, figcaption, code';

/**
 * Safely convert bracketed/curly-bracketed text into <span class="cloze-auto-span">
 * using DOM Text node splitting instead of innerHTML regex replacement.
 */
export function transformAutoBracketClozes(element: HTMLElement, pattern: RegExp): void {
	const doc = element.ownerDocument;
	const textNodes: Text[] = [];

	const walk = (node: Node, insideHost: boolean) => {
		if (isText(node)) {
			if (insideHost && node.data.length > 0) textNodes.push(node);
			return;
		}
		if (!isElement(node)) return;
		if (node !== element && node.matches(autoBracketSkipSelector)) return;
		const nextInside = insideHost || node.matches(autoBracketHostSelector);
		for (const child of Array.from(node.childNodes)) {
			walk(child, nextInside);
		}
	};

	walk(element, element.matches(autoBracketHostSelector));

	for (const textNode of textNodes) {
		const data = textNode.data;
		const regex = new RegExp(pattern.source, 'g');
		let match: RegExpExecArray | null;
		let lastIndex = 0;
		const nodes: Node[] = [];

		while ((match = regex.exec(data)) !== null) {
			const inner = match[1];
			if (!inner || !inner.trim()) continue;
			if (match.index > lastIndex) {
				nodes.push(doc.createTextNode(data.slice(lastIndex, match.index)));
			}
			const span = doc.createElement('span');
			span.className = 'cloze-auto-span';
			span.textContent = inner;
			nodes.push(span);
			lastIndex = match.index + match[0].length;
		}

		if (!nodes.length || !textNode.parentNode) continue;
		if (lastIndex < data.length) {
			nodes.push(doc.createTextNode(data.slice(lastIndex)));
		}
		const parent = textNode.parentNode;
		for (const created of nodes) {
			parent.insertBefore(created, textNode);
		}
		parent.removeChild(textNode);
	}
}


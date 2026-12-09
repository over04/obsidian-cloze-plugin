import { MarkdownRenderChild } from 'obsidian';

const mathSelector = 'mjx-math, mjx-container > svg';
const mathInkSelector = 'mjx-c, mjx-stretchy-v, mjx-utext, mjx-line, mjx-menclose';
const anchorBlockSelector = 'p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, figcaption, div';
const replacedElementSelector = 'img, svg, input, canvas, video, iframe';
const ignoredMutationSelector = '.cloze-underline-layer, .tcr-handle, .tcr-row-handle, .tcr-axis-rail, .tcr-selection-rect';

const textCanvases = new WeakMap<Document, CanvasRenderingContext2D | null>();
const hitAreaToCloze = new WeakMap<HTMLElement, HTMLElement>();
const clozeToHitAreas = new WeakMap<HTMLElement, HTMLElement[]>();

export interface UnderlineRow {
	left: number;
	right: number;
	top: number;
	baseline: number;
	underline: number;
	isMathOnly?: boolean;
}

export function getClozeForElement(target: EventTarget | null): HTMLElement | null {
	if (!target || typeof target !== 'object') return null;
	const node = target as Node;
	const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
	if (!el) return null;

	const hitArea = el.closest<HTMLElement>('.cloze-hit-area');
	if (hitArea) {
		const mapped = hitAreaToCloze.get(hitArea);
		if (mapped && mapped.isConnected) return mapped;
	}
	return el.closest<HTMLElement>('.cloze');
}

export function syncClozeHitAreaState(cloze: HTMLElement) {
	const hitAreas = clozeToHitAreas.get(cloze);
	if (!hitAreas) return;
	const hidden = cloze.hasAttribute('data-cloze-hide');
	for (const hitArea of hitAreas) {
		hitArea.classList.toggle('is-cloze-hidden', hidden);
	}
}

function getTextCanvas(owner: Document): CanvasRenderingContext2D | null {
	let canvas = textCanvases.get(owner);
	if (canvas === undefined) {
		try {
			canvas = owner.createElement('canvas').getContext('2d');
		} catch {
			canvas = null;
		}
		textCanvases.set(owner, canvas);
	}
	return canvas;
}

export function computeTextBox(rect: { top: number; bottom: number; height: number }, metrics: TextMetrics | undefined) {
	const descent = metrics?.fontBoundingBoxDescent ?? 0;
	const height = (metrics?.fontBoundingBoxAscent ?? 0) + descent;
	const scale = height > 0 ? rect.height / height : 0;
	const baseline = rect.bottom - descent * scale;
	// Clamp actualBoundingBoxDescent >= 0 so punctuation/glyphs above the baseline
	// (-, ', ", ^, *, superscripts) never draw strikethrough underlines or zero-height hit boxes.
	const rawActualDescent = metrics?.actualBoundingBoxDescent;
	const actualDescent = Math.max(0, rawActualDescent !== undefined ? rawActualDescent : descent);
	const bottom = Math.max(baseline, baseline + actualDescent * scale);
	return { baseline, bottom };
}

function mathInkBottom(math: Element, bounds: DOMRect): number {
	let bottom = -Infinity;
	for (const glyph of Array.from(math.querySelectorAll(mathInkSelector))) {
		const rect = glyph.getBoundingClientRect();
		if (rect.height > 0) bottom = Math.max(bottom, rect.bottom);
	}
	return Number.isFinite(bottom) ? bottom : bounds.bottom;
}

export function measureUnderlineRows(fragments: readonly HTMLElement[]): UnderlineRow[] {
	if (fragments.length === 0) return [];
	const owner = fragments[0].ownerDocument;
	const canvas = getTextCanvas(owner);
	const range = owner.createRange();
	const rows: UnderlineRow[] = [];

	function textMetrics(element: Element, text: string): TextMetrics | undefined {
		if (!canvas || !owner.defaultView) return;
		const style = owner.defaultView.getComputedStyle(element);
		canvas.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
		return canvas.measureText(text);
	}

	function addTextRun(rect: DOMRect, baseline: number, bottom: number) {
		if (rect.width <= 0 || rect.height <= 0) return;

		// Merge into an existing text row with matching baseline, or adopt a math-only row on the same visual line.
		let row = rows.find(r => !r.isMathOnly && Math.abs(r.baseline - baseline) <= 3);
		if (!row) {
			row = rows.find(r => r.isMathOnly && baseline >= r.top - 2 && baseline <= r.underline + 2);
			if (row) {
				row.baseline = baseline;
				row.isMathOnly = false;
			}
		}

		if (row) {
			row.left = Math.min(row.left, rect.left);
			row.right = Math.max(row.right, rect.right);
			row.top = Math.min(row.top, rect.top);
			row.underline = Math.max(row.underline, bottom);
		} else {
			rows.push({
				left: rect.left,
				right: rect.right,
				top: rect.top,
				baseline,
				underline: Math.max(bottom, rect.top + 1),
			});
		}
	}

	function addInlineMathRun(rect: DOMRect, bottom: number, isDisplayBlock: boolean) {
		if (rect.width <= 0 || rect.height <= 0) return;
		const safeBottom = Math.max(bottom, rect.top + 1);
		const midY = (rect.top + safeBottom) / 2;

		if (!isDisplayBlock) {
			// Match an existing visual line whose baseline passes through this inline formula's vertical span.
			let best: UnderlineRow | undefined;
			let bestDist = Infinity;
			for (const candidate of rows) {
				const overlaps = candidate.isMathOnly
					? rect.top <= candidate.underline + 2 && safeBottom >= candidate.top - 2
					: candidate.baseline >= rect.top - 3 && candidate.baseline <= safeBottom + 3;
				if (!overlaps) continue;
				const candMid = (candidate.top + candidate.underline) / 2;
				const dist = Math.abs(candMid - midY);
				if (dist < bestDist) {
					bestDist = dist;
					best = candidate;
				}
			}
			if (best) {
				best.left = Math.min(best.left, rect.left);
				best.right = Math.max(best.right, rect.right);
				best.top = Math.min(best.top, rect.top);
				best.underline = Math.max(best.underline, safeBottom);
				return;
			}
		}

		rows.push({
			left: rect.left,
			right: rect.right,
			top: rect.top,
			baseline: midY,
			underline: safeBottom,
			isMathOnly: !isDisplayBlock,
		});
	}

	function measureText(node: Text) {
		const text = node.data.trim();
		if (!text || !node.parentElement) return;

		const start = node.data.length - node.data.trimStart().length;
		range.setStart(node, start);
		range.setEnd(node, start + text.length);
		const metrics = textMetrics(node.parentElement, text);
		for (const rect of Array.from(range.getClientRects())) {
			const { baseline, bottom } = computeTextBox(rect, metrics);
			addTextRun(rect, baseline, bottom);
		}
	}

	function measureMath(container: Element) {
		const math = container.querySelector(mathSelector);
		if (!math) {
			const fallback = container.getBoundingClientRect();
			addInlineMathRun(fallback, fallback.bottom, container.getAttribute('display') === 'true');
			return;
		}

		const bounds = math.getBoundingClientRect();
		const isDisplay = container.getAttribute('display') === 'true';
		addInlineMathRun(bounds, mathInkBottom(math, bounds), isDisplay);
	}

	function visit(node: Node) {
		if (node.nodeType === 3) {
			measureText(node as Text);
			return;
		}
		if (node.nodeType !== 1) return;

		const element = node as Element;
		if (element.matches('[aria-hidden="true"], .cloze-hint, .cm-widgetBuffer, .cloze-underline-layer')) return;
		if (element.matches('mjx-container')) {
			measureMath(element);
			return;
		}
		if (element.matches('.cloze-math-content')) {
			const rect = element.getBoundingClientRect();
			addInlineMathRun(rect, mathInkBottom(element, rect), false);
			return;
		}
		if (element.matches(replacedElementSelector)) {
			const rect = element.getBoundingClientRect();
			addInlineMathRun(rect, rect.bottom, false);
			return;
		}
		for (const child of Array.from(element.childNodes)) visit(child);
	}

	for (const fragment of fragments) visit(fragment);
	return rows.sort((a, b) => a.top - b.top || a.left - b.left);
}

interface HostLayerEntry {
	host: HTMLElement;
	layer: HTMLElement;
	clozes: HTMLElement[];
	addedHostClass: boolean;
}

function findAnchorHost(cloze: HTMLElement, root: HTMLElement): HTMLElement {
	let cur = cloze.parentElement;
	while (cur && cur !== root && root.contains(cur)) {
		if (
			cur.matches(anchorBlockSelector) &&
			!cur.classList.contains('cloze') &&
			!cur.classList.contains('cloze-content')
		) {
			return cur;
		}
		cur = cur.parentElement;
	}
	return root;
}

function roundPx(value: number): number {
	return Math.round(value * 100) / 100;
}

function parseTransformScale(transform: string): { x: number; y: number } | null {
	if (!transform || transform === 'none') return null;
	if (typeof DOMMatrixReadOnly !== 'undefined') {
		try {
			const m = new DOMMatrixReadOnly(transform);
			const x = Math.hypot(m.a, m.b);
			const y = Math.hypot(m.c, m.d);
			if (Number.isFinite(x) && Number.isFinite(y) && x > 0.01 && y > 0.01) {
				return { x, y };
			}
		} catch {
			// Fall back to string parsing below.
		}
	}
	const matrix2d = transform.match(/^matrix\(([^)]+)\)$/);
	if (matrix2d) {
		const parts = matrix2d[1].split(',').map(v => parseFloat(v.trim()));
		if (parts.length >= 4 && parts.slice(0, 4).every(Number.isFinite)) {
			const x = Math.hypot(parts[0], parts[1]);
			const y = Math.hypot(parts[2], parts[3]);
			if (x > 0.01 && y > 0.01) return { x, y };
		}
	}
	const matrix3d = transform.match(/^matrix3d\(([^)]+)\)$/);
	if (matrix3d) {
		const parts = matrix3d[1].split(',').map(v => parseFloat(v.trim()));
		if (parts.length === 16 && parts.every(Number.isFinite)) {
			const x = Math.hypot(parts[0], parts[1], parts[2]);
			const y = Math.hypot(parts[4], parts[5], parts[6]);
			if (x > 0.01 && y > 0.01) return { x, y };
		}
	}
	return null;
}

function parseScaleProperty(scale: string): { x: number; y: number } | null {
	if (!scale || scale === 'none') return null;
	const parts = scale.trim().split(/\s+/);
	if (!parts.length) return null;
	const parsePart = (raw: string) => {
		const val = parseFloat(raw);
		if (!Number.isFinite(val)) return NaN;
		return raw.endsWith('%') ? val / 100 : val;
	};
	const x = parsePart(parts[0]);
	const y = parts.length >= 2 ? parsePart(parts[1]) : x;
	if (Number.isFinite(x) && Number.isFinite(y) && x > 0.01 && y > 0.01) {
		return { x, y };
	}
	return null;
}

function parseZoomProperty(zoom: string): number {
	if (!zoom || zoom === 'normal') return 1;
	const raw = zoom.trim();
	const val = parseFloat(raw);
	const parsed = raw.endsWith('%') ? val / 100 : val;
	return Number.isFinite(parsed) && parsed > 0.01 ? parsed : 1;
}

export function getElementScale(el: HTMLElement): { scaleX: number; scaleY: number } {
	const win = el.ownerDocument?.defaultView;
	let scaleX = 1;
	let scaleY = 1;
	let hasComputedTransform = false;

	if (win && typeof win.getComputedStyle === 'function') {
		let cur: Element | null = el;
		while (cur) {
			const style = win.getComputedStyle(cur) as CSSStyleDeclaration & { scale?: string; zoom?: string };
			if (typeof style.transform === 'string') {
				hasComputedTransform = true;
				const ts = parseTransformScale(style.transform);
				if (ts) {
					scaleX *= ts.x;
					scaleY *= ts.y;
				}
			}
			const sp = parseScaleProperty(style.scale ?? '');
			if (sp) {
				scaleX *= sp.x;
				scaleY *= sp.y;
			}
			const z = parseZoomProperty(style.zoom ?? '');
			if (z !== 1) {
				scaleX *= z;
				scaleY *= z;
			}
			cur = cur.parentElement;
		}
	}

	if (hasComputedTransform) {
		return {
			scaleX: Number.isFinite(scaleX) && scaleX > 0.01 ? scaleX : 1,
			scaleY: Number.isFinite(scaleY) && scaleY > 0.01 ? scaleY : 1,
		};
	}

	// Minimal unit-test fallback when computed transforms are absent:
	// ignore subpixel border/line-height rounding (<= 1.5px).
	const rect = el.getBoundingClientRect();
	const rawX = el.offsetWidth > 0 && Math.abs(rect.width - el.offsetWidth) > 1.5
		? rect.width / el.offsetWidth
		: 1;
	const rawY = el.offsetHeight > 0 && Math.abs(rect.height - el.offsetHeight) > 1.5
		? rect.height / el.offsetHeight
		: 1;
	return {
		scaleX: Number.isFinite(rawX) && rawX > 0.01 ? rawX : 1,
		scaleY: Number.isFinite(rawY) && rawY > 0.01 ? rawY : 1,
	};
}

function isIgnoredMutationNode(node: Node): boolean {
	return node.nodeType === 1 && (node as Element).matches(ignoredMutationSelector);
}

function reconcileLayerChildren(layer: HTMLElement, desired: HTMLElement[]) {
	const current = layer.childNodes;
	if (current.length === desired.length) {
		let same = true;
		for (let i = 0; i < desired.length; i++) {
			if (current[i] !== desired[i]) {
				same = false;
				break;
			}
		}
		if (same) return;
	}

	const keep = new Set<Node>(desired);
	for (const node of Array.from(current)) {
		if (!keep.has(node)) {
			if (typeof (node as Element).remove === 'function') {
				(node as Element).remove();
			} else if (typeof layer.removeChild === 'function') {
				layer.removeChild(node);
			}
		}
	}

	if (typeof layer.insertBefore === 'function') {
		for (let i = 0; i < desired.length; i++) {
			const expected = desired[i];
			const existing = layer.childNodes[i] ?? null;
			if (existing !== expected) {
				layer.insertBefore(expected, existing);
			}
		}
	} else {
		layer.replaceChildren(...desired);
	}
}

export class ReadingClozeUnderlines extends MarkdownRenderChild {
	private observer: ResizeObserver | null = null;
	private contentObserver: MutationObserver | null = null;
	private observedMath = new Set<Element>();
	private hosts = new Map<HTMLElement, HostLayerEntry>();
	private rafId: number | null = null;
	private unloaded = false;

	private readonly scheduleDraw = () => {
		if (this.unloaded || this.rafId !== null) return;
		const win = this.containerEl.ownerDocument.defaultView;
		if (!win || typeof win.requestAnimationFrame !== 'function') {
			this.draw();
			return;
		}
		let ranSync = false;
		const id = win.requestAnimationFrame(() => {
			ranSync = true;
			this.rafId = null;
			if (!this.unloaded) this.draw();
		});
		if (!ranSync) this.rafId = id;
	};

	private readonly onMediaLoad = () => {
		this.scheduleDraw();
	};

	constructor(container: HTMLElement, private clozes: HTMLElement[]) {
		super(container);
	}

	private ensureHostPositioned(entry: HostLayerEntry, win: Window | null) {
		if (entry.addedHostClass) return;
		// Detached elements return "" for getComputedStyle(host).position in Chromium;
		// wait until connected so we neither miss static hosts nor override sticky headers.
		if (win && !entry.host.isConnected) return;
		const pos = win ? win.getComputedStyle(entry.host).position : 'static';
		if (!pos || pos === 'static') {
			entry.host.classList.add('cloze-underline-host');
			entry.addedHostClass = true;
		}
	}

	onload() {
		const owner = this.containerEl.ownerDocument;
		const win = owner.defaultView;

		for (const cloze of this.clozes) {
			const content = cloze.querySelector<HTMLElement>(':scope > .cloze-content');
			if (!content) continue;

			const host = findAnchorHost(cloze, this.containerEl);
			let entry = this.hosts.get(host);
			if (!entry) {
				const layer = owner.createElement('div');
				layer.className = 'cloze-underline-layer';
				layer.setAttribute('aria-hidden', 'true');
				host.appendChild(layer);
				entry = { host, layer, clozes: [], addedHostClass: false };
				this.ensureHostPositioned(entry, win);
				this.hosts.set(host, entry);
			}
			entry.clozes.push(cloze);
		}

		if (typeof ResizeObserver !== 'undefined') {
			this.observer = new ResizeObserver(this.scheduleDraw);
			const observed = new Set<Element>([this.containerEl]);
			for (const { host } of this.hosts.values()) {
				observed.add(host);
				const table = host.closest('table');
				if (table && this.containerEl.contains(table)) {
					observed.add(table);
				}
			}
			for (const target of observed) {
				this.observer.observe(target);
			}
		}

		if (typeof MutationObserver !== 'undefined') {
			this.contentObserver = new MutationObserver(records => {
				const relevant = records.some(record => {
					const target = record.target as Node;
					const el = target.nodeType === 1 ? (target as Element) : target.parentElement;
					if (el?.closest(ignoredMutationSelector)) return false;
					if (record.type === 'childList') {
						const mutatedNodes = [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)];
						if (mutatedNodes.length > 0 && mutatedNodes.every(isIgnoredMutationNode)) {
							return false;
						}
					}
					return true;
				});
				if (!relevant) return;
				this.observeMath();
				this.scheduleDraw();
			});
			this.contentObserver.observe(this.containerEl, {
				childList: true,
				subtree: true,
				characterData: true,
				attributes: true,
				attributeFilter: ['class', 'data-cloze-hide', 'style'],
			});
		}

		owner.fonts?.addEventListener('loadingdone', this.scheduleDraw);
		this.register(() => owner.fonts?.removeEventListener('loadingdone', this.scheduleDraw));

		this.containerEl.addEventListener('load', this.onMediaLoad, true);
		this.register(() => this.containerEl.removeEventListener('load', this.onMediaLoad, true));

		this.observeMath();
		this.scheduleDraw();
	}

	refresh() {
		if (this.unloaded) return;
		this.observeMath();
		this.scheduleDraw();
	}

	onunload() {
		this.unloaded = true;
		const win = this.containerEl.ownerDocument.defaultView;
		if (this.rafId !== null && win && typeof win.cancelAnimationFrame === 'function') {
			win.cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
		this.observer?.disconnect();
		this.contentObserver?.disconnect();
		this.observedMath.clear();
		for (const entry of this.hosts.values()) {
			for (const cloze of entry.clozes) {
				cloze.classList.remove('cloze-measured-underline');
				clozeToHitAreas.delete(cloze);
			}
			entry.layer.remove();
			if (entry.addedHostClass) {
				entry.host.classList.remove('cloze-underline-host');
			}
		}
		this.hosts.clear();
	}

	private observeMath() {
		if (!this.observer) return;
		const currentMath = new Set<Element>();
		for (const { clozes } of this.hosts.values()) {
			for (const cloze of clozes) {
				const content = cloze.querySelector(':scope > .cloze-content');
				if (!content) continue;
				for (const math of Array.from(content.querySelectorAll(mathSelector))) {
					currentMath.add(math);
				}
			}
		}
		for (const math of this.observedMath) {
			if (!currentMath.has(math)) this.observer.unobserve(math);
		}
		for (const math of currentMath) {
			if (!this.observedMath.has(math)) this.observer.observe(math);
		}
		this.observedMath = currentMath;
	}

	private draw() {
		const owner = this.containerEl.ownerDocument;
		const win = owner.defaultView;
		if (!this.containerEl.isConnected) return;

		// Ensure all connected hosts have a positioned containing block before measuring layer origins.
		for (const entry of this.hosts.values()) {
			if (entry.host.isConnected) {
				this.ensureHostPositioned(entry, win);
			}
		}

		const hostSnapshots: {
			entry: HostLayerEntry;
			origin: DOMRect;
			scaleX: number;
			scaleY: number;
			perCloze: { cloze: HTMLElement; rows: UnderlineRow[] }[];
		}[] = [];

		// Batch all DOM reads first to avoid layout thrashing.
		for (const entry of this.hosts.values()) {
			if (!entry.host.isConnected) continue;
			const hostRect = entry.host.getBoundingClientRect();
			const visible = hostRect.width > 0 || hostRect.height > 0;
			const origin = entry.layer.getBoundingClientRect();
			const { scaleX, scaleY } = getElementScale(entry.host);

			const perCloze: { cloze: HTMLElement; rows: UnderlineRow[] }[] = [];
			for (const cloze of entry.clozes) {
				if (!cloze.isConnected) continue;
				const content = cloze.querySelector<HTMLElement>(':scope > .cloze-content');
				const isFixedHidden = cloze.classList.contains('cloze-hide') && cloze.closest('.cloze-fixed-width') !== null;
				if (!visible || !content || isFixedHidden) {
					perCloze.push({ cloze, rows: [] });
				} else {
					perCloze.push({ cloze, rows: measureUnderlineRows([content]) });
				}
			}
			hostSnapshots.push({ entry, origin, scaleX, scaleY, perCloze });
		}

		// Batch all DOM writes next, reusing existing hit-areas in place to avoid childList churn.
		for (const { entry, origin, scaleX, scaleY, perCloze } of hostSnapshots) {
			const children: HTMLElement[] = [];
			for (const { cloze, rows } of perCloze) {
				const isHidden = cloze.hasAttribute('data-cloze-hide');
				const isWarning = cloze.classList.contains('cloze-math-fallback');
				const warningTitle = isWarning ? cloze.getAttribute('title') : null;
				const prevHitAreas = clozeToHitAreas.get(cloze) ?? [];
				const hitAreas: HTMLElement[] = [];

				rows.forEach((row, idx) => {
					const reused = prevHitAreas[idx];
					const hitArea = reused && reused.parentElement === entry.layer
						? reused
						: owner.createElement('span');

					const className = 'cloze-hit-area'
						+ (isHidden ? ' is-cloze-hidden' : '')
						+ (isWarning ? ' cloze-underline-warning' : '');
					if (hitArea.className !== className) {
						hitArea.className = className;
					}
					if (warningTitle) {
						if (hitArea.getAttribute('title') !== warningTitle) {
							hitArea.setAttribute('title', warningTitle);
						}
					} else if (hitArea.hasAttribute('title')) {
						hitArea.removeAttribute('title');
					}

					const left = `${roundPx((row.left - origin.left) / scaleX)}px`;
					const top = `${roundPx((row.top - origin.top) / scaleY)}px`;
					const width = `${roundPx(Math.max(1, (row.right - row.left) / scaleX))}px`;
					const height = `${roundPx(Math.max(1, (row.underline - row.top) / scaleY))}px`;

					if (hitArea.style.left !== left) hitArea.style.left = left;
					if (hitArea.style.top !== top) hitArea.style.top = top;
					if (hitArea.style.width !== width) hitArea.style.width = width;
					if (hitArea.style.height !== height) hitArea.style.height = height;

					hitAreaToCloze.set(hitArea, cloze);
					hitAreas.push(hitArea);
					children.push(hitArea);
				});

				clozeToHitAreas.set(cloze, hitAreas);
				const shouldMarkMeasured = rows.length > 0;
				if (cloze.classList.contains('cloze-measured-underline') !== shouldMarkMeasured) {
					cloze.classList.toggle('cloze-measured-underline', shouldMarkMeasured);
				}
			}
			reconcileLayerChildren(entry.layer, children);
		}

		// Discard mutations caused by our own draw() writes.
		this.contentObserver?.takeRecords();
	}
}

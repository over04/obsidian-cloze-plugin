import { MarkdownRenderChild } from 'obsidian';

const mathSelector = 'mjx-math, mjx-container > svg';
const mathInkSelector = 'mjx-c, mjx-stretchy-v, mjx-utext, mjx-line, mjx-menclose';
const anchorBlockSelector = 'p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, figcaption, div';
const replacedElementSelector = 'img, svg, input, canvas, video, iframe';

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

export function getElementScale(el: HTMLElement): { scaleX: number; scaleY: number } {
	const rect = el.getBoundingClientRect();
	const rawX = el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1;
	const rawY = el.offsetHeight > 0 ? rect.height / el.offsetHeight : 1;
	return {
		scaleX: Number.isFinite(rawX) && rawX > 0.01 ? rawX : 1,
		scaleY: Number.isFinite(rawY) && rawY > 0.01 ? rawY : 1,
	};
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
		this.rafId = win.requestAnimationFrame(() => {
			this.rafId = null;
			if (!this.unloaded) this.draw();
		});
	};

	private readonly onMediaLoad = () => {
		this.scheduleDraw();
	};

	constructor(container: HTMLElement, private clozes: HTMLElement[]) {
		super(container);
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
				const needsPosition = !win || win.getComputedStyle(host).position === 'static';
				if (needsPosition) host.classList.add('cloze-underline-host');
				host.appendChild(layer);
				entry = { host, layer, clozes: [], addedHostClass: needsPosition };
				this.hosts.set(host, entry);
			}
			entry.clozes.push(cloze);
		}

		if (typeof ResizeObserver !== 'undefined') {
			this.observer = new ResizeObserver(this.scheduleDraw);
			this.observer.observe(this.containerEl);
			for (const { host } of this.hosts.values()) {
				if (host !== this.containerEl) this.observer.observe(host);
			}
		}

		if (typeof MutationObserver !== 'undefined') {
			this.contentObserver = new MutationObserver(records => {
				const relevant = records.some(record => {
					const target = record.target as Node;
					const el = target.nodeType === 1 ? (target as Element) : target.parentElement;
					return !el?.closest('.cloze-underline-layer');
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
		if (!this.containerEl.isConnected) return;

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

		// Batch all DOM writes next.
		for (const { entry, origin, scaleX, scaleY, perCloze } of hostSnapshots) {
			const children: HTMLElement[] = [];
			for (const { cloze, rows } of perCloze) {
				const isHidden = cloze.hasAttribute('data-cloze-hide');
				const isWarning = cloze.classList.contains('cloze-math-fallback');
				const warningTitle = isWarning ? cloze.getAttribute('title') : null;
				const hitAreas: HTMLElement[] = [];
				for (const row of rows) {
					const hitArea = owner.createElement('span');
					hitArea.className = 'cloze-hit-area'
						+ (isHidden ? ' is-cloze-hidden' : '')
						+ (isWarning ? ' cloze-underline-warning' : '');
					if (warningTitle) hitArea.setAttribute('title', warningTitle);
					hitArea.style.left = `${(row.left - origin.left) / scaleX}px`;
					hitArea.style.top = `${(row.top - origin.top) / scaleY}px`;
					hitArea.style.width = `${Math.max(1, (row.right - row.left) / scaleX)}px`;
					hitArea.style.height = `${Math.max(1, (row.underline - row.top) / scaleY)}px`;
					hitAreaToCloze.set(hitArea, cloze);
					hitAreas.push(hitArea);
					children.push(hitArea);
				}
				clozeToHitAreas.set(cloze, hitAreas);
				cloze.classList.toggle('cloze-measured-underline', rows.length > 0);
			}
			entry.layer.replaceChildren(...children);
		}

		// Discard mutations caused by our own draw() writes.
		this.contentObserver?.takeRecords();
	}
}

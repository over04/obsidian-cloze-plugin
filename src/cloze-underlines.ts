import { MarkdownRenderChild } from 'obsidian';

const mathSelector = 'mjx-math, mjx-container > svg';
const mathInkSelector = 'mjx-c, mjx-stretchy-v, mjx-utext, mjx-line, mjx-menclose';
const textCanvases = new WeakMap<Document, CanvasRenderingContext2D | null>();

interface UnderlineRow {
	left: number;
	right: number;
	top: number;
	baseline: number;
	underline: number;
}

function getTextCanvas(owner: Document): CanvasRenderingContext2D | null {
	let canvas = textCanvases.get(owner);
	if (canvas === undefined) {
		canvas = owner.createElement('canvas').getContext('2d');
		textCanvases.set(owner, canvas);
	}
	return canvas;
}

function getTextBox(rect: DOMRect, metrics: TextMetrics | undefined) {
	const descent = metrics?.fontBoundingBoxDescent ?? 0;
	const height = (metrics?.fontBoundingBoxAscent ?? 0) + descent;
	const scale = height > 0 ? rect.height / height : 0;
	const baseline = rect.bottom - descent * scale;
	return { baseline, bottom: baseline + (metrics?.actualBoundingBoxDescent ?? descent) * scale };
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
		if (!canvas) return;
		const style = owner.defaultView!.getComputedStyle(element);
		canvas.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
		return canvas.measureText(text);
	}

	function addRun(rect: DOMRect, baseline: number, bottom: number) {
		if (rect.width <= 0 || rect.height <= 0) return;

		// In compact tables the font boxes of two successive lines can overlap.
		const row = rows.find(row => Math.abs(row.baseline - baseline) <= 2);
		if (row) {
			row.left = Math.min(row.left, rect.left);
			row.right = Math.max(row.right, rect.right);
			row.top = Math.min(row.top, rect.top);
			row.underline = Math.max(row.underline, bottom);
		} else {
			rows.push({ left: rect.left, right: rect.right, top: rect.top, baseline, underline: bottom });
		}
	}

	function measureText(node: Text) {
		const text = node.data.trim();
		if (!text || !node.parentElement) return;

		const start = node.data.length - node.data.trimStart().length;
		range.setStart(node, start);
		range.setEnd(node, start + text.length);
		const metrics = textMetrics(node.parentElement, text);
		for (const rect of Array.from(range.getClientRects())) {
			const { baseline, bottom } = getTextBox(rect, metrics);
			addRun(rect, baseline, bottom);
		}
	}

	function measureMath(container: Element) {
		const math = container.querySelector(mathSelector);
		if (!math) return;

		const anchor = container.getBoundingClientRect();
		const bounds = math.getBoundingClientRect();
		const { baseline } = getTextBox(anchor, textMetrics(container, 'M'));
		addRun(bounds, baseline, mathInkBottom(math, bounds));
	}

	function visit(node: Node) {
		if (node.nodeType === Node.TEXT_NODE) {
			measureText(node as Text);
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return;

		const element = node as Element;
		if (element.matches('mjx-container')) {
			measureMath(element);
			return;
		}
		if (element.matches('.cloze-math-content')) {
			const rect = element.getBoundingClientRect();
			addRun(rect, rect.bottom, mathInkBottom(element, rect));
			return;
		}
		if (element.matches('[aria-hidden="true"], .cloze-hint, .cm-widgetBuffer')) return;
		if (element.matches('img')) {
			const rect = element.getBoundingClientRect();
			addRun(rect, rect.bottom, rect.bottom);
			return;
		}
		for (const child of Array.from(element.childNodes)) visit(child);
	}

	for (const fragment of fragments) visit(fragment);
	return rows.sort((a, b) => a.baseline - b.baseline);
}

export class ReadingClozeUnderlines extends MarkdownRenderChild {
	private observer: ResizeObserver;
	private contentObserver: MutationObserver;
	private observedMath = new Set<Element>();
	private layers = new Map<HTMLElement, HTMLElement>();
	private readonly redraw = () => this.draw();

	constructor(container: HTMLElement, private clozes: HTMLElement[]) {
		super(container);
	}

	onload() {
		const owner = this.containerEl.ownerDocument;
		this.observer = new ResizeObserver(this.redraw);
		this.contentObserver = new MutationObserver(() => {
			this.observeMath();
			this.draw();
		});
		owner.fonts.addEventListener('loadingdone', this.redraw);
		this.register(() => owner.fonts.removeEventListener('loadingdone', this.redraw));
		this.observer.observe(this.containerEl);
		for (const cloze of this.clozes) {
			const content = cloze.querySelector<HTMLElement>(':scope > .cloze-content');
			if (!content) continue;

			const layer = owner.createElement('span');
			layer.className = 'cloze-underline-layer';
			layer.setAttribute('aria-hidden', 'true');
			cloze.appendChild(layer);
			this.layers.set(content, layer);
			// The layer can be added before Obsidian loads the plugin stylesheet.
			this.observer.observe(layer);
			this.observer.observe(cloze);
			this.contentObserver.observe(content, { childList: true, subtree: true, characterData: true });
		}
		this.observeMath();
	}

	onunload() {
		this.observer?.disconnect();
		this.contentObserver?.disconnect();
		this.observedMath.clear();
		for (const layer of this.layers.values()) {
			layer.parentElement?.classList.remove('cloze-measured-underline');
			layer.remove();
		}
		this.layers.clear();
	}

	private observeMath() {
		const currentMath = new Set(Array.from(this.layers.keys()).flatMap(content =>
			Array.from(content.querySelectorAll(mathSelector)),
		));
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
		const measurements = Array.from(this.layers, ([content, layer]) => ({
			layer,
			origin: layer.getBoundingClientRect(),
			rows: layer.offsetWidth > 0 ? measureUnderlineRows([content]) : [],
		}));
		for (const { layer, origin, rows } of measurements) {
			layer.replaceChildren(...rows.map(row => {
				const hitArea = owner.createElement('span');
				hitArea.className = 'cloze-hit-area';
				hitArea.style.left = `${row.left - origin.left}px`;
				hitArea.style.top = `${row.top - origin.top}px`;
				hitArea.style.width = `${row.right - row.left}px`;
				hitArea.style.height = `${row.underline - row.top}px`;
				return hitArea;
			}));
			layer.parentElement?.classList.toggle('cloze-measured-underline', rows.length > 0);
		}
	}
}

import { MarkdownRenderChild } from 'obsidian';

const mathSelector = 'mjx-math, mjx-container > svg';

interface UnderlineRow {
	left: number;
	right: number;
	top: number;
	bottom: number;
	underline: number;
}

export function measureUnderlineRows(fragments: readonly HTMLElement[]): UnderlineRow[] {
	const rows: UnderlineRow[] = [];
	for (const fragment of fragments) {
		for (const rect of Array.from(fragment.getClientRects())) {
			if (rect.width <= 0 || rect.height <= 0) continue;

			const row = rows.find(row => rect.top < row.bottom && row.top < rect.bottom);
			if (row) {
				row.left = Math.min(row.left, rect.left);
				row.right = Math.max(row.right, rect.right);
				row.underline = Math.max(row.underline, rect.bottom);
			} else {
				rows.push({
					left: rect.left,
					right: rect.right,
					top: rect.top,
					bottom: rect.bottom,
					underline: rect.bottom,
				});
			}
		}
	}

	for (const fragment of fragments) {
		for (const math of Array.from(fragment.querySelectorAll(mathSelector))) {
			// The inline container gives the row, but its box omits tall limits and scripts.
			const inline = math.closest('mjx-container')?.getBoundingClientRect();
			if (!inline) continue;
			const row = rows.find(row => inline.top < row.bottom && row.top < inline.bottom);
			if (row) row.underline = Math.max(row.underline, math.getBoundingClientRect().bottom);
		}
	}
	return rows.sort((a, b) => a.top - b.top);
}

export class ReadingClozeUnderlines extends MarkdownRenderChild {
	private observer: ResizeObserver;
	private layers = new Map<HTMLElement, HTMLElement>();

	constructor(container: HTMLElement, private clozes: HTMLElement[]) {
		super(container);
	}

	onload() {
		const owner = this.containerEl.ownerDocument;
		this.observer = new ResizeObserver(() => this.draw());
		this.observer.observe(this.containerEl);
		for (const cloze of this.clozes) {
			const content = cloze.querySelector<HTMLElement>(':scope > .cloze-content');
			if (!content) continue;

			const layer = owner.createElement('span');
			layer.className = 'cloze-underline-layer';
			layer.setAttribute('aria-hidden', 'true');
			cloze.appendChild(layer);
			this.layers.set(content, layer);
			this.observer.observe(cloze);
			for (const math of Array.from(content.querySelectorAll(mathSelector))) {
				this.observer.observe(math);
			}
		}
	}

	onunload() {
		this.observer?.disconnect();
		for (const layer of this.layers.values()) {
			layer.parentElement?.classList.remove('cloze-measured-underline');
			layer.remove();
		}
		this.layers.clear();
	}

	private draw() {
		const owner = this.containerEl.ownerDocument;
		const measurements = Array.from(this.layers, ([content, layer]) => ({
			layer,
			origin: layer.getBoundingClientRect(),
			rows: layer.getClientRects().length ? measureUnderlineRows([content]) : [],
		}));
		for (const { layer, origin, rows } of measurements) {
			layer.replaceChildren(...rows.map(row => {
				const underline = owner.createElement('span');
				underline.className = 'cloze-underline-row';
				underline.style.left = `${row.left - origin.left}px`;
				underline.style.top = `${row.underline - origin.top}px`;
				underline.style.width = `${row.right - row.left}px`;
				return underline;
			}));
			layer.parentElement?.classList.toggle('cloze-measured-underline', rows.length > 0);
		}
	}
}

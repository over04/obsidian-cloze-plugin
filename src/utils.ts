import { ATTRS, CLASSES } from './const';
import { getClozeForElement } from './cloze-underlines';

const utils = {
	getClozeEl: (target: EventTarget | null): HTMLElement | null => {
		if (!target || typeof target !== 'object') return null;
		if (typeof getClozeForElement === 'function') {
			return getClozeForElement(target);
		}
		const node = target as Node;
		const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
		return el ? el.closest<HTMLElement>('.' + CLASSES.cloze) : null;
	},
	getClozeHintEl: (target: HTMLElement): HTMLElement | null => {
		return target.querySelector(':scope > .' + CLASSES.hint) ?? target.querySelector('.' + CLASSES.hint);
	},
	getClozeContent: (clozeEl: HTMLElement): string => {
		const $content = clozeEl.querySelector(':scope > .' + CLASSES.clozeContent) ?? clozeEl.querySelector('.' + CLASSES.clozeContent);
		if ($content) {
			return $content.textContent || '';
		}
		return '';
	},
	hasCustomHint: (clozeEl: HTMLElement): boolean => {
		return !!clozeEl.getAttribute(ATTRS.hint);
	},
	getClozeCustomHint: (clozeEl: HTMLElement): string => {
		return clozeEl.getAttribute(ATTRS.hint) || '';
	},
	getClozeCurrentHint: (clozeEl: HTMLElement): string => {
		const $hint = utils.getClozeHintEl(clozeEl);
		if ($hint) {
			return $hint.textContent || '';
		}
		return '';
	},
	setClozeHint: (clozeEl: HTMLElement, hint: string | undefined) => {
		const $hint = utils.getClozeHintEl(clozeEl);
		if (!$hint || hint === undefined) return;
		$hint.textContent = hint;
		if ($hint.parentElement) {
			if (hint) $hint.parentElement.title = hint;
			else $hint.parentElement.removeAttribute('title');
		}
	},
	isClozeHide: (clozeEl: HTMLElement): boolean => {
		return !!clozeEl.getAttribute(ATTRS.hide);
	},
};

export default utils;

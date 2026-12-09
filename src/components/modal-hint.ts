import { App, Modal, Setting } from 'obsidian';

const MAX_PREVIEW_LENGTH = 160;

export default class HintModal extends Modal {
	result: string;
	clozedText: string;
	onSubmit: (result: string) => void;

	constructor(app: App, clozedText: string, onSubmit: (result: string) => void, initialHint = '') {
		super(app);
		this.clozedText = clozedText;
		this.result = initialHint;
		this.onSubmit = onSubmit;
	}

	private submit() {
		this.close();
		this.onSubmit(this.result);
	}

	onOpen() {
		const { contentEl } = this;
		const normalized = this.clozedText.replace(/\s+/g, ' ').trim();
		const preview = normalized.length > MAX_PREVIEW_LENGTH
			? normalized.slice(0, MAX_PREVIEW_LENGTH) + '…'
			: normalized;

		contentEl.createEl('p', { text: 'Clozed text: ' + preview });

		new Setting(contentEl)
			.setClass('modal-hint-setting')
			.setName('Hint text: ')
			.addText(text => {
				text.setValue(this.result);
				text.onChange(value => {
					this.result = value;
				});
				text.inputEl.addEventListener('keydown', event => {
					if (event.key === 'Enter' && !event.isComposing) {
						event.preventDefault();
						this.submit();
					}
				});
				requestAnimationFrame(() => {
					text.inputEl.focus();
					text.inputEl.select();
				});
			});

		new Setting(contentEl)
			.addButton(btn =>
				btn
					.setButtonText('Submit')
					.setCta()
					.onClick(() => {
						this.submit();
					}),
			);
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}

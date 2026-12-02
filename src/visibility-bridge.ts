const QUERY = 'over04-cloze:query-v1';
const CHANGE = 'over04-cloze:change-v1';

type Visibility = { enabled: boolean; hidden: boolean };
type ChangeReason = 'toggle' | 'settings' | 'availability';
type QueryDetail = { sourcePath: string; state?: Visibility };

/** Same-document state only; querying never changes a note or Cloze's state. */
export class VisibilityBridge {
	private readonly documents = new Set<Document>();

	constructor(private readonly readState: (sourcePath: string) => Visibility) {}

	private query = (event: Event) => {
		const detail = (event as CustomEvent<Partial<QueryDetail>>).detail;
		if (event.target !== event.currentTarget || !detail || typeof detail !== 'object' ||
			typeof detail.sourcePath !== 'string' || !detail.sourcePath) return;
		try {
			detail.state = this.readState(detail.sourcePath);
		} catch {
			// A foreign event can have a frozen or read-only detail.
		}
	};

	attach(doc: Document) {
		if (this.documents.has(doc)) return;
		this.documents.add(doc);
		doc.addEventListener(QUERY, this.query);
		this.emit(doc, 'availability');
	}

	detach(doc: Document) {
		if (!this.documents.delete(doc)) return;
		doc.removeEventListener(QUERY, this.query);
		this.emit(doc, 'availability');
	}

	dispose() {
		for (const doc of this.documents) this.detach(doc);
	}

	notify(reason: ChangeReason, sourcePath?: string) {
		for (const doc of this.documents) this.emit(doc, reason, sourcePath);
	}

	private emit(doc: Document, reason: ChangeReason, sourcePath?: string) {
		const event = doc.createEvent('CustomEvent');
		event.initCustomEvent(CHANGE, false, false, sourcePath === undefined ? { reason } : { reason, sourcePath });
		doc.dispatchEvent(event);
	}
}

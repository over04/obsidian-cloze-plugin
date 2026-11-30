export const closeToken = '⟦/cloze⟧';
export const markerPattern = /⟦cloze(?::([^⟧]*))?⟧|⟦\/cloze⟧/g;

export interface ClozeRange {
	from: number;
	contentFrom: number;
	contentTo: number;
	to: number;
	hint?: string;
}

export function parseClozes(source: string): ClozeRange[] {
	const clozes: ClozeRange[] = [];
	let open: RegExpMatchArray | undefined;
	for (const marker of source.matchAll(markerPattern)) {
		if (marker[0] !== closeToken) {
			open = marker;
		} else if (open) {
			clozes.push({
				from: open.index!,
				contentFrom: open.index! + open[0].length,
				contentTo: marker.index!,
				to: marker.index! + closeToken.length,
				hint: open[1],
			});
			open = undefined;
		}
	}
	return clozes;
}

export function wrapClozeLines(content: string, firstColumn: number, hint?: string): string {
	const open = hint === undefined ? '⟦cloze⟧' : `⟦cloze:${encodeURIComponent(hint)}⟧`;
	return content.split('\n').map((line, index) => {
		const prefix = index > 0 || firstColumn === 0
			? line.match(/^[ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/)![0]
			: '';
		const rest = line.slice(prefix.length);
		const answer = rest.trim();
		if (!answer) return line;
		const start = rest.length - rest.trimStart().length;
		return prefix + rest.slice(0, start) + open + answer + closeToken + rest.slice(start + answer.length);
	}).join('\n');
}

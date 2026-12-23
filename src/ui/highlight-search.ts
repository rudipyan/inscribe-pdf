/** Text as one types it: no case, accents, printed ligatures, or line-end hyphens. */
function searchable(text: string): string {
	return text
		.normalize('NFKD')
		.replace(/[\p{M}\u00ad]/gu, '')
		.toLowerCase()
		// "İ" lowercases to "i" plus a dot that only appears now.
		.replace(/\p{M}/gu, '')
		.replace(/ı/g, 'i');
}

/** True when every word of the search appears somewhere in the text. */
export function matchesSearch(text: string, query: string): boolean {
	const words = searchable(query).split(/\s+/).filter(Boolean);
	if (words.length === 0) return true;
	const plain = searchable(text);
	// PDF text keeps the hyphen of a word split across two printed lines.
	const rejoined = plain.replace(/(\p{L})-\s+(?=\p{L})/gu, '$1');
	return words.every((word) => plain.includes(word) || rejoined.includes(word));
}

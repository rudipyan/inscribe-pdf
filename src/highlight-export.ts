// Pure formatting for "Export highlights to note" -- and for the same shapes
// the highlights modal copies to the clipboard. No Obsidian or DOM imports, so
// it's directly unit-testable; the caller supplies the already-built Markdown
// links (only Obsidian can resolve those) and writes the file.

export const EXPORT_BEGIN = '%%study-pdf:begin%%';
export const EXPORT_END = '%%study-pdf:end%%';

export interface PaletteColor {
	name: string;
	/** e.g. "#ffeb3b" */
	hex: string;
}

export interface ExportEntry {
	/** 1-based, as shown to the user. */
	pageNumber: number;
	quote: string;
	note: string | null;
	/** As read from the annotation, e.g. "rgb(255, 255, 0)". */
	colorCss: string;
	/** Markdown link to this annotation, alias already sanitized. */
	link: string;
	standaloneNote?: boolean;
}

const BUILTIN_SWATCH_BY_HEX: Record<string, string> = {
	'#ffff00': '🟡',
	'#ff0000': '🔴',
	'#ff8000': '🟠',
	'#00ff00': '🟢',
	'#a22cff': '🟣',
};

/** Where a PDF's exported highlights live: a sibling note, so the pair travels
 * together when the PDF is moved into a subject folder. `folderPath` is the
 * PDF's parent path -- Obsidian's vault root is '/', which must not become a
 * leading slash in a vault-relative path. */
export function siblingNotePath(
	folderPath: string | undefined,
	basename: string,
	suffix: string,
): string {
	const folder = folderPath && folderPath !== '/' ? `${folderPath}/` : '';
	return `${folder}${basename} (${suffix}).md`;
}

export function exportNotePath(folderPath: string | undefined, basename: string): string {
	return siblingNotePath(folderPath, basename, 'highlights');
}

export function selectionExportNotePath(folderPath: string | undefined, basename: string): string {
	return siblingNotePath(folderPath, basename, 'highlights selection');
}

/** Obsidian deep link subpath for one highlight. Annotation ids come from
 * pdf.js and can go stale when the file is re-saved, hence the page fallback. */
export function annotationSubpath(pageNumber: number, annotationId: string | null): string {
	return annotationId ? `#page=${pageNumber}&annotation=${annotationId}` : `#page=${pageNumber}`;
}

/** Makes recovered PDF text safe to use as a link alias. `[`, `]`, `|`, `(`
 * and `)` all terminate a wikilink or Markdown link early, and quoted text
 * routinely contains them ("as shown in [12]"). Obsidian sanitizes the path it
 * generates, never the display text, so this has to happen here. */
export function sanitizeLinkAlias(text: string): string {
	return text.replace(/[[\]|()]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function cssColorToHex(colorCss: string): string | null {
	const match = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(colorCss.trim());
	if (!match) return null;
	const channels = match.slice(1).map(Number);
	if (channels.some((channel) => channel < 0 || channel > 255)) return null;
	return (
		'#' +
		channels
			.map((channel) => channel.toString(16).padStart(2, '0'))
			.join('')
	);
}

/** Exports a built-in emoji or an exact-hex swatch, or null for invalid CSS.
 * Built-in swatches are keyed by exact hex, never by editable palette name.
 * Custom palette colors add their name; colors from other readers still keep
 * their exact hex without being assigned a made-up palette name. */
export function colorSwatch(colorCss: string, palette: PaletteColor[]): string | null {
	const hex = cssColorToHex(colorCss);
	if (!hex) return null;
	const builtinSwatch = BUILTIN_SWATCH_BY_HEX[hex];
	if (builtinSwatch) return builtinSwatch;
	const paletteColor = palette.find((color) => color.hex.trim().toLowerCase() === hex);
	if (!paletteColor) return `<span style="color: ${hex}">●</span> <code>${hex}</code>`;
	const safeName = paletteColor.name
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
	return `<span style="color: ${hex}">●</span> <code>${safeName}</code> <code>${hex}</code>`;
}

/** Builds the Markdown link for one highlight, given whatever the host uses to
 * generate links (Obsidian's `fileManager.generateMarkdownLink`, curried by the
 * caller with the source file and path). Kept here, callback and all, so the
 * alias sanitizing and the empty-quote fallback can't drift between the two
 * call sites that need them. */
export function buildEntryLink(
	entry: { pageNumber: number; quote: string; annotationId: string | null; standaloneNote?: boolean },
	generate: (subpath: string, alias: string) => string,
): string {
	const alias = entry.standaloneNote
		? `Note, p. ${entry.pageNumber}`
		: sanitizeLinkAlias(entry.quote) || `p. ${entry.pageNumber}`;
	return generate(annotationSubpath(entry.pageNumber, entry.annotationId), alias);
}

/** One highlight as Markdown: the text (or a link to it) as a blockquote, with
 * the note as a plain paragraph beneath. Shared with the modal's copy buttons
 * so exported and copied highlights look identical. */
export function formatQuoteBlock(head: string, note: string | null): string {
	return note ? `> ${head}\n\n${note}` : `> ${head}`;
}

/** The managed body: everything between the markers. Regenerated wholesale on
 * every export -- see mergeExportedNote. */
export function formatExportBody(
	entries: ExportEntry[],
	options: { sourceLink: string; palette: PaletteColor[]; selection?: boolean },
): string {
	const lines = [
		`${options.selection ? 'Selected highlights' : 'Highlights'} from ${options.sourceLink}.`,
		'',
		options.selection
			? 'This block contains the subset selected from *Show all highlights and notes*. Edits inside the block are replaced when another subset is exported; anything outside it is kept.'
			: 'This block is regenerated by *Export highlights to note* — re-run it after changing highlights. Edits inside the block are lost; anything outside it is kept.',
	];

	if (entries.length === 0) {
		lines.push('', 'No highlights in this PDF yet.');
		return lines.join('\n');
	}

	let currentPage: number | null = null;
	for (const entry of entries) {
		if (entry.pageNumber !== currentPage) {
			currentPage = entry.pageNumber;
			lines.push('', `## Page ${entry.pageNumber}`);
		}
		if (entry.standaloneNote) {
			lines.push('', formatQuoteBlock(`📝 ${entry.link}`, entry.note));
			continue;
		}
		const swatch = colorSwatch(entry.colorCss, options.palette);
		lines.push('', formatQuoteBlock(swatch ? `${swatch} ${entry.link}` : entry.link, entry.note));
	}
	return lines.join('\n');
}

/** Splices a freshly generated body into an existing note.
 *
 * Only ever replaces text *between* a well-formed marker pair. A half-deleted
 * block (one marker, or the two in the wrong order) falls back to appending a
 * new block: getting a duplicate block is a nuisance, but a regex that
 * "replaces to the end" would silently delete everything the user wrote after
 * the surviving marker. */
export function mergeExportedNote(existing: string | null, body: string): string {
	const block = `${EXPORT_BEGIN}\n${body}\n${EXPORT_END}`;
	if (!existing?.trim()) return `${block}\n`;

	const begin = existing.indexOf(EXPORT_BEGIN);
	const end = existing.indexOf(EXPORT_END, begin + EXPORT_BEGIN.length);
	if (begin !== -1 && end !== -1) {
		return existing.slice(0, begin) + block + existing.slice(end + EXPORT_END.length);
	}
	return `${existing.trimEnd()}\n\n${block}\n`;
}

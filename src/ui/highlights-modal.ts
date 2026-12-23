// "Show all highlights and notes": a native Obsidian Modal listing every
// highlight and standalone note in the open PDF -- color dot, the highlighted text
// (recovered by matching the annotation's QuadPoints against the page's text
// items), the note if any, and the page number. Clicking a row jumps there, and
// so do the arrow keys with Enter. The list opens near the page being read.
//
// UI glue only: the reading of the live pdf.js document lives in
// pdf-highlights.ts and the Markdown shapes in highlight-export.ts, both shared
// with the "Export highlights to note" command.
import { Modal, Notice, Platform, SearchComponent, setTooltip, type App } from 'obsidian';
import { getAllPdfViews, type ActivePdfView } from '../obsidian-pdf-internals';
import { capturePdfTarget, isCapturedPdfCurrent, isCapturedPdfViewLive, type CapturedPdfTarget } from '../pdf-mutation';
import { scanPdfHighlights } from '../pdf-highlight-snapshot';
import type { PdfScanSnapshot } from '../pdf-working-session';
import { excerptQuote } from '../pdf-text-extraction';
import type { HighlightEntry } from '../pdf-highlights';
import { formatQuoteBlock, type PaletteColor } from '../highlight-export';
import { collectHighlightColors, filterHighlightsByColor, highlightColorName } from './highlight-color-filter';
import { matchesSearch } from './highlight-search';
import { renderNoteMarkdown } from './note-markdown';

export class HighlightListModal extends Modal {
	private readonly pdfView: ActivePdfView;
	private readonly onExport: () => Promise<void>;
	private readonly onExportSelection: (entries: HighlightEntry[], snapshotFingerprint: string) => Promise<void>;
	private readonly readSnapshot: (signal: AbortSignal) => Promise<PdfScanSnapshot>;
	private readonly palette: readonly PaletteColor[];
	private readonly capture: CapturedPdfTarget<ActivePdfView['file'], ActivePdfView>;
	private closed = false;
	private scanController: AbortController | null = null;
	private scannedSnapshotFingerprint: string | null = null;

	constructor(
		app: App,
		pdfView: ActivePdfView,
		readSnapshot: (signal: AbortSignal) => Promise<PdfScanSnapshot>,
		onExport: () => Promise<void>,
		onExportSelection: (entries: HighlightEntry[], snapshotFingerprint: string) => Promise<void>,
		palette: readonly PaletteColor[],
	) {
		super(app);
		this.pdfView = pdfView;
		this.readSnapshot = readSnapshot;
		this.onExport = onExport;
		this.onExportSelection = onExportSelection;
		this.palette = palette;
		this.capture = capturePdfTarget(pdfView.file, pdfView);
	}

	private assertCurrent() {
		if (this.closed || !isCapturedPdfCurrent(this.capture, (path) => this.app.vault.getAbstractFileByPath(path)) ||
			!isCapturedPdfViewLive(this.capture, getAllPdfViews(this.app))) {
			throw new Error('The PDF changed or closed. Open the highlights list again.');
		}
	}

	async onOpen() {
		this.closed = false;
		this.titleEl.setText('Highlights & notes');
		this.contentEl.addClass('study-pdf-list');
		this.contentEl.setText('Scanning document…');
		const controller = new AbortController();
		this.scanController = controller;
		try {
			const snapshot = await this.readSnapshot(controller.signal);
			this.assertCurrent();
			const entries = await scanPdfHighlights({
				path: this.capture.path,
				pdfView: this.pdfView,
				snapshot,
				signal: controller.signal,
				onProgress: (pageNumber, pageCount) => {
					if (!this.closed) this.contentEl.setText(`Scanning document… ${pageNumber}/${pageCount}`);
				},
			});
			this.assertCurrent();
			this.scannedSnapshotFingerprint = snapshot.fingerprint;
			this.render(entries);
		} catch (err) {
			if (!this.closed) this.contentEl.setText(`Could not read highlights -- ${(err as Error).message}`);
		} finally {
			if (this.scanController === controller) this.scanController = null;
		}
	}

	onClose() {
		this.closed = true;
		this.scanController?.abort();
		this.scanController = null;
		this.scannedSnapshotFingerprint = null;
		this.contentEl.empty();
	}

	private async copyToClipboard(text: string, what: string): Promise<boolean> {
		try {
			const clipboard = this.contentEl.ownerDocument?.defaultView?.navigator?.clipboard ?? navigator.clipboard;
			await clipboard.writeText(text);
			new Notice(`Copied ${what} to clipboard.`);
			return true;
		} catch (error) {
			new Notice(`Could not copy ${what}: ${(error as Error).message}`);
			return false;
		}
	}

	/** Plain Markdown: just the quoted text and the note, no link. */
	private formatEntryText(entry: HighlightEntry): string {
		if (entry.standaloneNote) return entry.note ?? '';
		return formatQuoteBlock(entry.quote || '(no text)', entry.note);
	}

	private render(entries: HighlightEntry[]) {
		const { contentEl } = this;
		contentEl.empty();
		if (entries.length === 0) {
			contentEl.setText('No highlights or notes in this PDF. Select text and choose a color to add one.');
			return;
		}

		const search = new SearchComponent(contentEl).setPlaceholder('Search highlights and notes');
		const filterToolbar = contentEl.createDiv({ cls: 'study-pdf-list-filters' });
		filterToolbar.setAttribute('role', 'group');
		filterToolbar.setAttribute('aria-label', 'Filter annotations');
		const rowContainer = contentEl.createDiv({ cls: 'study-pdf-list-rows' });
		rowContainer.id = 'study-pdf-list-rows';
		rowContainer.setAttribute('role', 'listbox');
		rowContainer.setAttribute('aria-label', 'Highlights and notes');
		const toolbar = contentEl.createDiv({ cls: 'study-pdf-list-toolbar' });
		const filterStatus = toolbar.createDiv({ cls: 'study-pdf-list-filter-status' });
		filterStatus.setAttribute('role', 'status');
		filterStatus.setAttribute('aria-live', 'polite');

		let query = '';
		const selectedColors = new Set<string>();
		const highlights = entries.filter((entry) => !entry.standaloneNote);
		let withNotes = false;
		const filtersActive = () => query !== '' || withNotes || selectedColors.size > 0;
		const visibleEntries = () => {
			const matchingColors = selectedColors.size > 0 ? filterHighlightsByColor(highlights, selectedColors) : entries;
			return matchingColors.filter((entry) => (!withNotes || entry.note?.trim()) &&
				matchesSearch(`${entry.quote} ${entry.note ?? ''}`, query));
		};
		const copyAnnotations = toolbar.createEl('button', { text: 'Copy annotations' });
		setTooltip(copyAnnotations, 'Copy the visible highlights and notes as plain Markdown, without links');
		copyAnnotations.addEventListener('click', () => {
			const visible = visibleEntries();
			void this.copyToClipboard(visible.map((entry) => this.formatEntryText(entry)).join('\n\n'), visible.length + ' annotations');
		});
		const exportAnnotations = toolbar.createEl('button', { text: 'Export annotations' });
		setTooltip(exportAnnotations, 'Export the visible highlights and notes');
		exportAnnotations.addEventListener('click', () => {
			try { this.assertCurrent(); } catch { this.close(); return; }
			if (filtersActive()) {
				const snapshotFingerprint = this.scannedSnapshotFingerprint;
				if (!snapshotFingerprint) return;
				const visible = visibleEntries();
				this.close();
				void this.onExportSelection(visible, snapshotFingerprint);
				return;
			}
			this.close();
			void this.onExport();
		});

		const filterButtons = new Map<string, HTMLButtonElement>();
		const allColors = filterToolbar.createEl('button', { cls: 'study-pdf-list-filter', text: 'All colors' });
		allColors.type = 'button';
		allColors.setAttribute('aria-pressed', 'true');
		const notesFilter = filterToolbar.createEl('button', { cls: 'study-pdf-list-filter', text: 'With notes' });
		notesFilter.type = 'button';
		notesFilter.setAttribute('aria-pressed', 'false');
		const colorFilters = collectHighlightColors(highlights);
		const openEntry = (entry: HighlightEntry) => {
			try { this.assertCurrent(); } catch { this.close(); return; }
			if (entry.annotationId && this.pdfView.goToAnnotation) {
				this.pdfView.goToAnnotation(entry.pageNumber, entry.annotationId);
			} else {
				this.pdfView.goToPage(entry.pageNumber);
			}
			this.close();
		};
		const emptyMessage = rowContainer.createDiv({ cls: 'study-pdf-list-empty', text: 'No highlights or notes match.' });
		// Built once, then only shown or hidden: rebuilding thousands of rows per letter typed is slow.
		const rows = entries.map((entry, index) => {
			const row = rowContainer.createDiv({ cls: 'study-pdf-list-row' });
			row.id = `study-pdf-list-row-${index}`;
			row.setAttribute('role', 'option');
			row.setAttribute('aria-selected', 'false');
			const dot = row.createSpan({ cls: 'study-pdf-color-dot' });
			dot.setCssStyles({ backgroundColor: entry.colorCss });
			dot.setAttribute('role', 'img');
			dot.setAttribute('aria-label', highlightColorName(entry.colorCss, this.palette));
			const body = row.createDiv({ cls: 'study-pdf-list-body' });
			if (!entry.standaloneNote) {
				body.createDiv({ cls: 'study-pdf-list-quote', text: excerptQuote(entry.quote) || '(no text)' });
			}
			if (entry.note) renderNoteMarkdown(body.createDiv({ cls: 'study-pdf-list-note' }), entry.note);
			row.createDiv({ cls: 'study-pdf-list-page', text: 'p. ' + entry.pageNumber });

			row.addEventListener('click', () => {
				const selection = this.pdfView.containerEl.ownerDocument.defaultView?.getSelection();
				if (selection && !selection.isCollapsed && rowContainer.contains(selection.anchorNode)) return;
				openEntry(entry);
			});
			return { entry, row };
		});
		let visible = rows;
		let selected = 0;
		let selectedRow: HTMLElement | undefined;
		const select = (index: number, block: ScrollLogicalPosition) => {
			selectedRow?.setAttribute('aria-selected', 'false');
			selected = Math.max(0, Math.min(index, visible.length - 1));
			selectedRow = visible[selected]?.row;
			selectedRow?.setAttribute('aria-selected', 'true');
			selectedRow?.scrollIntoView({ block });
			search.inputEl.setAttribute('aria-activedescendant', selectedRow?.id ?? '');
		};
		const renderRows = () => {
			const shown = new Set(visibleEntries());
			for (const { entry, row } of rows) row.hidden = !shown.has(entry);
			visible = rows.filter(({ row }) => !row.hidden);
			emptyMessage.hidden = visible.length > 0;
			copyAnnotations.disabled = visible.length === 0;
			exportAnnotations.disabled = visible.length === 0;
			filterStatus.setText(`${filtersActive() ? `${visible.length} of ` : ''}${entries.length} annotation${entries.length === 1 ? '' : 's'}`);
			// A narrowed list reads from its first match; the full one opens near the page being read.
			const nearby = filtersActive() ? 0 : visible.findIndex(({ entry }) => entry.pageNumber >= this.pdfView.getCurrentPageNumber());
			select(nearby < 0 ? visible.length : nearby, 'center');
		};
		const onKey = (key: string, act: () => void) => this.scope.register([], key, (event) => {
			// A focused button keeps its own Enter, and a half-composed letter its own keys.
			if (event.isComposing || (key === 'Enter' && (event.target as Element | null)?.tagName === 'BUTTON')) return undefined;
			act();
			return false;
		});
		onKey('ArrowDown', () => select(selected + 1, 'nearest'));
		onKey('ArrowUp', () => select(selected - 1, 'nearest'));
		onKey('Enter', () => {
			const chosen = visible[selected];
			if (chosen) openEntry(chosen.entry);
		});
		search.onChange((value) => {
			query = value.trim();
			renderRows();
		});
		for (const [name, value] of [['role', 'combobox'], ['aria-expanded', 'true'], ['aria-controls', rowContainer.id]] as const) {
			search.inputEl.setAttribute(name, value);
		}
		allColors.addEventListener('click', () => {
			if (selectedColors.size === 0) return;
			selectedColors.clear();
			for (const button of filterButtons.values()) button.setAttribute('aria-pressed', 'false');
			allColors.setAttribute('aria-pressed', 'true');
			renderRows();
		});
		notesFilter.addEventListener('click', () => {
			withNotes = !withNotes;
			notesFilter.setAttribute('aria-pressed', String(withNotes));
			renderRows();
		});
		for (const { colorCss, count } of colorFilters) {
			const button = filterToolbar.createEl('button', { cls: 'study-pdf-list-filter' });
			button.type = 'button';
			setTooltip(button, `${highlightColorName(colorCss, this.palette)}: ${count} highlight${count === 1 ? '' : 's'}`);
			button.setAttribute('aria-pressed', 'false');
			const swatch = button.createSpan({ cls: 'study-pdf-list-filter-swatch' });
			swatch.setCssStyles({ backgroundColor: colorCss });
			button.createSpan({ cls: 'study-pdf-list-filter-count', text: String(count) });
			filterButtons.set(colorCss, button);
			button.addEventListener('click', () => {
				if (selectedColors.has(colorCss)) selectedColors.delete(colorCss);
				else selectedColors.add(colorCss);
				for (const [color, filterButton] of filterButtons) {
					filterButton.setAttribute('aria-pressed', String(selectedColors.has(color)));
				}
				allColors.setAttribute('aria-pressed', String(selectedColors.size === 0));
				renderRows();
			});
		}
		renderRows();
		// On a phone or tablet this would open the on-screen keyboard over the list.
		if (!Platform.isMobile) search.inputEl.focus();
	}
}

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => {
	class FakeElement extends EventTarget {
		children: FakeElement[] = [];
		attributes = new Map<string, string>();
		style: Record<string, string> = {};
		className = '';
		type = '';
		disabled = false;
		checked = false;
		parentElement: FakeElement | null = null;
		private value = '';
		constructor(readonly ownerDocument: any, readonly tagName: string, options: any = {}) {
			super();
			this.className = options.cls ?? '';
			this.value = options.text ?? '';
		}
		get textContent(): string { return this.value + this.children.map((child) => child.textContent).join(''); }
		set textContent(text: string) { this.empty(); this.value = text; }
		createDiv(options: any = {}) { return this.createEl('div', options); }
		createSpan(options: any = {}) { return this.createEl('span', options); }
		createEl(tagName: string, options: any = {}) {
			const child = new FakeElement(this.ownerDocument, tagName, options);
			child.parentElement = this;
			this.children.push(child);
			return child;
		}
		createTextNode(text: string) { return new FakeText(text); }
		appendChild<T extends FakeElement | FakeText>(child: T): T {
			if (child instanceof FakeElement) {
				child.remove();
				child.parentElement = this;
			}
			this.children.push(child as any);
			return child;
		}
		replaceChildren(): void { this.empty(); }
		empty(): void { this.children.length = 0; this.value = ''; }
		remove(): void {
			if (!this.parentElement) return;
			const index = this.parentElement.children.indexOf(this);
			if (index >= 0) this.parentElement.children.splice(index, 1);
			this.parentElement = null;
		}
		addClass(name: string): void { this.className += ` ${name}`; }
		setText(text: string): void { this.textContent = text; }
		setCssStyles(styles: Record<string, string>): void { Object.assign(this.style, styles); }
		setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
		getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
		removeAttribute(name: string): void { this.attributes.delete(name); }
		focus(): void { this.ownerDocument.activeElement = this; }
		scrollIntoView(): void { this.ownerDocument.scrolledTo = this; }
		contains(node: unknown): boolean { return node === this || this.children.some((child) => child instanceof FakeElement && child.contains(node)); }
		click(): void { if (!this.disabled) this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true })); }
	}
	class FakeText {
		constructor(readonly textContent: string) {}
	}
	class SearchComponent {
		inputEl: FakeElement;
		constructor(container: FakeElement) { this.inputEl = container.createEl('input', { cls: 'search' }); }
		setPlaceholder() { return this; }
		onChange(changed: (value: string) => void) {
			this.inputEl.addEventListener('typed', (event) => changed((event as CustomEvent<string>).detail));
			return this;
		}
	}
	class Modal {
		contentEl: FakeElement;
		titleEl: FakeElement;
		closed = false;
		keys = new Map<string, (event: any) => unknown>();
		scope = { register: (_modifiers: string[], key: string, handler: (event: any) => unknown) => { this.keys.set(key, handler); } };
		constructor(readonly app: any) {
			this.contentEl = new FakeElement(app.__doc, 'div');
			this.titleEl = new FakeElement(app.__doc, 'div');
		}
		close() {
			this.closed = true;
			(this as any).onClose?.();
		}
	}
	return {
		Modal, SearchComponent, Notice: vi.fn(), Platform: { isMobile: false }, setIcon: vi.fn(),
		setTooltip: (el: FakeElement, text: string) => el.setAttribute('aria-label', text),
	};
});

const scan = vi.hoisted(() => ({ highlights: vi.fn() }));
vi.mock('../src/pdf-highlight-snapshot', () => ({ scanPdfHighlights: scan.highlights }));

import { Platform } from 'obsidian';
import { HighlightListModal } from '../src/ui/highlights-modal';
import type { HighlightEntry } from '../src/pdf-highlights';

function allNodes(root: any): any[] {
	return [root, ...(root.children ?? []).filter((child: any) => Array.isArray(child.children)).flatMap((child: any) => allNodes(child))];
}

function makeDocument(): any {
	const doc: any = new EventTarget();
	class Element extends EventTarget {
		children: any[] = [];
		attributes = new Map<string, string>();
		style: Record<string, string> = {};
		className = '';
		type = '';
		disabled = false;
		checked = false;
		parentElement: Element | null = null;
		private value = '';
		constructor(readonly ownerDocument: any, readonly tagName: string, options: any = {}) {
			super();
			this.className = options.cls ?? '';
			this.value = options.text ?? '';
		}
		get textContent(): string { return this.value + this.children.map((child) => child.textContent).join(''); }
		set textContent(text: string) { this.empty(); this.value = text; }
		createDiv(options: any = {}) { return this.createEl('div', options); }
		createSpan(options: any = {}) { return this.createEl('span', options); }
		createEl(tagName: string, options: any = {}) {
			const child = new Element(this.ownerDocument, tagName, options);
			child.parentElement = this;
			this.children.push(child);
			return child;
		}
		createTextNode(text: string) { return { textContent: text }; }
		appendChild<T extends Element | { textContent: string }>(child: T): T {
			if (child instanceof Element) {
				child.remove();
				child.parentElement = this;
			}
			this.children.push(child);
			return child;
		}
		replaceChildren(): void { this.empty(); }
		empty(): void { this.children.length = 0; this.value = ''; }
		remove(): void {
			if (!this.parentElement) return;
			const index = this.parentElement.children.indexOf(this);
			if (index >= 0) this.parentElement.children.splice(index, 1);
			this.parentElement = null;
		}
		setText(text: string): void { this.textContent = text; }
		setCssStyles(styles: Record<string, string>): void { Object.assign(this.style, styles); }
		setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
		getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
		removeAttribute(name: string): void { this.attributes.delete(name); }
		focus(): void { doc.activeElement = this; }
		click(): void { if (!this.disabled) this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true })); }
	}
	Object.assign(doc, {
		activeElement: null,
		defaultView: { innerWidth: 900, innerHeight: 700, getSelection: () => ({ isCollapsed: true }) },
		createElement(tagName: string) { return new Element(doc, tagName); },
		createTextNode(text: string) { return { textContent: text }; },
	});
	doc.body = doc.createElement('body');
	return doc;
}

function entry(colorCss: string, quote: string, pageNumber: number, note: string | null = null): HighlightEntry {
	return { pageNumber, top: pageNumber, colorCss, quote, note, annotationId: pageNumber + 'R' };
}

const PALETTE = [{ name: 'Yellow', hex: '#FFFF00' }];

function setup(entries: HighlightEntry[], currentPage = 1) {
	const doc = makeDocument();
	const file = { path: 'book.pdf' };
	const view = {
		file,
		containerEl: { ownerDocument: doc },
		viewer: { child: { pdfViewer: { pdfViewer: { getPageView: () => null } } } },
		goToPage: vi.fn(),
		getCurrentPageNumber: () => currentPage,
	};
	const app = {
		__doc: doc,
		vault: { getAbstractFileByPath: vi.fn(() => file), readBinary: vi.fn() },
		workspace: { getLeavesOfType: vi.fn(() => [{ view }]) },
		fileManager: { generateMarkdownLink: vi.fn() },
	};
	const onExport = vi.fn(async () => undefined);
	const onExportSelection = vi.fn(async () => undefined);
	const readSnapshot = vi.fn(async () => ({ bytes: new Uint8Array(), fingerprint: 'memory-fingerprint', storedQuotes: new Map() }));
	const modal = new HighlightListModal(app as never, view as never, readSnapshot as never, onExport, onExportSelection, PALETTE) as any;
	modal.scannedSnapshotFingerprint = 'original-snapshot-fingerprint';
	modal.render(entries);
	return { app, doc, modal, onExport, onExportSelection, readSnapshot };
}

function button(root: any, text: string): any {
	return allNodes(root).find((node) => node.tagName === 'button' && node.textContent === text);
}

function filterButton(root: any, color: string): any {
	return allNodes(root).find((node) => node.tagName === 'button' && node.className.includes('study-pdf-list-filter') &&
		node.getAttribute('aria-label')?.includes(color));
}

function rows(root: any): any[] {
	return allNodes(root).filter((node) => node.className === 'study-pdf-list-row' && !node.hidden);
}

function actionButtons(root: any): any[] {
	const toolbar = allNodes(root).find((node) => node.className === 'study-pdf-list-toolbar');
	return toolbar?.children.filter((node: any) => node.tagName === 'button') ?? [];
}

function search(modal: any): any {
	return allNodes(modal.contentEl).find((node) => node.className === 'search');
}

function type(modal: any, text: string): void {
	search(modal).dispatchEvent(new CustomEvent('typed', { detail: text }));
}

function press(modal: any, key: string, target: any = search(modal)): unknown {
	return modal.keys.get(key)({ key, target, isComposing: false });
}

function selectedRow(modal: any): string | undefined {
	return rows(modal.contentEl).find((row) => row.getAttribute('aria-selected') === 'true')?.textContent;
}

function status(modal: any): string {
	return allNodes(modal.contentEl).find((node) => node.getAttribute?.('role') === 'status').textContent;
}

afterEach(() => vi.unstubAllGlobals());

describe('opening Highlights & notes', () => {
	it('lists the PDF as it is in memory and exports against that version', async () => {
		const listed = [entry('red', 'not saved yet', 1), entry('blue', 'saved earlier', 2)];
		const { app, modal, onExportSelection, readSnapshot } = setup([]);
		scan.highlights.mockResolvedValueOnce(listed);
		await modal.onOpen();
		expect(readSnapshot).toHaveBeenCalledOnce();
		expect(app.vault.readBinary).not.toHaveBeenCalled();
		expect(rows(modal.contentEl).map((row) => row.textContent)).toEqual(['not saved yetp. 1', 'saved earlierp. 2']);
		filterButton(modal.contentEl, 'red').click();
		button(modal.contentEl, 'Export annotations').click();
		expect(onExportSelection).toHaveBeenCalledExactlyOnceWith([listed[0]], 'memory-fingerprint');
	});

	it('says why when the PDF cannot be read', async () => {
		const { modal, readSnapshot } = setup([]);
		readSnapshot.mockRejectedValueOnce(new Error('The file is locked.'));
		await modal.onOpen();
		expect(modal.contentEl.textContent).toContain('The file is locked.');
	});
});

describe('Highlights & notes color filtering', () => {
	it('keeps exactly two bulk actions, filters in reading order, and copies visible text and notes only', async () => {
		const entries = [
			entry('rgb(1, 2, 3)', 'first red', 1),
			entry('legacy-blue', 'second blue', 2, '**blue note**'),
			entry('rgb(1, 2, 3)', 'third red', 3),
		];
		const { doc, modal, app } = setup(entries);
		const clipboardWrite = vi.fn(async () => undefined);
		vi.stubGlobal('navigator', { clipboard: { writeText: clipboardWrite } });
		const red = filterButton(modal.contentEl, '#010203');
		const blue = filterButton(modal.contentEl, 'legacy-blue');
		expect(red.getAttribute('aria-label')).toContain('2 highlights');
		red.focus();
		red.click();
		blue.click();
		expect(doc.activeElement).toBe(red);
		expect(rows(modal.contentEl).map((row) => row.textContent)).toEqual(['first redp. 1', 'second blueblue notep. 2', 'third redp. 3']);
		expect(actionButtons(modal.contentEl).map((node) => node.textContent)).toEqual(['Copy annotations', 'Export annotations']);
		expect(rows(modal.contentEl).flatMap(allNodes).some((node) => node.tagName === 'input' || node.tagName === 'button')).toBe(false);

		red.click();
		expect(rows(modal.contentEl).map((row) => row.textContent)).toEqual(['second blueblue notep. 2']);
		button(modal.contentEl, 'Copy annotations').click();
		await Promise.resolve();
		expect(clipboardWrite).toHaveBeenCalledExactlyOnceWith('> second blue\n\n**blue note**');
		expect(app.vault.readBinary).not.toHaveBeenCalled();
		expect(app.fileManager.generateMarkdownLink).not.toHaveBeenCalled();
		button(modal.contentEl, 'All colors').click();
		expect(rows(modal.contentEl)).toHaveLength(3);
		expect(actionButtons(modal.contentEl).map((node) => node.textContent)).toEqual(['Copy annotations', 'Export annotations']);
	});

	it('exports only the filtered visible entries with the original fingerprint', () => {
		const entries = [entry('red', 'red quote', 1), entry('blue', 'blue quote', 2)];
		const { modal, onExportSelection, onExport } = setup(entries);
		const red = filterButton(modal.contentEl, 'red');
		red.click();
		button(modal.contentEl, 'Export annotations').click();
		expect(onExportSelection).toHaveBeenCalledExactlyOnceWith([entries[0]], 'original-snapshot-fingerprint');
		expect(onExport).not.toHaveBeenCalled();
	});

	it('combines With notes with colors and copies the remaining annotations in reading order', async () => {
		const entries = [
			entry('red', 'red quote', 1),
			entry('red', 'red with note', 2, '**red note**'),
			entry('blue', 'blue with note', 3, 'blue note'),
			entry('blue', 'blank note', 4, '  \n '),
		];
		const { modal } = setup(entries);
		const clipboardWrite = vi.fn(async () => undefined);
		vi.stubGlobal('navigator', { clipboard: { writeText: clipboardWrite } });
		const notesFilter = button(modal.contentEl, 'With notes');
		expect(notesFilter.getAttribute('aria-pressed')).toBe('false');
		notesFilter.click();
		expect(notesFilter.getAttribute('aria-pressed')).toBe('true');
		expect(rows(modal.contentEl).map((row) => row.textContent)).toEqual(['red with notered notep. 2', 'blue with noteblue notep. 3']);

		filterButton(modal.contentEl, 'blue').click();
		expect(rows(modal.contentEl).map((row) => row.textContent)).toEqual(['blue with noteblue notep. 3']);
		button(modal.contentEl, 'Copy annotations').click();
		await Promise.resolve();
		expect(clipboardWrite).toHaveBeenCalledExactlyOnceWith('> blue with note\n\nblue note');

		button(modal.contentEl, 'All colors').click();
		expect(notesFilter.getAttribute('aria-pressed')).toBe('true');
		expect(rows(modal.contentEl)).toHaveLength(2);
	});

	it('exports only annotations with notes when no color is selected', () => {
		const entries = [entry('red', 'without note', 1), entry('blue', 'with note', 2, 'my note')];
		const { modal, onExportSelection, onExport } = setup(entries);
		button(modal.contentEl, 'With notes').click();
		button(modal.contentEl, 'Export annotations').click();
		expect(onExportSelection).toHaveBeenCalledExactlyOnceWith([entries[1]], 'original-snapshot-fingerprint');
		expect(onExport).not.toHaveBeenCalled();
	});

	it('disables copy and export until the filters match an annotation', () => {
		const { modal } = setup([entry('red', 'no note', 1), entry('blue', 'with note', 2, 'my note')]);
		filterButton(modal.contentEl, 'red').click();
		const notesFilter = button(modal.contentEl, 'With notes');
		notesFilter.click();
		expect(rows(modal.contentEl)).toHaveLength(0);
		expect(actionButtons(modal.contentEl).every((action) => action.disabled)).toBe(true);
		notesFilter.click();
		expect(actionButtons(modal.contentEl).every((action) => !action.disabled)).toBe(true);
	});

	it('shows standalone notes without a quote and excludes them from highlight color filters', async () => {
		const entries = [
			entry('red', 'highlight', 1),
			{ ...entry('red', '', 2, '**standalone note**'), standaloneNote: true },
		];
		const { modal } = setup(entries);
		const clipboardWrite = vi.fn(async () => undefined);
		vi.stubGlobal('navigator', { clipboard: { writeText: clipboardWrite } });
		const red = filterButton(modal.contentEl, 'red');
		expect(red.getAttribute('aria-label')).toContain('1 highlight');
		red.click();
		expect(rows(modal.contentEl).map((row) => row.textContent)).toEqual(['highlightp. 1']);
		button(modal.contentEl, 'All colors').click();
		button(modal.contentEl, 'With notes').click();
		expect(rows(modal.contentEl).map((row) => row.textContent)).toEqual(['standalone notep. 2']);
		button(modal.contentEl, 'Copy annotations').click();
		await Promise.resolve();
		expect(clipboardWrite).toHaveBeenCalledExactlyOnceWith('**standalone note**');
	});

	it('keeps the unfiltered export path and omits bulk controls for an empty list', () => {
		const entries = [entry('red', 'first', 1), entry('blue', 'second', 2), entry('red', 'third', 3)];
		const all = setup(entries);
		button(all.modal.contentEl, 'Export annotations').click();
		expect(all.onExport).toHaveBeenCalledOnce();
		expect(all.onExportSelection).not.toHaveBeenCalled();
		const empty = setup([]);
		expect(actionButtons(empty.modal.contentEl)).toHaveLength(0);
		expect(empty.modal.contentEl.textContent).toContain('No highlights or notes in this PDF.');
	});

	it('jumps to the annotation id when goToAnnotation is available and prefers the modal window clipboard', async () => {
		const entries = [entry('red', 'target quote', 4)];
		const { doc, modal } = setup(entries);
		modal.pdfView.goToAnnotation = vi.fn();
		const popoutWriteText = vi.fn(async () => undefined);
		doc.defaultView.navigator = { clipboard: { writeText: popoutWriteText } };

		button(modal.contentEl, 'Copy annotations').click();
		await Promise.resolve();
		expect(popoutWriteText).toHaveBeenCalledExactlyOnceWith('> target quote');

		rows(modal.contentEl)[0].click();
		expect(modal.pdfView.goToAnnotation).toHaveBeenCalledExactlyOnceWith(4, '4R');
		expect(modal.pdfView.goToPage).not.toHaveBeenCalled();
	});
});

describe('finding a highlight in Highlights & notes', () => {
	const entries = [
		entry('red', 'Place illusion', 1),
		entry('blue', 'Plausibility', 3, 'compare with place illusion'),
		entry('red', 'Embodiment', 6),
	];
	const texts = (modal: any) => rows(modal.contentEl).map((row) => row.textContent);

	it('searches quotes and notes together with the filters, and exports only what is left', () => {
		const { modal, onExport, onExportSelection } = setup(entries);
		expect(status(modal)).toBe('3 annotations');
		type(modal, 'illusion');
		expect(texts(modal)).toEqual(['Place illusionp. 1', 'Plausibilitycompare with place illusionp. 3']);
		expect(status(modal)).toBe('2 of 3 annotations');
		filterButton(modal.contentEl, 'red').click();
		expect(texts(modal)).toEqual(['Place illusionp. 1']);
		button(modal.contentEl, 'Export annotations').click();
		expect(onExportSelection).toHaveBeenCalledExactlyOnceWith([entries[0]], 'original-snapshot-fingerprint');
		expect(onExport).not.toHaveBeenCalled();
	});

	it('says when nothing matches and brings everything back when the search is cleared', () => {
		const { modal } = setup(entries);
		type(modal, 'zzz');
		expect(rows(modal.contentEl)).toHaveLength(0);
		const message = allNodes(modal.contentEl).find((node) => node.textContent === 'No highlights or notes match.');
		expect(message.hidden).toBe(false);
		expect(press(modal, 'Enter')).toBe(false);
		expect(press(modal, 'ArrowDown')).toBe(false);
		type(modal, '');
		expect(rows(modal.contentEl)).toHaveLength(3);
		expect(message.hidden).toBe(true);
	});

	it.each([[1, 'Place illusionp. 1'], [2, 'Plausibilitycompare with place illusionp. 3'], [9, 'Embodimentp. 6']])(
		'opens near page %i, the page being read', (page, expected) => {
			const { doc, modal } = setup(entries, page);
			expect(selectedRow(modal)).toBe(expected);
			expect(doc.scrolledTo.textContent).toBe(expected);
		},
	);

	it('keeps the rows it has already built, so typing stays quick in a very long list', () => {
		const { modal } = setup(entries);
		const [, plausibility] = rows(modal.contentEl);
		type(modal, 'plausibility');
		expect(rows(modal.contentEl)).toEqual([plausibility]);
		expect(selectedRow(modal)).toBe(plausibility.textContent);
		type(modal, '');
		expect(rows(modal.contentEl)[1]).toBe(plausibility);
		expect(rows(modal.contentEl).filter((row) => row.getAttribute('aria-selected') === 'true')).toHaveLength(1);
	});

	it('starts from the first match while searching, wherever the reader is', () => {
		const { modal } = setup(entries, 6);
		type(modal, 'illusion');
		expect(selectedRow(modal)).toBe('Place illusionp. 1');
	});

	it('moves with the arrow keys, stops at the ends, and opens the chosen row with Enter', () => {
		const { modal } = setup(entries);
		modal.pdfView.goToAnnotation = vi.fn();
		press(modal, 'ArrowUp');
		expect(selectedRow(modal)).toBe('Place illusionp. 1');
		for (let i = 0; i < 5; i++) press(modal, 'ArrowDown');
		expect(selectedRow(modal)).toBe('Embodimentp. 6');
		press(modal, 'ArrowUp');
		expect(search(modal).getAttribute('aria-activedescendant')).toBe(rows(modal.contentEl)[1].id);
		press(modal, 'Enter');
		expect(modal.pdfView.goToAnnotation).toHaveBeenCalledExactlyOnceWith(3, '3R');
		expect(modal.closed).toBe(true);
	});

	it('leaves Enter to a focused button', () => {
		const { modal } = setup(entries);
		expect(press(modal, 'Enter', { tagName: 'BUTTON' })).toBeUndefined();
		expect(modal.closed).toBe(false);
	});

	it('is ready for typing, except on phones and tablets, where that would open the keyboard', () => {
		const desktop = setup(entries);
		expect(desktop.doc.activeElement).toBe(search(desktop.modal));
		(Platform as { isMobile: boolean }).isMobile = true;
		try {
			expect(setup(entries).doc.activeElement).toBeNull();
		} finally {
			(Platform as { isMobile: boolean }).isMobile = false;
		}
	});

	it('names colors as the palette does, and shows the code of a color from another reader', () => {
		const { modal } = setup([entry('rgb(255, 255, 0)', 'a', 1), entry('rgb(255, 255, 0)', 'b', 2), entry('rgb(1, 2, 3)', 'c', 3)]);
		expect(filterButton(modal.contentEl, 'Yellow').getAttribute('aria-label')).toBe('Yellow: 2 highlights');
		expect(filterButton(modal.contentEl, '#010203').getAttribute('aria-label')).toBe('#010203: 1 highlight');
	});

	it('ignores a click that ends a text selection inside the list, not one left over in the PDF', () => {
		const { doc, modal } = setup(entries);
		const row = rows(modal.contentEl)[0];
		const selection = { isCollapsed: false, anchorNode: row };
		doc.defaultView.getSelection = () => selection;
		row.click();
		expect(modal.closed).toBe(false);
		selection.anchorNode = doc.body;
		row.click();
		expect(modal.closed).toBe(true);
	});
});

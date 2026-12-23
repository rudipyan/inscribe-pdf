import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => {
	class Base {}
	return { Plugin: Base, Modal: Base, FileView: Base, PluginSettingTab: Base, Setting: Base,
		Component: Base, Scope: Base, TFile: Base, Notice: vi.fn(), Platform: {}, setIcon: vi.fn(), setTooltip: vi.fn() };
});
vi.mock('../src/ui/icon-popup', () => ({ showNoteEditorPopup: vi.fn() }));

import { Notice } from 'obsidian';
import StudyPdf from '../src/main';
import { showNoteEditorPopup } from '../src/ui/icon-popup';

const doc = {} as Document;

function openNote(plugin: any, hasUnsavedText = true) {
	const inside = { nodeType: 1 };
	const textarea = { focus: vi.fn() };
	const note = {
		hasUnsavedText, hide: vi.fn(), reposition: vi.fn(),
		el: { ownerDocument: doc, contains: (node: unknown) => node === inside, querySelector: () => textarea },
	};
	vi.mocked(showNoteEditorPopup).mockReturnValueOnce(note as never);
	plugin.openPdfNoteEditor(doc, { x: 0, y: 0 }, '', async () => true);
	return { note, inside, textarea, options: vi.mocked(showNoteEditorPopup).mock.lastCall![3] };
}
const openMenu = (plugin: any) => (plugin.activePopup = { hide: vi.fn(), el: { contains: () => false } });

beforeEach(() => vi.clearAllMocks());

describe('a note with unsaved text', () => {
	it('stays open when the user clicks elsewhere, while menus open and close beside it', () => {
		const plugin = new StudyPdf() as any;
		const { note, inside } = openNote(plugin);
		plugin.hideActiveMenu();
		expect(note.hide).not.toHaveBeenCalled();
		const menu = openMenu(plugin);
		expect(plugin.isInsideActivePopup(inside)).toBe(true);
		plugin.hideActiveMenu();
		expect(menu.hide).toHaveBeenCalledOnce();
		expect(note.hide).not.toHaveBeenCalled();
	});

	it('closes like any menu when nothing was changed', () => {
		const plugin = new StudyPdf() as any;
		const { note, inside } = openNote(plugin, false);
		plugin.hideActiveMenu();
		expect(note.hide).toHaveBeenCalledOnce();
		expect(plugin.isInsideActivePopup(inside)).toBe(false);
	});

	it.each(['onCancel', 'onSaved'] as const)('closes on %s, before or after a click elsewhere', (action) => {
		for (const clickedElsewhere of [false, true]) {
			const plugin = new StudyPdf() as any;
			const { note, inside, options } = openNote(plugin);
			if (clickedElsewhere) plugin.hideActiveMenu();
			options[action]!();
			expect(note.hide).toHaveBeenCalledOnce();
			expect(plugin.isInsideActivePopup(inside)).toBe(false);
			openNote(plugin);
			expect(Notice).not.toHaveBeenCalled();
		}
	});

	it('is not replaced by a second note', () => {
		const plugin = new StudyPdf() as any;
		const { note, textarea } = openNote(plugin);
		plugin.openPdfNoteEditor(doc, { x: 5, y: 5 }, 'another', async () => true);
		expect(showNoteEditorPopup).toHaveBeenCalledOnce();
		expect(note.hide).not.toHaveBeenCalled();
		expect(textarea.focus).toHaveBeenCalledOnce();
		expect(Notice).toHaveBeenCalledExactlyOnceWith('Save or cancel the open note first.');
	});

	it('becomes the open popup again when the user goes back to it', () => {
		const plugin = new StudyPdf() as any;
		const { note, options } = openNote(plugin);
		plugin.hideActiveMenu();
		const menu = openMenu(plugin);
		options.onFocus!();
		expect(menu.hide).toHaveBeenCalledOnce();
		expect(plugin.activePopup).toBe(note);
		note.hasUnsavedText = false;
		plugin.hideActiveMenu();
		expect(note.hide).toHaveBeenCalledOnce();
	});

	it('can be saved after its PDF was closed, but not after the file is gone', async () => {
		const plugin = new StudyPdf() as any;
		plugin.isCapturedPdfCurrent = () => false;
		plugin.isCapturedPdfFileCurrent = () => true;
		plugin.pdfSessions = { mutate: vi.fn(async () => ({ changed: false })) };
		const file = { path: 'article.pdf' };
		await expect(plugin.performSetNoteForTarget({ file }, { objectNumber: 7 }, 'kept')).resolves.toBe(true);
		expect(plugin.pdfSessions.mutate).toHaveBeenCalledExactlyOnceWith(file, { kind: 'set-note', target: { objectNumber: 7 }, note: 'kept' });
		plugin.isCapturedPdfFileCurrent = () => false;
		await expect(plugin.performSetNoteForTarget({ file }, { objectNumber: 7 }, 'kept')).resolves.toBe(false);
		expect(plugin.pdfSessions.mutate).toHaveBeenCalledOnce();
	});
});

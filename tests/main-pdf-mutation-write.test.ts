import { PDFDocument } from '@cantoo/pdf-lib';
import { describe, expect, it, vi } from 'vitest';

const internals = vi.hoisted(() => ({ views: [] as any[] }));

vi.mock('obsidian', () => {
	class Base {}
	return {
		Plugin: Base, Component: Base, Modal: Base, FileView: Base, PluginSettingTab: Base, Setting: Base,
		Scope: Base, TFile: Base, Notice: vi.fn(), Platform: {}, setIcon: vi.fn(), setTooltip: vi.fn(),
	};
});
vi.mock('../src/obsidian-pdf-internals', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../src/obsidian-pdf-internals')>();
	return { ...actual, getAllPdfViews: () => internals.views };
});

import StudyPdf from '../src/main';
import { wholePdf } from '../src/saved-pdf';

function setup(duringPrepare?: () => void) {
	const plugin = new StudyPdf() as any;
	const file = { path: 'article.pdf', stat: { mtime: 1, size: 1 } };
	const token = { generation: 1, writeId: 1 };
	let stored = new Uint8Array([1]);
	const preview = { dispose: vi.fn() };
	const view = {
		file,
		containerEl: {} as HTMLElement,
		previewPdfUpdate: vi.fn(() => preview),
		prepareInPlacePdfWrite: vi.fn(async () => { duringPrepare?.(); return token; }),
		cancelInPlacePdfWrite: vi.fn(),
		refreshAnnotationsInPlace: vi.fn(async () => 'refreshed'),
	};
	const modifyBinary = vi.fn(async (_file: typeof file, bytes: ArrayBuffer) => { stored = new Uint8Array(bytes); });
	const readBinary = vi.fn(async () => stored.slice().buffer);
	plugin.app = {
		vault: {
			readBinary,
			modifyBinary,
			getAbstractFileByPath: () => file,
		},
	};
	plugin.assertCapturedPdfCurrent = vi.fn();
	plugin.isCapturedPdfFileCurrent = vi.fn(() => true);
	plugin.isCapturedPdfCurrent = vi.fn(() => true);
	plugin.refreshAnnotationToolbars = vi.fn();
	plugin.invalidateHighlightIndex = vi.fn();
	plugin.pdfRevisionKey = vi.fn(() => 'article.pdf:1:1');
	internals.views = [view];
	return {
		plugin,
		file,
		view,
		token,
		preview,
		readBinary,
		modifyBinary,
		stored: () => stored,
		externalWrite: (bytes: number[]) => { stored = new Uint8Array(bytes); },
		capture: { file, path: file.path, pdfView: view },
	};
}

describe('PDF mutation final byte check', () => {
	it('rejects an edit made while in-place preparation is pending and disposes the prepared token', async () => {
		const f = setup();
		f.view.prepareInPlacePdfWrite.mockImplementation(async () => {
			f.externalWrite([9]);
			return f.token;
		});

		await expect(f.plugin.mutateCapturedPdf(f.capture, [0], async () => ({ bytes: new Uint8Array([2]), value: 1 })))
			.rejects.toThrow(/PDF changed since this operation began/);

		expect(f.readBinary).toHaveBeenCalledTimes(3);
		expect(f.stored()).toEqual(new Uint8Array([9]));
		expect(f.modifyBinary).not.toHaveBeenCalled();
		expect(f.view.cancelInPlacePdfWrite).toHaveBeenCalledExactlyOnceWith(f.token);
		expect(f.preview.dispose).toHaveBeenCalledOnce();
		expect(f.plugin.refreshAnnotationToolbars).toHaveBeenCalledOnce();
	});

	it('writes the prepared output when the source bytes remain current', async () => {
		const f = setup();

		await expect(f.plugin.mutateCapturedPdf(f.capture, [0], async () => ({ bytes: new Uint8Array([2]), value: 1 })))
			.resolves.toMatchObject({ changed: true, value: 1 });

		expect(f.readBinary).toHaveBeenCalledTimes(3);
		expect(f.stored()).toEqual(new Uint8Array([2]));
		expect(f.modifyBinary).toHaveBeenCalledOnce();
		expect(f.view.prepareInPlacePdfWrite).toHaveBeenCalledOnce();
		expect(f.view.refreshAnnotationsInPlace).toHaveBeenCalledOnce();
		expect(f.view.cancelInPlacePdfWrite).not.toHaveBeenCalled();
		expect(f.preview.dispose).toHaveBeenCalledOnce();
	});

	it('does not prepare or write when the transform produces unchanged bytes', async () => {
		const f = setup();

		await expect(f.plugin.mutateCapturedPdf(f.capture, [0], async (bytes: Uint8Array) => ({ bytes, value: 0 })))
			.resolves.toMatchObject({ changed: false, value: 0 });

		expect(f.readBinary).toHaveBeenCalledOnce();
		expect(f.view.prepareInPlacePdfWrite).not.toHaveBeenCalled();
		expect(f.modifyBinary).not.toHaveBeenCalled();
	});
});

describe('session disk writes', () => {
	const SAVED = wholePdf(1, 'verified');

	function context() {
		return {
			saved: SAVED, pagesToRefresh: [], canvasRevisions: new Map<number, number>(), flushRevision: 1, alreadyVisuallyRefreshed: true,
			isRevisionCurrent: () => true, isDiskStatCurrent: vi.fn(() => true), markOwnWriteStarted: vi.fn(),
		};
	}

	it('writes canonical bytes and acknowledges an overlay-only flush without opening PDF.js', async () => {
		const f = setup();
		const acknowledge = vi.fn(() => true);
		Object.assign(f.view, { acknowledgeInPlacePdfWrite: acknowledge });
		const write = context();
		await f.plugin.writeSessionBytesToDisk(f.file, new Uint8Array([2]), write);
		const mtime = write.markOwnWriteStarted.mock.calls[0]?.[0];
		expect(f.modifyBinary).toHaveBeenCalledExactlyOnceWith(f.file, expect.any(ArrayBuffer), { mtime });
		expect(f.view.prepareInPlacePdfWrite).toHaveBeenCalledWith(SAVED, undefined, mtime);
		expect(acknowledge).toHaveBeenCalledExactlyOnceWith(f.token);
		expect(f.view.refreshAnnotationsInPlace).not.toHaveBeenCalled();
		expect(f.readBinary).not.toHaveBeenCalled();
	});

	it('adds only the new part when the session asks for an append', async () => {
		const f = setup();
		Object.assign(f.view, { acknowledgeInPlacePdfWrite: () => true });
		const appendBinary = vi.fn(async () => {});
		f.plugin.app.vault.appendBinary = appendBinary;
		const write = context();
		await f.plugin.writeSessionBytesToDisk(f.file, new Uint8Array([2, 3]), write, true);
		const mtime = write.markOwnWriteStarted.mock.calls[0]?.[0];
		expect(appendBinary).toHaveBeenCalledExactlyOnceWith(f.file, new Uint8Array([2, 3]).buffer, { mtime });
		expect(f.modifyBinary).not.toHaveBeenCalled();
	});

	it.each([[true, 'adds'], [false, 'writes the whole PDF']])('with append support %s, a session %s', async (supported) => {
		const f = setup();
		const adapter = { stat: vi.fn(async () => f.file.stat) };
		Object.assign(f.plugin.app, { workspace: { getLeavesOfType: () => [] } });
		Object.assign(f.plugin.app.vault, { adapter }, supported ? { appendBinary: vi.fn() } : {});
		const written: boolean[] = [];
		f.plugin.writeSessionBytesToDisk = vi.fn(async (_file, bytes: Uint8Array, _context, append = false) => {
			written.push(append);
			f.externalWrite(append ? [...f.stored(), ...bytes] : [...bytes]);
			f.file.stat.size = f.stored().byteLength;
		});
		const doc = await PDFDocument.create();
		doc.addPage([400, 300]);
		f.externalWrite([...await doc.save()]);
		f.file.stat.size = f.stored().byteLength;
		const sessions = f.plugin.createSessionManager();
		await sessions.mutate(f.file, { kind: 'add-page-note', pageIndex: 0, point: { x: 50, y: 50 }, note: 'note' });
		await sessions.flushNow(f.file.path);
		expect(written).toEqual([supported]);
		expect(adapter.stat).toHaveBeenCalledTimes(supported ? 1 : 0);
	});

	it('passes only the view projection to PDF.js on a baked-highlight refresh', async () => {
		const f = setup();
		const visualBytes = new Uint8Array([3]);
		await f.plugin.writeSessionBytesToDisk(f.file, new Uint8Array([2]), {
			...context(), pagesToRefresh: [0], canvasRevisions: new Map([[0, 1]]), alreadyVisuallyRefreshed: false, visualBytes,
		});
		expect(f.stored()).toEqual(new Uint8Array([2]));
		expect(f.view.refreshAnnotationsInPlace).toHaveBeenCalledExactlyOnceWith(visualBytes, [0], f.token);
	});

	it('refreshes a second pane for a baked page already repainted in the first pane', async () => {
		const f = setup();
		const second = { ...f.view, containerEl: {} as HTMLElement, refreshAnnotationsInPlace: vi.fn(async () => 'refreshed') };
		const document = {};
		const acknowledge = vi.fn(() => true);
		Object.assign(f.view, { getRenderDocumentIdentity: () => document, acknowledgeInPlacePdfWrite: acknowledge });
		Object.assign(second, { acknowledgeInPlacePdfWrite: vi.fn(() => true) });
		f.plugin.pendingHighlightOverlays.set(f.view.containerEl, {
			file: f.file, document, canvasRevisions: new Map([[0, 1]]), overlay: { sync: vi.fn() },
		});
		internals.views.push(second);
		const visualBytes = new Uint8Array([3]);
		await f.plugin.writeSessionBytesToDisk(f.file, new Uint8Array([2]), {
			...context(), canvasRevisions: new Map([[0, 1]]), visualBytes,
		});
		expect(acknowledge).toHaveBeenCalledWith(f.token);
		expect(f.view.refreshAnnotationsInPlace).not.toHaveBeenCalled();
		expect(second.refreshAnnotationsInPlace).toHaveBeenCalledExactlyOnceWith(visualBytes, [0], f.token);
	});

	it('keeps new overlays off a stale canvas and catches up after an in-flight projection', async () => {
		const f = setup();
		const document = {};
		const desired = new Map([[0, 1]]);
		const initial = { refKey: '1:0', pageIndex: 0 };
		const replacement = { refKey: '2:0', pageIndex: 0 };
		const newer = { refKey: '3:0', pageIndex: 0 };
		let entries = [replacement];
		const paint = vi.fn();
		let release!: (status: 'refreshed') => void;
		const refresh = vi.fn(async () => 'refreshed');
		refresh.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
		Object.assign(f.view, { getRenderDocumentIdentity: () => document, refreshViewFromMemoryBytes: refresh });
		f.plugin.pdfSessions = {
			getPendingOverlays: () => entries,
			hasViewProjection: () => true,
			getCanvasRevisions: () => desired,
			getViewProjection: async () => ({
				bytes: new Uint8Array([desired.get(0)!]), pages: [0], canvasRevisions: new Map(desired),
				isDiskCurrent: () => true,
			}),
		};
		f.plugin.pendingHighlightOverlays.set(f.view.containerEl, {
			file: f.file, document, canvasRevisions: new Map(), overlay: { sync: paint }, entries: [initial],
		});

		f.plugin.syncPendingHighlightOverlays([f.view], false);
		await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
		expect(paint).toHaveBeenLastCalledWith([initial]);
		desired.set(0, 2);
		entries = [newer];
		f.plugin.syncPendingHighlightOverlays([f.view], false);
		expect(refresh).toHaveBeenCalledOnce();
		release('refreshed');
		await vi.waitFor(() => expect(paint).toHaveBeenLastCalledWith([newer]));
		expect(refresh.mock.calls).toHaveLength(2);
		expect(paint).not.toHaveBeenCalledWith([replacement]);
	});

	it('reprojects overlay-only changes when the native document reloads during projection', async () => {
		const f = setup();
		let document = {};
		const initial = { refKey: '1:0', pageIndex: 0 };
		const newer = { refKey: '2:0', pageIndex: 0 };
		const paint = vi.fn();
		let release!: () => void;
		const projection = { bytes: new Uint8Array([1]), pages: [0], canvasRevisions: new Map(), isDiskCurrent: () => true };
		const getProjection = vi.fn(async () => projection);
		getProjection.mockImplementationOnce(async () => {
			await new Promise<void>((resolve) => { release = resolve; });
			return projection;
		});
		const refresh = vi.fn(async () => 'refreshed');
		Object.assign(f.view, { getRenderDocumentIdentity: () => document, refreshViewFromMemoryBytes: refresh });
		f.plugin.pdfSessions = {
			getPendingOverlays: () => [initial, newer],
			hasViewProjection: () => true,
			getCanvasRevisions: () => new Map(),
			getViewProjection: getProjection,
		};
		f.plugin.pendingHighlightOverlays.set(f.view.containerEl, {
			file: f.file, document: {}, canvasRevisions: new Map(), overlay: { sync: paint }, entries: [],
		});
		f.plugin.syncPendingHighlightOverlays([f.view], false);
		document = {};
		release();
		await vi.waitFor(() => expect(paint).toHaveBeenLastCalledWith([initial, newer]));
		expect(getProjection).toHaveBeenCalledTimes(2);
		expect(refresh).toHaveBeenCalledOnce();
	});

	it('does not overwrite a file that changed while arming the reload guard', async () => {
		const f = setup();
		const write = context();
		write.isDiskStatCurrent.mockReturnValueOnce(false);
		await expect(f.plugin.writeSessionBytesToDisk(f.file, new Uint8Array([2]), write)).rejects.toThrow(/changed/);
		expect(f.modifyBinary).not.toHaveBeenCalled();
		expect(f.view.cancelInPlacePdfWrite).toHaveBeenCalledWith(f.token);
	});
});

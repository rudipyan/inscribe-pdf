import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, PDFName, PDFArray } from '@cantoo/pdf-lib';
import {
	buildHighlightIndex,
	detectIncrementalMode,
	loadPdfDocForSession,
	verifyIncrementalTail,
	type AddHighlightOptions,
} from '../src/annotate';
import { PdfDiskChangedBeforeWriteError, PdfSessionManager, type PdfSaveStatus, type SessionFileLike } from '../src/pdf-working-session';
import { fingerprintPdfBytes } from '../src/pdf-in-place';
import { loadPdfjsDoc, makeFixturePdfBytes } from './helpers/pdf-fixture';

const YELLOW = { r: 1, g: 1, b: 0 };
const BLUE = { r: 0, g: 0.5, b: 1 };
const GREEN = { r: 0, g: 1, b: 0 };

function makeHighlight(pageIndex: number, y: number, color = YELLOW, quote = 'sample'): AddHighlightOptions {
	return {
		pageIndex,
		quadPoints: [40, y + 12, 160, y + 12, 40, y, 160, y],
		box: { left: 40, bottom: y, right: 160, top: y + 12 },
		color,
		quote,
	};
}

function createHarness(initialBytes: Uint8Array, options?: { debounceMs?: number; maxWaitMs?: number }) {
	let diskBytes = new Uint8Array(initialBytes);
	const file: SessionFileLike = { path: 'papers/test.pdf', stat: { mtime: 100, size: diskBytes.byteLength } };
	let current = true;
	const writes: Uint8Array[] = [];
	const conflicts: string[] = [];
	const recover = vi.fn(async (_file: SessionFileLike, _bytes: Uint8Array) => 'recovery.pdf');
	const visualSyncs: { flushRevision: number; pages: number[] }[] = [];
	const dropped: string[] = [];
	const historyEvents: string[] = [];
	const saveStatuses: PdfSaveStatus[] = [];

	const readBinary = vi.fn(async () => new Uint8Array(diskBytes));
	const writeBinary = vi.fn(async (_f: SessionFileLike, bytes: Uint8Array) => {
		writes.push(new Uint8Array(bytes));
		diskBytes = new Uint8Array(bytes);
		file.stat.mtime += 10;
		file.stat.size = diskBytes.byteLength;
	});

	let manager!: PdfSessionManager<SessionFileLike>;
	manager = new PdfSessionManager(
		{
			readBinary,
			writeBinary,
			isFileCurrent: (_file, path) => current && path === file.path,
			writeConflictCopy: recover,
			onExternalConflict: (_f, _path, reason) => { conflicts.push(reason); },
			onHistoryChanged: (_f, path) => { historyEvents.push(path); },
			onSaveStatusChanged: (_f, path) => { saveStatuses.push(manager.getSaveStatus(path).status); },
			onSessionDropped: (_f, path) => { dropped.push(path); },
			onVisualSynced: (_f, _path, flushRevision, pages) => { visualSyncs.push({ flushRevision, pages }); },
		},
		options ?? { debounceMs: 40, maxWaitMs: 200 },
	);

	return {
		file,
		manager,
		readBinary,
		writeBinary,
		writes,
		conflicts,
		recover,
		visualSyncs,
		dropped,
		historyEvents,
		saveStatuses,
		diskBytes: () => diskBytes,
		setDiskBytes: (bytes: Uint8Array) => {
			diskBytes = new Uint8Array(bytes);
			file.stat.mtime += 50;
			file.stat.size = diskBytes.byteLength;
		},
		setCurrent: (val: boolean) => { current = val; },
	};
}

describe('PdfSessionManager incremental saves, batching, conflicts, and undo/redo', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('detects classic-xref and xref-stream incremental modes and round-trips through pdf-lib and pdf.js', async () => {
		const classicDoc = await PDFDocument.create();
		classicDoc.addPage([400, 300]);
		const classicBytes = await classicDoc.save({ useObjectStreams: false });
		const classicLoaded = await loadPdfDocForSession(classicBytes);
		expect(classicLoaded.incrementalMode).toBe('classic-xref');

		const streamDoc = await PDFDocument.create();
		streamDoc.addPage([400, 300]);
		const streamBytes = await streamDoc.save({ useObjectStreams: true });
		const streamLoaded = await loadPdfDocForSession(streamBytes);
		expect(streamLoaded.incrementalMode).toBe('xref-stream');

		for (const baseBytes of [classicBytes, streamBytes]) {
			const h = createHarness(baseBytes, { debounceMs: 20, maxWaitMs: 100 });
			await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 200)] });
			await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 160, BLUE)] });
			await h.manager.flushNow(h.file.path);

			expect(h.writes).toHaveLength(1);
			// Incremental update appends a small tail rather than rewriting a growing whole file
			expect(h.diskBytes().subarray(0, baseBytes.byteLength)).toEqual(baseBytes);

			const reloaded = await PDFDocument.load(h.diskBytes());
			expect(reloaded.getPageCount()).toBe(1);
			expect(reloaded.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size()).toBe(2);

			const pj = await loadPdfjsDoc(h.diskBytes());
			const annots = await (await pj.getPage(1)).getAnnotations();
			expect(annots.filter((a: { subtype?: string }) => a.subtype === 'Highlight')).toHaveLength(2);
			h.manager.disposeAll();
		}
	});

	it('upgrades encrypted (empty-password) PDFs cleanly while preserving undo/redo across flushes', async () => {
		const doc = await PDFDocument.create();
		doc.addPage([400, 300]);
		await doc.encrypt({ userPassword: '', ownerPassword: 'owner', permissions: { printing: 'highResolution' } });
		const encryptedBytes = await doc.save({ useObjectStreams: false });

		const loaded = await loadPdfDocForSession(encryptedBytes);
		expect(loaded.incrementalMode).toBe('full-rewrite');
		expect(detectIncrementalMode(encryptedBytes, loaded.pdfDoc, true)).toBe('full-rewrite');

		const h = createHarness(encryptedBytes, { debounceMs: 20, maxWaitMs: 100 });
		const initialDraw = await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 200)] });
		await h.manager.flushNow(h.file.path);
		expect(h.writes).toHaveLength(1);
		expect(h.manager.historyStatus(h.file, h.file.path)).toEqual({ canUndo: true, canRedo: false });

		const afterFirstFlush = h.diskBytes();
		const reloadedFirst = await loadPdfDocForSession(afterFirstFlush);
		expect(reloadedFirst.incrementalMode).toBe('classic-xref');

		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 150, BLUE)] });
		await h.manager.flushNow(h.file.path);
		expect(h.writes).toHaveLength(2);
		// Incremental classic-xref update grows only by a small tail rather than a full rewrite.
		expect(Math.abs(h.diskBytes().byteLength - afterFirstFlush.byteLength)).toBeLessThan(8192);
		expect(h.manager.historyStatus(h.file, h.file.path)).toEqual({ canUndo: true, canRedo: false });

		// A hold started before the newer edit must never undo that edit.
		expect((await h.manager.undoOrRedo(h.file, 'undo', initialDraw.sessionFingerprint)).status).toBe('empty');
		// Undo + Redo still work after flush #1 and flush #2!
		const undoRes = await h.manager.undoOrRedo(h.file, 'undo');
		expect(undoRes.status).toBe('applied');
		expect(undoRes.highlightIndex.get(0) ?? []).toHaveLength(1);
		expect(h.manager.historyStatus(h.file, h.file.path)).toEqual({ canUndo: true, canRedo: true });

		const redoRes = await h.manager.undoOrRedo(h.file, 'redo');
		expect(redoRes.status).toBe('applied');
		expect(redoRes.highlightIndex.get(0) ?? []).toHaveLength(2);
		await h.manager.flushNow(h.file.path);

		const pj = await loadPdfjsDoc(h.diskBytes());
		const annots = await (await pj.getPage(1)).getAnnotations();
		expect(annots.filter((a: { subtype?: string }) => a.subtype === 'Highlight')).toHaveLength(2);
		h.manager.disposeAll();
	});

	it('rejects malformed or truncated incremental tails in verifyIncrementalTail', () => {
		const base = new Uint8Array([1, 2, 3, 4]);
		const bad = new Uint8Array([1, 2, 3, 4, 65, 66, 67]);
		expect(() => verifyIncrementalTail(base, bad, 'classic-xref', 10)).toThrow(/missing a valid startxref/);
		const wrongPrev = new TextEncoder().encode('1234xref\n0 1\ntrailer << /Size 1 /Prev 99 >>\nstartxref\n4\n%%EOF\n');
		expect(() => verifyIncrementalTail(base, wrongPrev, 'classic-xref', 10)).toThrow(/expected \/Prev/);
	});

	it('batches rapid edits into a single disk write and keeps pending overlays up to date', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const h = createHarness(baseBytes, { debounceMs: 50, maxWaitMs: 500 });

		// Warm session first
		await h.manager.getHighlightIndex(h.file);

		// 5 rapid highlights + recolor on pending highlight + note
		const r1 = await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		expect(r1.visualMode).toBe('overlay-only');
		expect(r1.pendingOverlays).toHaveLength(1);

		const firstTarget = r1.highlightIndex.get(0)![0]!.target!;
		const r2 = await h.manager.mutate(h.file, { kind: 'recolor', target: firstTarget, color: BLUE });
		// Pending highlight recolored purely in overlay without PDF.js canvas redraw!
		expect(r2.visualMode).toBe('overlay-only');
		expect(r2.pendingOverlays[0]!.colorCss).toBe('rgb(0, 128, 255)');

		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 180, GREEN)] });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 140)] });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 100)] });

		// Not written to disk yet before debounce
		expect(h.writeBinary).not.toHaveBeenCalled();

		// Wait for debounce to fire once
		await new Promise((resolve) => setTimeout(resolve, 120));
		expect(h.writeBinary).toHaveBeenCalledTimes(1);
		expect(h.manager.isDirty(h.file.path)).toBe(false);
		expect(h.manager.getPendingOverlays(h.file.path)).toHaveLength(4);
		expect(h.readBinary).toHaveBeenCalledOnce();
		expect(h.writeBinary.mock.calls[0]![2]).toMatchObject({ alreadyVisuallyRefreshed: true, pagesToRefresh: [] });

		const pj = await loadPdfjsDoc(h.diskBytes());
		const annots = await (await pj.getPage(1)).getAnnotations();
		expect(annots.filter((a: { subtype?: string }) => a.subtype === 'Highlight')).toHaveLength(4);
		h.manager.disposeAll();
	});

	it('allows non-blocking edits while a disk flush is in flight and preserves newer overlays', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const h = createHarness(baseBytes, { debounceMs: 25, maxWaitMs: 200 });

		let releaseWrite!: () => void;
		let writeStarted!: () => void;
		const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
		const startedPromise = new Promise<void>((resolve) => { writeStarted = resolve; });
		const origImpl = h.writeBinary.getMockImplementation()!;
		let firstWriteRevisionCurrent: boolean | null = null;
		h.writeBinary.mockImplementationOnce(async (f, bytes, ctx) => {
			writeStarted();
			await writeGate;
			firstWriteRevisionCurrent = ctx.isRevisionCurrent();
			await origImpl(f, bytes, ctx);
		});

		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		const flushPromise = h.manager.flushNow(h.file.path);
		await startedPromise;

		// Edit #2 arrives WHILE write #1 is blocked on disk I/O — must resolve immediately!
		const r2 = await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 150, BLUE)] });
		expect(r2.revision).toBe(2);
		expect(r2.pendingOverlays).toHaveLength(2);

		releaseWrite();
		await flushPromise;

		// Write #1 saw a newer revision mid-flight, so stale write #1 did not clear overlays.
		expect(firstWriteRevisionCurrent).toBe(false);
		expect(h.visualSyncs).toEqual([]);
		expect(h.manager.getPendingOverlays(h.file.path).map((o) => o.revision)).toEqual([1, 2]);
		expect(h.manager.isDirty(h.file.path)).toBe(true);

		// Follow-up debounce flushes revision 2 cleanly
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(h.writeBinary).toHaveBeenCalledTimes(2);
		expect(h.manager.isDirty(h.file.path)).toBe(false);
		expect(h.manager.getPendingOverlays(h.file.path)).toHaveLength(2);

		const reloaded = await PDFDocument.load(h.diskBytes());
		expect(reloaded.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size()).toBe(2);
		h.manager.disposeAll();
	});

	it('aborts flush without overwriting when external iCloud/iPad changes occurred on disk', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const h = createHarness(baseBytes, { debounceMs: 20, maxWaitMs: 100 });

		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });

		// Simulate another device editing the PDF on disk before flush
		const externalDoc = await PDFDocument.load(baseBytes);
		externalDoc.addPage([400, 300]);
		const externalBytes = await externalDoc.save();
		h.setDiskBytes(externalBytes);

		await expect(h.manager.flushNow(h.file.path)).rejects.toThrow(/recovery\.pdf/i);

		expect(h.writeBinary).not.toHaveBeenCalled();
		expect(h.readBinary).toHaveBeenCalledTimes(2);
		expect(h.conflicts).toHaveLength(1);
		expect(h.diskBytes()).toEqual(externalBytes);
		expect(h.manager.hasSession(h.file.path)).toBe(false);
		const recovered = await PDFDocument.load(h.recover.mock.calls[0]![1]);
		expect(recovered.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size()).toBe(1);
		h.manager.disposeAll();
	});

	it('retains dirty edits when writing the conflict copy fails and recovers on retry', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		const remote = await PDFDocument.create();
		remote.addPage();
		h.setDiskBytes(await remote.save());
		h.recover.mockRejectedValueOnce(new Error('vault is full'));
		await expect(h.manager.flushNow(h.file.path)).rejects.toThrow(/vault is full/);
		expect(h.manager.isDirty(h.file.path)).toBe(true);
		expect(h.writeBinary).not.toHaveBeenCalled();
		await expect(h.manager.flushNow(h.file.path)).rejects.toThrow(/recovery\.pdf/i);
		expect(h.manager.hasSession(h.file.path)).toBe(false);
		h.manager.disposeAll();
	});

	it('reports the same recovered conflict to overlapping flush requests', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		const remote = await PDFDocument.create();
		remote.addPage();
		h.setDiskBytes(await remote.save());
		let finish!: (path: string) => void;
		h.recover.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
		const first = h.manager.flushNow(h.file.path);
		await vi.waitFor(() => expect(finish).toBeDefined());
		const requests = Promise.allSettled([first, h.manager.flushNow(h.file.path)]);
		finish('recovery.pdf');
		expect((await requests).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
		expect(h.recover).toHaveBeenCalledOnce();
		h.manager.disposeAll();
	});

	it('rechecks disk and recovers immediately if write preparation was invalidated', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		const remote = await PDFDocument.create();
		remote.addPage();
		const bytes = await remote.save();
		h.writeBinary.mockImplementationOnce(async () => {
			h.setDiskBytes(bytes);
			throw new PdfDiskChangedBeforeWriteError();
		});
		await expect(h.manager.flushNow(h.file.path)).rejects.toThrow(/recovery\.pdf/);
		expect(h.diskBytes()).toEqual(bytes);
		expect(h.writes).toHaveLength(0);
		expect(h.recover).toHaveBeenCalledOnce();
		h.manager.disposeAll();
	});

	it('checks external modify notifications even when both file statistics are unchanged', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		await h.manager.flushNow(h.file.path);
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 150)] });
		const external = h.diskBytes().slice();
		external[10] = external[10]! ^ 1;
		const mtime = h.file.stat.mtime;
		h.setDiskBytes(external);
		h.file.stat.mtime = mtime;
		h.manager.onExternalModify(h.file.path, external.byteLength);
		await expect(h.manager.flushNow(h.file.path)).rejects.toThrow(/recovery\.pdf/);
		expect(h.writes).toHaveLength(1);
		expect(h.diskBytes()).toEqual(external);
		h.manager.disposeAll();
	});

	it('recovers if a notified external update replaces the completed write during viewer refresh', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		const remote = await PDFDocument.create();
		remote.addPage();
		const external = await remote.save();
		const write = h.writeBinary.getMockImplementation()!;
		h.writeBinary.mockImplementationOnce(async (...args) => {
			args[2].markOwnWriteStarted(h.file.stat.mtime + 10);
			await write(...args);
			h.setDiskBytes(external);
			h.manager.onExternalModify(h.file.path, h.file.stat.size);
		});
		await expect(h.manager.flushNow(h.file.path)).rejects.toThrow(/recovery\.pdf/);
		expect(h.recover).toHaveBeenCalledOnce();
		expect(h.diskBytes()).toEqual(external);
		h.manager.disposeAll();
	});

	it('recovers pending edits if their source is removed', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		h.setCurrent(false);
		h.manager.onFileRemoved(h.file.path);
		await vi.waitFor(() => expect(h.manager.hasSession(h.file.path)).toBe(false));
		expect(h.writeBinary).not.toHaveBeenCalled();
		expect(h.recover).toHaveBeenCalledOnce();
		h.manager.disposeAll();
	});

	it('carries queued edits and undo history to the new path on rename', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		const oldPath = h.file.path;
		h.file.path = 'moved/article.pdf';
		h.manager.onPathRenamed(oldPath);
		expect(h.manager.hasSession(oldPath)).toBe(false);
		expect(h.manager.historyStatus(h.file, h.file.path).canUndo).toBe(true);
		await h.manager.flushAllDirty();
		const saved = await PDFDocument.load(h.diskBytes());
		expect(saved.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size()).toBe(1);
		expect(h.writes).toHaveLength(1);
		h.manager.disposeAll();
	});

	it('rechecks a renamed clean session when verification at its old path fails', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		await h.manager.flushNow(h.file.path);
		let fail!: (error: Error) => void;
		h.readBinary.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
		h.file.stat.mtime++;
		h.manager.onExternalModify(h.file.path, h.file.stat.size);
		const old = h.file.path;
		h.file.path = 'moved/article.pdf';
		h.manager.onPathRenamed(old);
		fail(new Error('old path is gone'));
		await vi.waitFor(() => expect(h.readBinary).toHaveBeenCalledTimes(3));
		expect(h.manager.historyStatus(h.file, h.file.path).canUndo).toBe(true);
		h.manager.disposeAll();
	});

	it('keeps an annotation submitted before a rename interrupts a cold open', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		let release!: (bytes: Uint8Array) => void;
		h.readBinary.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
		const annotate = h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		const old = h.file.path;
		h.file.path = 'moved/article.pdf';
		h.manager.onPathRenamed(old);
		release(h.diskBytes());
		expect((await annotate).changed).toBe(true);
		await h.manager.flushAllDirty();
		expect(h.writes).toHaveLength(1);
		h.manager.disposeAll();
	});

	it('cancels parsing when an idle warm read overlaps selection and serves a queued edit', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		let release!: (bytes: Uint8Array) => void;
		h.readBinary.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
		let idle = true;
		const warm = h.manager.warmSession(h.file, () => idle);
		const annotate = h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		idle = false;
		release(h.diskBytes());
		expect(await warm).toBe(false);
		expect((await annotate).changed).toBe(true);
		expect(h.readBinary).toHaveBeenCalledTimes(2);
		h.manager.disposeAll();
	});

	it('keeps a finished background load when reading resumes while the PDF is being parsed', async () => {
		const h = createHarness(await makeFixturePdfBytes());
		let idle = true;
		const load = PDFDocument.load.bind(PDFDocument);
		vi.spyOn(PDFDocument, 'load').mockImplementationOnce(async (...args: Parameters<typeof PDFDocument.load>) => {
			idle = false;
			return load(...args);
		});

		expect(await h.manager.warmSession(h.file, () => idle)).toBe(true);
		expect(h.manager.hasLoadedSession(h.file.path)).toBe(true);
		h.manager.disposeAll();
	});

	describe('scan snapshot', () => {
		const highlightCount = async (bytes: Uint8Array) => (await PDFDocument.load(bytes))
			.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size() ?? 0;

		it('includes unsaved highlights without touching the file', async () => {
			const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
			await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220, YELLOW, 'unsaved quote')] });
			h.readBinary.mockClear();

			const snapshot = await h.manager.getScanSnapshot(h.file);

			expect(await highlightCount(snapshot.bytes)).toBe(1);
			expect([...snapshot.storedQuotes.byAnnotationId.get(0)!.values()]).toMatchObject([{ quote: 'unsaved quote' }]);
			expect(h.readBinary).not.toHaveBeenCalled();
			expect(h.writeBinary).not.toHaveBeenCalled();
			h.manager.disposeAll();
		});

		it('identifies the same bytes a later save writes', async () => {
			const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
			await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });

			const unsaved = await h.manager.getScanSnapshot(h.file);
			await h.manager.flushNow(h.file.path);
			const saved = await h.manager.getScanSnapshot(h.file);

			const onDisk = await fingerprintPdfBytes(h.diskBytes());
			expect(unsaved.fingerprint).toBe(onDisk);
			expect(saved.fingerprint).toBe(onDisk);
			expect(await highlightCount(saved.bytes)).toBe(1);
			h.manager.disposeAll();
		});
	});

	it('rechecks a same-size iCloud edit that arrives during byte verification', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		await h.manager.flushNow(h.file.path);
		const lastOwnBytes = h.diskBytes();
		let release!: (bytes: Uint8Array) => void;
		h.readBinary.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));

		h.file.stat.mtime++;
		h.manager.onExternalModify(h.file.path, h.file.stat.size);
		await vi.waitFor(() => expect(release).toBeDefined());
		const external = new Uint8Array(lastOwnBytes);
		external[10] ^= 1;
		h.setDiskBytes(external);
		h.manager.onExternalModify(h.file.path, h.file.stat.size);
		release(lastOwnBytes);

		await vi.waitFor(() => expect(h.manager.hasSession(h.file.path)).toBe(false));
		expect(h.writeBinary).toHaveBeenCalledOnce();
		expect(h.diskBytes()).toEqual(external);
		h.manager.disposeAll();
	});

	it('keeps local edits when a metadata echo arrives during the pre-save byte check', async () => {
		const bytes = await makeFixturePdfBytes();
		const h = createHarness(bytes, { debounceMs: 5000, maxWaitMs: 10000 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		let release!: (bytes: Uint8Array) => void;
		h.readBinary.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
		h.file.stat.mtime++;
		const save = h.manager.flushNow(h.file.path);
		await vi.waitFor(() => expect(release).toBeDefined());
		h.file.stat.mtime++;
		h.manager.onExternalModify(h.file.path, h.file.stat.size);
		release(bytes);
		await save;
		expect(h.readBinary).toHaveBeenCalledTimes(3);
		expect(h.conflicts).toEqual([]);
		expect(h.writeBinary).toHaveBeenCalledOnce();
		expect(h.manager.getPendingOverlays(h.file.path)).toHaveLength(1);
		h.manager.disposeAll();
	});

	it('flushes a highlight that was still opening its session when the app started draining saves', async () => {
		const bytes = await makeFixturePdfBytes();
		const h = createHarness(bytes, { debounceMs: 5000, maxWaitMs: 10000 });
		let release!: (bytes: Uint8Array) => void;
		h.readBinary.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
		const edit = h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		const drain = h.manager.flushAllDirty();
		expect(h.writeBinary).not.toHaveBeenCalled();
		release(bytes);
		await Promise.all([edit, drain]);
		expect(h.writeBinary).toHaveBeenCalledOnce();
		expect(h.manager.isDirty(h.file.path)).toBe(false);
		h.manager.disposeAll();
	});

	it('supports O(1) object-level undo and redo across add, recolor, note, remove, and page note', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const h = createHarness(baseBytes, { debounceMs: 50, maxWaitMs: 300 });

		const rAdd = await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		const target1 = rAdd.highlightIndex.get(0)![0]!.target!;

		const rRecolor = await h.manager.mutate(h.file, { kind: 'recolor', target: target1, color: BLUE });
		expect(rRecolor.highlightIndex.get(0)![0]!.currentColor).toEqual(BLUE);

		const target2 = rRecolor.highlightIndex.get(0)![0]!.target!;
		const rNote = await h.manager.mutate(h.file, { kind: 'set-note', target: target2, note: 'important' });
		expect(rNote.highlightIndex.get(0)![0]!.note).toBe('important');

		await h.manager.mutate(h.file, { kind: 'add-page-note', pageIndex: 0, point: { x: 50, y: 50 }, note: 'sticky' });
		expect(h.manager.historyStatus(h.file, h.file.path)).toEqual({ canUndo: true, canRedo: false });

		// Undo page note -> note -> recolor -> add
		const u1 = await h.manager.undoOrRedo(h.file, 'undo');
		expect(u1.status).toBe('applied');
		const u2 = await h.manager.undoOrRedo(h.file, 'undo');
		expect(u2.highlightIndex.get(0)![0]!.note).toBeNull();
		const u3 = await h.manager.undoOrRedo(h.file, 'undo');
		expect(u3.highlightIndex.get(0)![0]!.currentColor).toEqual(YELLOW);
		const u4 = await h.manager.undoOrRedo(h.file, 'undo');
		expect(u4.highlightIndex.get(0) ?? []).toHaveLength(0);
		expect(h.manager.historyStatus(h.file, h.file.path)).toEqual({ canUndo: false, canRedo: true });

		// Redo add + recolor + note
		await h.manager.undoOrRedo(h.file, 'redo');
		await h.manager.undoOrRedo(h.file, 'redo');
		const re3 = await h.manager.undoOrRedo(h.file, 'redo');
		expect(re3.highlightIndex.get(0)![0]!.currentColor).toEqual(BLUE);
		expect(re3.highlightIndex.get(0)![0]!.note).toBe('important');

		await h.manager.flushNow(h.file.path);
		const pj = await loadPdfjsDoc(h.diskBytes());
		const annots = (await (await pj.getPage(1)).getAnnotations()).filter((a: { subtype?: string }) => a.subtype === 'Highlight');
		expect(annots).toHaveLength(1);
		expect(annots[0].contentsObj?.str).toBe('important');
		expect(Array.from(annots[0].color)).toEqual([0, 128, 255]);
		h.manager.disposeAll();
	});

	it('flushes dirty sessions when their tab closes or flushAllDirty is called, and handles external modify events', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const h = createHarness(baseBytes, { debounceMs: 5000, maxWaitMs: 10000 });

		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		// Closing tab flushes immediately without waiting 5s debounce
		await h.manager.flushClosedSessions(new Set());
		expect(h.writeBinary).toHaveBeenCalledTimes(1);
		expect(h.manager.isDirty(h.file.path)).toBe(false);

		// Own-write grace window prevents self-eviction
		expect(h.manager.onExternalModify(h.file.path)).toBe(false);
		expect(h.manager.hasSession(h.file.path)).toBe(true);

		// Another edit + flushAllDirty
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 180)] });
		await h.manager.flushAllDirty();
		expect(h.writeBinary).toHaveBeenCalledTimes(2);
		h.manager.disposeAll();
	});

	it('keeps note edits on an overlay and updates the live note after flush', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const h = createHarness(baseBytes, { debounceMs: 5000, maxWaitMs: 10000 });

		// Add pending highlight (not flushed yet) -> set note on it
		const r1 = await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		const target = r1.highlightIndex.get(0)![0]!.target!;
		const rNote = await h.manager.mutate(h.file, { kind: 'set-note', target, note: 'keep highlight visible' });
		expect(rNote.visualMode).toBe('overlay-only');
		expect(rNote.memoryBytes).toBeUndefined();
		await h.manager.flushNow(h.file.path);
		expect(h.manager.getPageNotes(h.file.path, 0)?.[0]?.note).toBe('keep highlight visible');
		expect(rNote.pendingOverlays).toHaveLength(1);

		// A canvas refresh does not bake the session highlight into its projection.
		const remaining = h.manager.confirmVisualRefresh(h.file.path, rNote.changedPageIndexes, rNote.revision);
		expect(remaining).toHaveLength(1);
		h.manager.disposeAll();
	});

	it('refreshes only baked edits and excludes live marks from the viewer copy and never the disk copy', async () => {
		const first = await makeFixturePdfBytes();
		const source = createHarness(first);
		await source.manager.mutate(source.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		await source.manager.flushNow(source.file.path);
		const h = createHarness(source.diskBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		source.manager.disposeAll();

		const firstPage = await h.manager.getHighlightIndex(h.file, 0);
		const baked = firstPage.get(0)![0]!.target!;
		const added = await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 100)] });
		const target = added.highlightIndex.get(0)!.find(({ target }) => target!.objectNumber === baked.objectNumber)!.target!;
		const recolored = await h.manager.mutate(h.file, { kind: 'recolor', target, color: BLUE });
		expect(recolored.visualMode).toBe('memory-canvas-refresh');
		const projection = await PDFDocument.load(recolored.memoryBytes!);
		expect(projection.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size()).toBe(1);
		await h.manager.flushNow(h.file.path);
		expect(h.writeBinary.mock.calls[0]![2]).toMatchObject({ alreadyVisuallyRefreshed: false, pagesToRefresh: [0] });
		const saved = await PDFDocument.load(h.diskBytes());
		expect(saved.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size()).toBe(2);
		const freshPane = await h.manager.getViewProjection(h.file.path);
		expect(freshPane?.pages).toEqual([0]);
		const reopen = await PDFDocument.load(freshPane!.bytes);
		expect(reopen.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size()).toBe(1);
		h.manager.disposeAll();
	});

	it('keeps an older baked edit in pane refresh metadata when its save was superseded', async () => {
		const doc = await PDFDocument.create();
		doc.addPage([400, 300]);
		doc.addPage([400, 300]);
		const source = createHarness(await doc.save({ useObjectStreams: false }));
		await source.manager.mutate(source.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		await source.manager.flushNow(source.file.path);
		const h = createHarness(source.diskBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		source.manager.disposeAll();
		const index = await h.manager.getHighlightIndex(h.file, 0);
		await h.manager.mutate(h.file, { kind: 'recolor', target: index.get(0)![0]!.target!, color: GREEN });
		const write = h.writeBinary.getMockImplementation()!;
		let release!: () => void;
		h.writeBinary.mockImplementationOnce(async (...args) => {
			await new Promise<void>((resolve) => { release = resolve; });
			await write(...args);
		});
		const flushing = h.manager.flushNow(h.file.path);
		await vi.waitFor(() => expect(release).toBeDefined());
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(1, 180)] });
		release();
		await flushing;
		expect((await h.manager.getViewProjection(h.file.path))?.canvasRevisions).toEqual(new Map([[0, 1]]));
		await h.manager.flushNow(h.file.path);
		expect(h.writeBinary.mock.calls[1]![2].canvasRevisions).toEqual(new Map([[0, 1]]));
		h.manager.disposeAll();
	});

	it('indexes only requested pages and reads a different page without rebuilding the first', async () => {
		const doc = await PDFDocument.load(await makeFixturePdfBytes());
		doc.addPage([400, 300]);
		const source = createHarness(await doc.save());
		await source.manager.mutate(source.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220), makeHighlight(1, 220)] });
		await source.manager.flushNow(source.file.path);
		const h = createHarness(source.diskBytes());
		const one = await h.manager.getHighlightIndex(h.file, 1);
		expect([...one.keys()]).toEqual([1]);
		const prior = one.get(1);
		const two = await h.manager.getHighlightIndex(h.file, 0);
		expect(two.get(1)).toBe(prior);
		expect(two.get(0)).toHaveLength(1);
		expect(h.readBinary).toHaveBeenCalledOnce();
		h.manager.disposeAll();
		source.manager.disposeAll();
	});

	it('evicts clean sessions respecting maxOpenSessions/maxCleanBaseBytes and mismatched stat.size on modify', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const diskMap = new Map<string, Uint8Array>();
		const files: SessionFileLike[] = ['a.pdf', 'b.pdf', 'c.pdf'].map((name) => {
			const bytes = new Uint8Array(baseBytes);
			diskMap.set(name, bytes);
			return { path: name, stat: { mtime: 10, size: bytes.byteLength } };
		});
		const mgr = new PdfSessionManager<SessionFileLike>({
			readBinary: async (f) => new Uint8Array(diskMap.get(f.path)!),
			writeBinary: async (f, bytes) => {
				diskMap.set(f.path, new Uint8Array(bytes));
				f.stat.size = bytes.byteLength;
			},
			isFileCurrent: () => true,
			onExternalConflict: () => {},
		}, { maxOpenSessions: 2, maxCleanBaseBytes: baseBytes.byteLength * 2 + 10 });

		await mgr.warmSession(files[0]!);
		await mgr.warmSession(files[1]!);
		expect(mgr.hasSession('a.pdf')).toBe(true);
		expect(mgr.hasSession('b.pdf')).toBe(true);

		// Opening c.pdf evicts oldest clean session (a.pdf)
		await mgr.warmSession(files[2]!);
		expect(mgr.hasSession('a.pdf')).toBe(false);
		expect(mgr.hasSession('c.pdf')).toBe(true);

		// Mutate + flush b.pdf so lastOwnWriteCompletedAt is fresh, then simulate different-size external sync
		await mgr.mutate(files[1]!, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		await mgr.flushNow('b.pdf');
		expect(mgr.onExternalModify('b.pdf', files[1]!.stat.size + 42)).toBe(true);
		expect(mgr.hasSession('b.pdf')).toBe(false);
		mgr.disposeAll();
	});

	it('clears and restores pending overlays on undo/redo of unbaked highlights and recolors', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const h = createHarness(baseBytes, { debounceMs: 5000, maxWaitMs: 10000 });

		const added = await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220, YELLOW)] });
		expect(added.pendingOverlays).toHaveLength(1);
		expect(added.pendingOverlays[0]!.colorCss).toBe('rgb(255, 255, 0)');

		// Recolor unbaked pending highlight -> undo recolor -> undo add -> redo add -> redo recolor
		const target = added.highlightIndex.get(0)![0]!.target!;
		const recolored = await h.manager.mutate(h.file, { kind: 'recolor', target, color: BLUE });
		expect(recolored.visualMode).toBe('overlay-only');
		expect(recolored.pendingOverlays[0]!.colorCss).toBe('rgb(0, 128, 255)');

		const undoRecolor = await h.manager.undoOrRedo(h.file, 'undo');
		expect(undoRecolor.status).toBe('applied');
		expect(undoRecolor.visualMode).toBe('overlay-only');
		expect(undoRecolor.pendingOverlays).toHaveLength(1);
		expect(undoRecolor.pendingOverlays[0]!.colorCss).toBe('rgb(255, 255, 0)');

		const undoAdd = await h.manager.undoOrRedo(h.file, 'undo');
		expect(undoAdd.status).toBe('applied');
		expect(undoAdd.visualMode).toBe('overlay-only');
		expect(undoAdd.pendingOverlays).toEqual([]);
		expect(h.manager.getPendingOverlays(h.file.path)).toEqual([]);

		const redoAdd = await h.manager.undoOrRedo(h.file, 'redo');
		expect(redoAdd.status).toBe('applied');
		expect(redoAdd.visualMode).toBe('overlay-only');
		expect(redoAdd.pendingOverlays).toHaveLength(1);
		expect(redoAdd.pendingOverlays[0]!.colorCss).toBe('rgb(255, 255, 0)');

		const redoRecolor = await h.manager.undoOrRedo(h.file, 'redo');
		expect(redoRecolor.status).toBe('applied');
		expect(redoRecolor.visualMode).toBe('overlay-only');
		expect(redoRecolor.pendingOverlays[0]!.colorCss).toBe('rgb(0, 128, 255)');

		await h.manager.flushNow(h.file.path);
		const pj = await loadPdfjsDoc(h.diskBytes());
		const annots = (await (await pj.getPage(1)).getAnnotations()).filter((a: { subtype?: string }) => a.subtype === 'Highlight');
		expect(annots).toHaveLength(1);
		expect(Array.from(annots[0].color)).toEqual([0, 128, 255]);
		h.manager.disposeAll();
	});

	it('recolors, removes, undoes and redoes a flushed session highlight without a viewer refresh', async () => {
		const h = createHarness(await makeFixturePdfBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		const first = await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220, YELLOW)] });
		await h.manager.flushNow(h.file.path);
		expect(h.manager.getPendingOverlays(h.file.path)).toHaveLength(1);
		const recolor = await h.manager.mutate(h.file, { kind: 'recolor', target: first.highlightIndex.get(0)![0]!.target!, color: BLUE });
		expect(recolor.visualMode).toBe('overlay-only');
		await h.manager.flushNow(h.file.path);
		const removal = await h.manager.mutate(h.file, { kind: 'remove', target: recolor.highlightIndex.get(0)![0]!.target! });
		expect(removal.visualMode).toBe('overlay-only');
		expect(removal.pendingOverlays).toEqual([]);
		for (const action of ['undo', 'redo', 'undo'] as const) {
			const result = await h.manager.undoOrRedo(h.file, action);
			expect(result.visualMode).toBe('overlay-only');
			expect(result.memoryBytes).toBeUndefined();
			expect(result.pendingOverlays.map(({ colorCss }) => colorCss)).toEqual(action === 'undo' ? ['rgb(0, 128, 255)'] : []);
			await h.manager.flushNow(h.file.path);
		}
		expect(h.writeBinary.mock.calls.every(([, , context]) => context.alreadyVisuallyRefreshed)).toBe(true);
		h.manager.disposeAll();
	});

	it('refuses to save a note whose highlight was removed meanwhile, and saves it after undo', async () => {
		const saved = createHarness(await makeFixturePdfBytes());
		await saved.manager.mutate(saved.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
		await saved.manager.flushNow(saved.file.path);
		saved.manager.disposeAll();
		const h = createHarness(saved.diskBytes(), { debounceMs: 5000, maxWaitMs: 10000 });
		const fromFile = (await buildHighlightIndex(h.diskBytes())).get(0)![0]!.target!;
		const recolor = await h.manager.mutate(h.file, { kind: 'recolor', target: fromFile, color: BLUE });
		const fromSession = recolor.highlightIndex.get(0)![0]!.target!;
		const removal = await h.manager.mutate(h.file, { kind: 'remove', target: fromSession });
		// A result without a change would count as saved, and the text would be lost.
		for (const target of [fromFile, fromSession, { ...fromSession, sourceFingerprint: removal.sessionFingerprint! }]) {
			await expect(h.manager.mutate(h.file, { kind: 'set-note', target, note: 'half-written' })).rejects.toThrow();
		}
		await h.manager.undoOrRedo(h.file, 'undo');
		const noted = await h.manager.mutate(h.file, { kind: 'set-note', target: fromFile, note: 'half-written' });
		expect(noted.highlightIndex.get(0)![0]!.note).toBe('half-written');
		h.manager.disposeAll();
	});

	it('prevents an in-flight flush from overriding a concurrent undo and flushes undone state cleanly', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const h = createHarness(baseBytes, { debounceMs: 40, maxWaitMs: 200 });

		let releaseWrite!: () => void;
		let writeStarted!: () => void;
		const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
		const startedPromise = new Promise<void>((resolve) => { writeStarted = resolve; });
		const origImpl = h.writeBinary.getMockImplementation()!;
		let wasRevisionCurrentAfterWrite = true;
		h.writeBinary.mockImplementationOnce(async (f, bytes, ctx) => {
			writeStarted();
			await writeGate;
			wasRevisionCurrentAfterWrite = ctx.isRevisionCurrent();
			await origImpl(f, bytes, ctx);
		});

		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220, YELLOW)] });
		const flush1 = h.manager.flushNow(h.file.path);
		await startedPromise;

		// User clicks Undo while rev 1 is still writing to slow iCloud storage.
		const undoRes = await h.manager.undoOrRedo(h.file, 'undo');
		expect(undoRes.revision).toBe(2);
		expect(undoRes.highlightIndex.get(0) ?? []).toHaveLength(0);

		releaseWrite();
		await flush1;

		// Stale flush #1 sees revision advanced to 2, does not emit onVisualSynced for rev 1,
		// and schedules follow-up flush #2 which persists the undone PDF.
		expect(wasRevisionCurrentAfterWrite).toBe(false);
		expect(h.visualSyncs).toEqual([]);
		await vi.waitFor(() => expect(h.writeBinary).toHaveBeenCalledTimes(2));

		const pj = await loadPdfjsDoc(h.diskBytes());
		const annots = (await (await pj.getPage(1)).getAnnotations()).filter((a: { subtype?: string }) => a.subtype === 'Highlight');
		expect(annots).toHaveLength(0);
		h.manager.disposeAll();
	});

	it('preserves undo/redo across delayed iCloud modify echoes with identical bytes, but drops on real external change', async () => {
		const baseBytes = await makeFixturePdfBytes();
		let fakeNow = 10_000;
		vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

		const h = createHarness(baseBytes, { debounceMs: 40, maxWaitMs: 200 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220, YELLOW)] });
		await h.manager.flushNow(h.file.path);

		// Delayed iCloud echo arrives 6 seconds later (> 2.5s grace window), even with updated mtime.
		fakeNow += 6_000;
		h.file.stat.mtime += 100;
		expect(h.manager.onExternalModify(h.file.path, h.file.stat.size)).toBe(false);
		// Let async verifyCleanSessionAgainstDisk finish (ensureSession + verifyCleanSessionAgainstDisk = 2 reads).
		await vi.waitFor(() => expect(h.readBinary).toHaveBeenCalledTimes(2));
		expect(h.manager.hasSession(h.file.path)).toBe(true);
		expect(h.dropped).toEqual([]);
		expect(h.manager.historyStatus(h.file, h.file.path)).toEqual({ canUndo: true, canRedo: false });

		// Undo + Redo still work without losing history!
		expect((await h.manager.undoOrRedo(h.file, 'undo')).status).toBe('applied');
		expect((await h.manager.undoOrRedo(h.file, 'redo')).status).toBe('applied');
		await h.manager.flushNow(h.file.path);

		// Genuine external modification with changed byte length drops the session immediately.
		fakeNow += 6_000;
		const externalDoc = await PDFDocument.load(h.diskBytes());
		externalDoc.addPage([400, 300]);
		h.setDiskBytes(await externalDoc.save());
		expect(h.manager.onExternalModify(h.file.path, h.file.stat.size)).toBe(true);
		expect(h.manager.hasSession(h.file.path)).toBe(false);
		expect(h.dropped).toEqual([h.file.path]);
		expect(h.historyEvents.at(-1)).toBe(h.file.path);
		h.manager.disposeAll();
	});

	it('does not treat an async post-flush mtime bump as stale when file size matches last write', async () => {
		const baseBytes = await makeFixturePdfBytes();
		let fakeNow = 20_000;
		vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

		const h = createHarness(baseBytes, { debounceMs: 40, maxWaitMs: 200 });
		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220, YELLOW)] });
		await h.manager.flushNow(h.file.path);

		// Simulate iOS file coordinator bumping mtime asynchronously past the grace window
		// while file size matches our own write.
		fakeNow += 5_000;
		h.file.stat.mtime += 500;

		const index = await h.manager.getHighlightIndex(h.file);
		expect(index.get(0) ?? []).toHaveLength(1);
		expect(h.dropped).toEqual([]);
		expect(h.manager.historyStatus(h.file, h.file.path)).toEqual({ canUndo: true, canRedo: false });
		h.manager.disposeAll();
	});

	it('tracks save status transitions across dirty edits, write failure, retry, and success', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const h = createHarness(baseBytes, { debounceMs: 5000, maxWaitMs: 10000 });
		expect(h.manager.getSaveStatus(h.file.path)).toEqual({ status: 'idle' });

		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220, YELLOW)] });
		expect(h.manager.getSaveStatus(h.file.path)).toEqual({ status: 'saving' });

		h.writeBinary.mockRejectedValueOnce(new Error('disk full'));
		await expect(h.manager.flushNow(h.file.path)).rejects.toThrow('disk full');
		expect(h.manager.getSaveStatus(h.file.path)).toEqual({ status: 'error', errorMessage: 'disk full' });

		// Retry succeeds cleanly and transitions saving -> idle.
		await h.manager.flushNow(h.file.path);
		expect(h.manager.getSaveStatus(h.file.path)).toEqual({ status: 'idle' });
		expect(h.saveStatuses).toEqual(['saving', 'saving', 'error', 'saving', 'idle']);
		h.manager.disposeAll();
	});

	it('extracts stored quotes and annotatedPageIndexes directly from a warm clean session', async () => {
		const doc = await PDFDocument.create();
		doc.addPage([400, 300]);
		doc.addPage([400, 300]);
		const baseBytes = await doc.save({ useObjectStreams: false });
		const h = createHarness(baseBytes, { debounceMs: 5000, maxWaitMs: 10000 });

		await h.manager.mutate(h.file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220, YELLOW, 'important quote')] });
		const preFlushFp = await fingerprintPdfBytes(h.diskBytes());
		// Session is still dirty -> must return null instead of stale disk match.
		expect(await h.manager.getStoredQuotesForFingerprint(h.file.path, preFlushFp)).toBeNull();

		await h.manager.flushNow(h.file.path);
		const flushedFp = await fingerprintPdfBytes(h.diskBytes());
		expect(await h.manager.getStoredQuotesForFingerprint(h.file.path, '0'.repeat(64))).toBeNull();

		const stored = await h.manager.getStoredQuotesForFingerprint(h.file.path, flushedFp);
		expect(stored).not.toBeNull();
		expect(stored!.annotatedPageIndexes).toEqual(new Set([0]));
		const pageZeroQuotes = Array.from(stored!.byAnnotationId.get(0)?.values() ?? []);
		expect(pageZeroQuotes).toEqual([{ quote: 'important quote', isRegion: false }]);
		h.manager.disposeAll();
	});

	it('trims closed clean annotated sessions immediately when trimCleanSessions runs', async () => {
		const baseBytes = await makeFixturePdfBytes();
		const disk = new Map<string, Uint8Array>([
			['a.pdf', new Uint8Array(baseBytes)],
			['b.pdf', new Uint8Array(baseBytes)],
			['c.pdf', new Uint8Array(baseBytes)],
		]);
		const files = ['a.pdf', 'b.pdf', 'c.pdf'].map((path) => ({ path, stat: { mtime: 1000, size: baseBytes.byteLength } }));
		const openFiles = new Set(files);
		const manager = new PdfSessionManager({
			readBinary: async (file) => new Uint8Array(disk.get(file.path)!),
			writeBinary: async (file, bytes) => {
				disk.set(file.path, new Uint8Array(bytes));
				file.stat.mtime += 10;
				file.stat.size = bytes.byteLength;
			},
			isFileCurrent: () => true,
			onExternalConflict: vi.fn(),
			isOpen: (file) => openFiles.has(file),
		}, { maxOpenSessions: 2, debounceMs: 5000, maxWaitMs: 10000 });

		for (const file of files) {
			await manager.mutate(file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220, YELLOW)] });
			await manager.flushNow(file.path);
		}
		// All 3 remain retained while open so live session overlays are never dropped.
		expect(files.every((file) => manager.hasSession(file.path))).toBe(true);

		// Once tab a.pdf closes, trimCleanSessions immediately evicts it down to budget.
		openFiles.delete(files[0]!);
		manager.trimCleanSessions();
		expect(manager.hasSession('a.pdf')).toBe(false);
		expect(manager.hasSession('b.pdf')).toBe(true);
		expect(manager.hasSession('c.pdf')).toBe(true);
		openFiles.delete(files[1]!);
		manager.trimCleanSessions();
		expect(manager.historyStatus(files[1]!, 'b.pdf').canUndo).toBe(true);
		manager.disposeAll();
	});

	it('suspends the model of a clean inactive open PDF and preserves its overlay and undo on resume', async () => {
		const base = await makeFixturePdfBytes();
		const a = { path: 'a.pdf', stat: { mtime: 1, size: base.byteLength } };
		const b = { path: 'b.pdf', stat: { mtime: 1, size: base.byteLength } };
		const disk = new Map([[a, base], [b, base]]);
		const readBinary = vi.fn(async (file: typeof a) => disk.get(file)!.slice());
		let active = a;
		const manager = new PdfSessionManager({
			readBinary,
			writeBinary: async (file, bytes) => {
				disk.set(file, bytes);
				file.stat = { mtime: file.stat.mtime + 1, size: bytes.byteLength };
			},
			isFileCurrent: () => true,
			isOpen: () => true,
			isActive: (file) => file === active,
			onExternalConflict: vi.fn(),
		}, { maxOpenSessions: 1 });
		for (const file of [a, b]) {
			active = file;
			await manager.mutate(file, { kind: 'add-highlights', optionsList: [makeHighlight(0, 220)] });
			await manager.flushNow(file.path);
		}
		expect(manager.getPendingOverlays(a.path)).toHaveLength(1);
		expect(manager.hasLoadedSession(a.path)).toBe(false);
		expect(manager.historyStatus(a, a.path).canUndo).toBe(true);
		active = a;
		const projection = await manager.getViewProjection(a.path);
		const projected = await PDFDocument.load(projection!.bytes);
		expect(projected.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size()).toBe(0);
		await manager.undoOrRedo(a, 'undo');
		expect(readBinary.mock.calls.filter(([file]) => file === a)).toHaveLength(2);
		expect(manager.getPendingOverlays(a.path)).toHaveLength(0);
		await manager.undoOrRedo(a, 'redo');
		expect(manager.getPendingOverlays(a.path)).toHaveLength(1);
		manager.disposeAll();
	});
});

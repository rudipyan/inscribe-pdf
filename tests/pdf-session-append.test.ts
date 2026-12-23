import { PDFDocument } from '@cantoo/pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import type { AddHighlightOptions } from '../src/annotate';
import { fingerprintPdfBytes } from '../src/pdf-in-place';
import { joinBytes } from '../src/pdf-update';
import { PdfSessionManager, type SessionFileLike } from '../src/pdf-working-session';
import { loadPdfjsDoc } from './helpers/pdf-fixture';

const COLORS = [{ r: 1, g: 1, b: 0 }, { r: 0, g: 0.5, b: 1 }, { r: 0, g: 1, b: 0 }];
const PADDING = 200_000;

async function makePdf(useObjectStreams = true): Promise<Uint8Array> {
	const doc = await PDFDocument.create();
	doc.addPage([400, 300]);
	doc.addPage([400, 300]);
	doc.context.register(doc.context.stream(new Uint8Array(PADDING).fill(65)));
	return doc.save({ useObjectStreams });
}

function highlight(y: number, pageIndex = 0, color = COLORS[0]!): AddHighlightOptions {
	return {
		pageIndex, color, quote: `quote at ${y}`,
		quadPoints: [40, y + 12, 160, y + 12, 40, y, 160, y],
		box: { left: 40, bottom: y, right: 160, top: y + 12 },
	};
}

type Failure = 'before' | 'halfway' | 'after';

/** A vault file with a disk of its own, so the disk can change without `file.stat` noticing. */
function openHarness(initial: Uint8Array, options: { append?: boolean; maxOpenSessions?: number } = {}) {
	let disk: Uint8Array | null = Uint8Array.from(initial);
	let diskMtime = 100;
	const file: SessionFileLike = { path: 'papers/test.pdf', stat: { mtime: diskMtime, size: initial.byteLength } };
	const recoveries: Uint8Array[] = [];
	const state = { failNext: null as Failure | null, beforeWrite: null as (() => Promise<void> | void) | null, active: true };
	const noticed = () => { file.stat.mtime = diskMtime; file.stat.size = disk!.byteLength; };
	const readBinary = vi.fn(async () => Uint8Array.from(disk!));
	const store = (bytes: Uint8Array) => { disk = Uint8Array.from(bytes); diskMtime += 10; };
	const writeBinary = vi.fn(async (_file: SessionFileLike, bytes: Uint8Array) => {
		await state.beforeWrite?.();
		store(bytes);
		noticed();
	});
	const appendBinary = vi.fn(async (_file: SessionFileLike, block: Uint8Array) => {
		await state.beforeWrite?.();
		const failure = state.failNext;
		state.failNext = null;
		const arrived = failure === 'before' ? 0 : failure === 'halfway' ? block.byteLength >> 1 : block.byteLength;
		if (arrived) {
			store(joinBytes(disk!, block.subarray(0, arrived)));
			noticed();
		}
		if (failure) throw new Error('The operation could not be completed.');
	});
	const manager = new PdfSessionManager<SessionFileLike>({
		readBinary,
		writeBinary,
		...options.append === false ? {} : {
			appendBinary,
			statFile: async () => disk && { mtime: diskMtime, size: disk.byteLength },
		},
		isFileCurrent: (candidate, path) => path === candidate.path,
		writeConflictCopy: async (_file, bytes) => { recoveries.push(Uint8Array.from(bytes)); return 'recovery.pdf'; },
		onExternalConflict: () => {},
		isOpen: () => true,
		isActive: () => state.active,
	}, { debounceMs: 60_000, maxWaitMs: 60_000, maxOpenSessions: options.maxOpenSessions });
	return {
		file, manager, readBinary, writeBinary, appendBinary, recoveries, state,
		disk: () => disk!,
		save: () => manager.flushNow(file.path),
		add: (y: number, pageIndex = 0) => manager.mutate(file, { kind: 'add-highlights', optionsList: [highlight(y, pageIndex)] }),
		targets: async () => [...(await manager.getHighlightIndex(file)).values()].flat().map((entry) => entry.target!),
		/** Another program replaces the file. Obsidian notices only when `noticed` is set. */
		replace: (bytes: Uint8Array | null, notice = false) => {
			if (bytes) store(bytes);
			else disk = null;
			if (notice) noticed();
		},
		/** iCloud touches the file without changing what is in it. */
		touch: () => { diskMtime += 5; noticed(); },
	};
}

async function shownHighlights(file: Uint8Array) {
	const doc = await loadPdfjsDoc(file);
	const pages = await Promise.all([1, 2].map(async (number) => (await doc.getPage(number)).getAnnotations()));
	return pages.flatMap((annotations, page) => annotations
		.filter((annotation: { subtype?: string }) => annotation.subtype === 'Highlight' || annotation.subtype === 'Text')
		.map((a: { subtype: string; rect: number[]; color: Uint8ClampedArray; contentsObj?: { str: string } }) =>
			[page, a.subtype, ...a.rect.map(Math.round), ...a.color, a.contentsObj?.str ?? ''].join(' ')));
}

describe('saving by adding to the end of the file', () => {
	it.each([true, false])('sends only the changes to disk (object streams: %s)', async (useObjectStreams) => {
		const h = openHarness(await makePdf(useObjectStreams));
		for (let round = 0; round < 5; round++) {
			await h.add(250 - round * 20);
			await h.save();
		}
		expect(h.writeBinary).not.toHaveBeenCalled();
		expect(h.appendBinary).toHaveBeenCalledTimes(5);
		const sent = h.appendBinary.mock.calls.reduce((total, [, block]) => total + block.byteLength, 0);
		expect(sent).toBeLessThan(20_000);
		// The PDF is read once, when the session opens.
		expect(h.readBinary).toHaveBeenCalledOnce();
		expect(await shownHighlights(h.disk())).toHaveLength(5);
	});

	it.each([1, 2, 3, 4, 5, 6])('ends up with the same highlights as writing the whole file (edits %i)', async (seed) => {
		const base = await makePdf(seed % 2 === 0);
		const appending = openHarness(base);
		const whole = openHarness(base, { append: false });
		let random = seed * 7919;
		const next = (limit: number) => { random = (random * 48271) % 2147483647; return random % limit; };
		for (let step = 0; step < 45; step++) {
			const choice = next(12);
			const pick = next(1000);
			const y = 20 + next(260);
			const page = next(2);
			for (const h of [appending, whole]) {
				const targets = await h.targets();
				const target = targets[pick % Math.max(1, targets.length)];
				if (choice < 4 || !target) await h.add(y, page);
				else if (choice === 4) await h.manager.mutate(h.file, { kind: 'recolor', target, color: COLORS[pick % 3]! });
				else if (choice === 5) await h.manager.mutate(h.file, { kind: 'set-note', target, note: `note ${step}` });
				else if (choice === 6) await h.manager.mutate(h.file, { kind: 'remove', target });
				else if (choice === 7) await h.manager.mutate(h.file, { kind: 'add-page-note', pageIndex: page, point: { x: 50, y }, note: `page note ${step}` });
				else if (choice === 8) await h.manager.undoOrRedo(h.file, 'redo');
				else await h.manager.undoOrRedo(h.file, 'undo');
			}
			if (next(3) === 0) {
				await appending.save();
				await whole.save();
				expect(await shownHighlights(appending.disk()), `after step ${step}`).toEqual(await shownHighlights(whole.disk()));
			}
		}
		await appending.save();
		await whole.save();
		expect(await shownHighlights(appending.disk())).toEqual(await shownHighlights(whole.disk()));
		expect(appending.writeBinary).not.toHaveBeenCalled();
		// The saved file also opens again for more edits.
		const reopened = openHarness(appending.disk());
		const before = (await shownHighlights(appending.disk())).length;
		await reopened.add(5);
		await reopened.save();
		await reopened.add(285);
		await reopened.save();
		expect(await shownHighlights(reopened.disk())).toHaveLength(before + 2);
	});

	it('keeps edits made while an earlier save is still being written', async () => {
		const h = openHarness(await makePdf());
		await h.add(240);
		let finish = () => {};
		h.state.beforeWrite = () => new Promise<void>((resolve) => { finish = resolve; });
		const saving = h.save();
		await vi.waitFor(() => expect(h.appendBinary).toHaveBeenCalledOnce());
		await h.add(200);
		await h.add(160);
		// The highlights list can open in the meantime and already knows the file it will match.
		const list = await h.manager.getScanSnapshot(h.file);
		h.state.beforeWrite = null;
		finish();
		await saving;
		await h.save();
		expect(await shownHighlights(h.disk())).toHaveLength(3);
		expect(list.fingerprint).toBe(await fingerprintPdfBytes(h.disk()));
		expect(h.writeBinary).not.toHaveBeenCalled();
	});

	it('gives the highlights list the fingerprint the file has once saved', async () => {
		const h = openHarness(await makePdf());
		await h.add(240);
		await h.save();
		const saved = await h.manager.getScanSnapshot(h.file);
		expect(saved.fingerprint).toBe(await fingerprintPdfBytes(h.disk()));
		expect(saved.bytes).toEqual(h.disk());
		await h.add(200);
		const unsaved = await h.manager.getScanSnapshot(h.file);
		await h.save();
		expect(unsaved.fingerprint).toBe(await fingerprintPdfBytes(h.disk()));
		expect(await h.manager.getStoredQuotesForFingerprint(h.file.path, unsaved.fingerprint)).not.toBeNull();
	});

	it('still recognises its own file after iCloud touches it', async () => {
		const h = openHarness(await makePdf());
		await h.add(240);
		await h.save();
		h.touch();
		h.manager.onExternalModify(h.file.path, h.file.stat.size);
		await h.add(200);
		await h.save();
		expect(h.recoveries).toHaveLength(0);
		expect(h.writeBinary).not.toHaveBeenCalled();
		expect(await shownHighlights(h.disk())).toHaveLength(2);
		expect(h.manager.historyStatus(h.file, h.file.path).canUndo).toBe(true);
	});

	it('leaves a file alone that changed on disk before Obsidian noticed', async () => {
		const h = openHarness(await makePdf());
		await h.add(240);
		await h.save();
		await h.add(200);
		const theirs = await makePdf(false);
		h.replace(theirs);
		await expect(h.save()).rejects.toThrow(/changed on disk/);
		expect(h.disk()).toEqual(theirs);
		expect(await shownHighlights(h.recoveries[0]!)).toHaveLength(2);
	});

	it('writes the whole PDF when the file is no longer there', async () => {
		const h = openHarness(await makePdf());
		await h.add(240);
		h.replace(null);
		await h.save();
		expect(h.appendBinary).not.toHaveBeenCalled();
		expect(await shownHighlights(h.disk())).toHaveLength(1);
	});

	it.each<[Failure, number]>([['before', 0], ['halfway', 1], ['after', 0]])(
		'recovers when a save fails %s reaching the disk', async (failure, wholeWrites) => {
			const h = openHarness(await makePdf());
			await h.add(240);
			await h.save();
			await h.add(200);
			h.state.failNext = failure;
			await expect(h.save()).rejects.toThrow(/could not be completed/);
			expect(h.manager.getSaveStatus(h.file.path).status).toBe('error');
			// Whatever arrived, the PDF still opens.
			expect((await shownHighlights(h.disk())).length).toBeGreaterThanOrEqual(1);
			await h.save();
			expect(await shownHighlights(h.disk())).toHaveLength(2);
			expect(h.writeBinary).toHaveBeenCalledTimes(wholeWrites);
			await h.add(160);
			await h.save();
			expect(await shownHighlights(h.disk())).toHaveLength(3);
			expect(h.writeBinary).toHaveBeenCalledTimes(wholeWrites);
			expect(h.recoveries).toHaveLength(0);
		});

	it('writes a converted encrypted PDF whole once and adds to it afterwards', async () => {
		const doc = await PDFDocument.create();
		doc.addPage([400, 300]);
		doc.addPage([400, 300]);
		await doc.encrypt({ userPassword: '', ownerPassword: 'owner', permissions: { printing: 'highResolution' } });
		const h = openHarness(await doc.save({ useObjectStreams: false }));
		await h.add(240);
		await h.save();
		expect(h.writeBinary).toHaveBeenCalledOnce();
		await h.add(200);
		await h.save();
		await h.manager.undoOrRedo(h.file, 'undo');
		await h.save();
		expect(h.writeBinary).toHaveBeenCalledOnce();
		expect(h.appendBinary).toHaveBeenCalledTimes(2);
		expect(await shownHighlights(h.disk())).toHaveLength(1);
	});

	it.each([true, false])('annotates a PDF whose last save was cut off when the app was closed (object streams: %s)', async (useObjectStreams) => {
		const before = openHarness(await makePdf(useObjectStreams));
		await before.add(250);
		await before.save();
		const complete = before.disk();
		await before.add(200);
		await before.save();
		// From its first character up to the end mark, which makes the last save complete.
		for (let end = complete.byteLength + 2; end < before.disk().byteLength - 8; end += 61) {
			const h = openHarness(before.disk().subarray(0, end));
			const message = `cut off after ${end - complete.byteLength} bytes`;
			expect(await h.targets(), message).toHaveLength(1);
			await h.save();
			expect(h.disk().byteLength, message).toBe(end);

			await h.add(150);
			await h.save();
			expect(await shownHighlights(h.disk()), message).toEqual([
				expect.stringContaining('Highlight 40 250'), expect.stringContaining('Highlight 40 150'),
			]);
			// Nothing can be added behind the unfinished piece, so it is written whole once.
			await h.add(100);
			await h.save();
			expect(h.writeBinary, message).toHaveBeenCalledOnce();
			expect(h.appendBinary, message).toHaveBeenCalledOnce();
			expect(await shownHighlights(h.disk()), message).toHaveLength(3);
			expect(h.recoveries).toHaveLength(0);
		}
	});

	it('undoes a saved edit after the session was put aside to free memory', async () => {
		const h = openHarness(await makePdf(), { maxOpenSessions: 1 });
		await h.add(240);
		await h.save();
		await h.add(200);
		await h.save();
		h.state.active = false;
		const other = { path: 'papers/other.pdf', stat: { mtime: 1, size: 1 } };
		await h.manager.warmSession(other).catch(() => {});
		expect(h.manager.hasLoadedSession(h.file.path)).toBe(false);
		h.state.active = true;
		expect((await h.manager.undoOrRedo(h.file, 'undo')).status).toBe('applied');
		await h.save();
		expect(await shownHighlights(h.disk())).toHaveLength(1);
		expect(h.writeBinary).not.toHaveBeenCalled();
	});
});

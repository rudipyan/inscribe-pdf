import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber } from '@cantoo/pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import {
	addHighlightsToDoc,
	loadPdfDocForSession,
	serializeSessionBytes,
	setHighlightNoteInDoc,
	type AddHighlightOptions,
} from '../src/annotate';
import { createPdfUpdate, finishedPdfLength, noUpdates, type PdfUpdates } from '../src/pdf-update';
import { loadPdfjsDoc } from './helpers/pdf-fixture';

type Mode = 'classic-xref' | 'xref-stream';

function highlight(y: number, quote: string): AddHighlightOptions {
	return {
		pageIndex: 0,
		quadPoints: [40, y + 12, 160, y + 12, 40, y, 160, y],
		box: { left: 40, bottom: y, right: 160, top: y + 12 },
		color: { r: 1, g: 1, b: 0 },
		quote,
	};
}

/** Opens a new PDF and saves its changes the way a session does, one update behind the other. */
async function openForUpdates(mode: Mode) {
	const source = await PDFDocument.create();
	source.addPage([400, 300]);
	source.addPage([400, 300]);
	const base = await source.save({ useObjectStreams: mode === 'xref-stream' });
	const { pdfDoc, baseSnapshot, incrementalMode, basePrevStartXRef } = await loadPdfDocForSession(base);
	expect(incrementalMode).toBe(mode);
	let updates: PdfUpdates = noUpdates(basePrevStartXRef);
	const blocks: Uint8Array[] = [];
	return {
		pdfDoc,
		blocks,
		wholeFile: () => serializeSessionBytes(pdfDoc, base, baseSnapshot, mode, basePrevStartXRef),
		add: (y: number, quote: string) => addHighlightsToDoc(pdfDoc, baseSnapshot, [highlight(y, quote)]).addedRefs[0]!,
		setNote: (ref: { objectNumber: number; generationNumber: number }, note: string) =>
			setHighlightNoteInDoc(pdfDoc, baseSnapshot, {
				pageIndex: 0, objectNumber: ref.objectNumber, generationNumber: ref.generationNumber, note,
			}),
		async save(): Promise<Uint8Array> {
			const update = await createPdfUpdate(pdfDoc, baseSnapshot!, base.byteLength, updates, mode);
			blocks.push(update.block);
			updates = update.updates;
			return Uint8Array.from([...base, ...updates.tail]);
		},
	};
}

async function notesInPdfjs(file: Uint8Array): Promise<string[]> {
	const doc = await loadPdfjsDoc(file);
	const annotations = await (await doc.getPage(1)).getAnnotations();
	return annotations.filter((a: { subtype?: string }) => a.subtype === 'Highlight')
		.map((a: { contentsObj?: { str: string } }) => a.contentsObj?.str ?? '');
}

async function notesInPdfLib(file: Uint8Array): Promise<string[]> {
	const annots = (await PDFDocument.load(file)).getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
	return Array.from({ length: annots.size() }, (_, index) => {
		const contents = annots.lookup(index, PDFDict).lookup(PDFName.of('Contents'));
		return contents && 'decodeText' in contents ? (contents as { decodeText(): string }).decodeText() : '';
	});
}

const text = (bytes: Uint8Array) => new TextDecoder('latin1').decode(bytes);
const objectNumbers = (bytes: Uint8Array) => [...text(bytes).matchAll(/(?:^|\n)(\d+) 0 obj\b/g)].map((match) => Number(match[1]));
const declaredSize = (bytes: Uint8Array) => Number([...text(bytes).matchAll(/\/Size\s+(\d+)/g)].at(-1)![1]);

describe.each<Mode>(['classic-xref', 'xref-stream'])('createPdfUpdate on a %s PDF', (mode) => {
	it.each(['save', 'wholeFile'] as const)('does not search the document for every stream it writes (%s)', async (write) => {
		const pdf = await openForUpdates(mode);
		for (let y = 20; y < 260; y += 40) pdf.add(y, `quote ${y}`);
		// pdf-lib looks through all objects for a stream's owner when the stream's length entry is refreshed.
		const search = vi.spyOn(pdf.pdfDoc.context as unknown as { findContainingIndirectObject(): unknown }, 'findContainingIndirectObject');
		await pdf[write]();
		expect(search).not.toHaveBeenCalled();
	});

	it('still notices a change that pdf-lib itself has to track after a save', async () => {
		const pdf = await openForUpdates(mode);
		pdf.add(200, 'one');
		await pdf.save();
		await pdf.wholeFile();
		pdf.pdfDoc.getPage(1).node.set(PDFName.of('Rotate'), PDFNumber.of(90));
		const file = await pdf.save();
		expect((await PDFDocument.load(file)).getPage(1).getRotation().angle).toBe(90);
	});

	it('gives both PDF libraries the latest state after every save', async () => {
		const pdf = await openForUpdates(mode);
		const refs = [pdf.add(200, 'one')];
		const notes = [''];
		for (let round = 0; round < 8; round++) {
			if (round % 2) {
				notes[0] = `note ${round}`;
				pdf.setNote(refs[0]!, notes[0]);
			} else {
				refs.push(pdf.add(180 - round * 15, `quote ${round}`));
				notes.push('');
			}
			const file = await pdf.save();
			expect(await notesInPdfjs(file)).toEqual(notes);
			expect(await notesInPdfLib(file)).toEqual(notes);
		}
	});

	it('writes an object again only when it changed since the last save', async () => {
		const pdf = await openForUpdates(mode);
		const first = pdf.add(200, 'a quote long enough to recognise in the file');
		await pdf.save();
		pdf.setNote(first, 'x');
		await pdf.save();
		pdf.add(150, 'second');
		await pdf.save();
		await pdf.save();

		const sizes = pdf.blocks.map((block) => block.byteLength);
		// A changed note is one object; the page and the drawing of the highlight stay as they were.
		expect(sizes[1]).toBeLessThan(sizes[0]!);
		if (mode === 'classic-xref') {
			expect(objectNumbers(pdf.blocks[1]!)).toEqual([first.objectNumber]);
			expect(objectNumbers(pdf.blocks[2]!)).not.toContain(first.objectNumber);
			expect(objectNumbers(pdf.blocks[3]!)).toEqual([]);
		}
	});

	it('never gives two objects the same number', async () => {
		const pdf = await openForUpdates(mode);
		const owners = new Map<number, string>();
		for (let round = 0; round < 4; round++) {
			const { objectNumber } = pdf.add(200 - round * 20, `quote ${round}`);
			expect(owners.get(objectNumber), `highlight ${round} took number ${objectNumber}`).toBeUndefined();
			owners.set(objectNumber, 'highlight');
			await pdf.save();
			for (const number of objectNumbers(pdf.blocks.at(-1)!)) if (!owners.has(number)) owners.set(number, `update ${round}`);
		}
	});

	it('declares a size that covers every object in the file', async () => {
		const pdf = await openForUpdates(mode);
		const first = pdf.add(200, 'first');
		pdf.add(150, 'second');
		await pdf.save();
		const highest = pdf.pdfDoc.context.largestObjectNumber;
		pdf.setNote(first, 'only an existing object changes');
		const file = await pdf.save();
		expect(declaredSize(pdf.blocks[1]!)).toBeGreaterThan(highest);
		expect(declaredSize(file)).toBeGreaterThan(highest);
	});

	it('keeps the previous version readable when a save is cut off', async () => {
		const pdf = await openForUpdates(mode);
		const first = pdf.add(200, 'first');
		pdf.setNote(first, 'saved');
		const saved = await pdf.save();
		pdf.setNote(first, 'never finished');
		const next = await pdf.save();
		for (const share of [0.1, 0.5, 0.9]) {
			const cut = next.subarray(0, saved.byteLength + Math.floor((next.byteLength - saved.byteLength) * share));
			expect(await notesInPdfjs(new Uint8Array(cut))).toEqual(['saved']);
		}
	});

	it('finds the end of the last finished version wherever a save is cut off', async () => {
		const pdf = await openForUpdates(mode);
		pdf.add(200, 'first');
		const saved = await pdf.save();
		pdf.add(150, 'second');
		const next = await pdf.save();
		const lastPart = text(next).lastIndexOf('startxref');
		for (let end = saved.byteLength + 2; end <= lastPart; end++) {
			expect(saved.byteLength - finishedPdfLength(next.subarray(0, end)), `cut off at ${end}`).toBeOneOf([0, 1]);
		}
		// By then every object and the table that lists them have arrived.
		for (let end = lastPart + 9; end <= next.byteLength; end++) {
			expect(finishedPdfLength(next.subarray(0, end))).toBe(end);
		}
	});
});

describe('finishedPdfLength', () => {
	const finished = '%PDF-1.4\n1 0 obj\n<<>>\nendobj\nxref\n0 1\ntrailer\n<</Size 2>>\nstartxref\n29\n%%EOF';
	const length = (file: string) => finishedPdfLength(new TextEncoder().encode(file));

	it('leaves out an unfinished update', () => {
		expect(length(`${finished}\n5 0 obj\n<</Type`)).toBe(finished.length);
		expect(length(`${finished}\r\n5 0 obj\n<<>>\nendobj\n${'6 0 obj\n<<>>\nendobj\n'.repeat(8000)}`)).toBe(finished.length);
	});

	it.each([
		['a line break', `${finished}\r\n\n`],
		['padding', `${finished}\n\0\0\0`],
		['something that is no update', `${finished}\n<!-- 200 OK -->`],
		['no end mark', '%PDF-1.4\n1 0 obj\n<<>>\nendobj\n5 0 obj'],
	])('keeps a PDF that ends in %s whole', (_ending, file) => {
		expect(length(file)).toBe(file.length);
	});

	// These PDFs also have an end mark near their start. Taking that for the end would lose the rest.
	it.each([
		['with the usual empty position', finished.replace('29', '0')],
		['with a real position', finished.replace('1 0 obj\n<<>>', '1 0 obj\n<</Linearized 1/L 5000/N 9>>').replace('29', '53')],
	])('never cuts a web-optimised PDF back to its first part (%s)', (_position, firstPart) => {
		const file = `${firstPart}\n5 0 obj\n<</Type/Page>>\nendobj\n6 0 obj\n<<`;
		expect(length(file)).toBe(file.length);
	});
});

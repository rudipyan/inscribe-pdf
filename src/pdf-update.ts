import type { DocumentSnapshot, PDFDocument } from '@cantoo/pdf-lib';
import type { IncrementalSaveMode } from './annotate';

type UpdateMode = Exclude<IncrementalSaveMode, 'full-rewrite'>;

/** What a session has saved behind the bytes it opened. */
export interface PdfUpdates {
	readonly tail: Uint8Array;
	/** Position of the last cross-reference section, which the next update links back to. */
	readonly startXRef: number;
	/** Each object saved so far, in the form the file now has it. */
	readonly written: ReadonlyMap<number, Uint8Array>;
}

export function noUpdates(startXRef: number): PdfUpdates {
	return { tail: new Uint8Array(0), startXRef, written: new Map() };
}

export function sameBytes(a: Uint8Array, b: Uint8Array | undefined): boolean {
	return b !== undefined && a.byteLength === b.byteLength && a.every((value, index) => value === b[index]);
}

export function joinBytes(...parts: readonly Uint8Array[]): Uint8Array {
	const joined = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
	let offset = 0;
	for (const part of parts) {
		joined.set(part, offset);
		offset += part.byteLength;
	}
	return joined;
}

/** Where the last finished version of a PDF ends. A save that was cut off, by a full disk or when
 * the app was closed, leaves the start of an update behind it, which PDF viewers ignore. */
export function finishedPdfLength(bytes: Uint8Array): number {
	const all = bytes.byteLength;
	const latin1 = new TextDecoder('latin1');
	const read = (from: number, to: number) => latin1.decode(bytes.subarray(from, to));
	const mark = 'startxref';
	let found = -1;
	let from = all;
	while (found < 0 && from > 0) {
		const to = Math.min(all, from + mark.length);
		from = Math.max(0, from - 65_536);
		found = read(from, to).lastIndexOf(mark);
	}
	if (found < 0) return all;
	// An update starts with an object number. Anything else behind the end mark is harmless.
	const end = /^startxref\s+(\d+)\s+%%EOF(?=\s+\d)/.exec(read(from + found, from + found + 64));
	if (!end) return all;
	const length = from + found + end[0].length;
	const startXRef = Number(end[1]);
	if (startXRef >= length || !/^\s*(xref|\d+\s+\d+\s+obj)\b/.test(read(startXRef, startXRef + 32))) return all;
	// A PDF made for viewing on the web has an end mark near its start too, but says how long it is.
	const head = read(0, 1024);
	return /\/Linearized\b/.test(head) && Number(/\/L\s+(\d+)/.exec(head)?.[1]) > length ? all : length;
}

/** Checks the closing part of an update that starts at `offset` in its file. */
export function readUpdateEnd(
	block: Uint8Array,
	offset: number,
	mode: UpdateMode,
	expectedPrevXRef: number,
): { startXRef: number; size: number } {
	if (block.byteLength === 0) throw new Error('Inscribe PDF: incremental save produced an empty update.');
	const latin1 = new TextDecoder('latin1');
	const match = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(latin1.decode(block.subarray(Math.max(0, block.byteLength - 256))));
	if (!match) throw new Error('Inscribe PDF: incremental PDF tail is missing a valid startxref/EOF marker.');
	const startXRef = Number(match[1]);
	if (!Number.isSafeInteger(startXRef) || startXRef < offset || startXRef >= offset + block.byteLength) {
		throw new Error('Inscribe PDF: incremental startxref offset is out of range.');
	}
	const section = latin1.decode(block.subarray(startXRef - offset)).trimStart();
	const classic = mode === 'classic-xref';
	const dict = classic ? section : section.split(/\bstream\b/, 1)[0]!;
	if (classic && !section.startsWith('xref')) throw new Error('Inscribe PDF: incremental classic xref section is malformed.');
	if (!classic && (!/^\d+\s+\d+\s+obj\b/.test(dict) || !/\/Type\s*\/XRef\b/.test(dict))) {
		throw new Error('Inscribe PDF: incremental XRef stream header is malformed.');
	}
	if (expectedPrevXRef > 0 && !new RegExp(`/Prev\\s+${expectedPrevXRef}\\b`).test(dict)) {
		throw new Error(`Inscribe PDF: incremental ${classic ? 'trailer' : 'XRef stream'} is missing the expected /Prev offset.`);
	}
	const size = Number(/\/Size\s+(\d+)/.exec(dict)?.[1]);
	if (!Number.isSafeInteger(size)) throw new Error('Inscribe PDF: incremental update does not declare its size.');
	return { startXRef, size };
}

/** Writes a document without tracking changes. pdf-lib refreshes the length entry of every stream it
 * writes and takes that for an edit, so it would look through the whole document for the stream's
 * owner, several times per stream. A save then gets slower with every highlight. */
export async function writeUntracked<T>(pdfDoc: PDFDocument, write: () => Promise<T>): Promise<T> {
	const { context } = pdfDoc;
	const snapshot = context.snapshot;
	context.snapshot = undefined;
	try {
		return await write();
	} finally {
		context.snapshot = snapshot;
	}
}

/** Builds the bytes to add to the end of a PDF so that it holds the document's current state.
 * Only objects that differ from what the file already has are written. */
export function createPdfUpdate(
	pdfDoc: PDFDocument,
	baseSnapshot: DocumentSnapshot,
	baseLength: number,
	previous: PdfUpdates,
	mode: UpdateMode,
): Promise<{ block: Uint8Array; updates: PdfUpdates }> {
	return writeUntracked(pdfDoc, () => buildUpdate(pdfDoc, baseSnapshot, baseLength, previous, mode));
}

async function buildUpdate(
	pdfDoc: PDFDocument,
	baseSnapshot: DocumentSnapshot,
	baseLength: number,
	previous: PdfUpdates,
	mode: UpdateMode,
): Promise<{ block: Uint8Array; updates: PdfUpdates }> {
	const { context } = pdfDoc;
	const changed = new Map<number, Uint8Array>();
	for (const [ref, object] of context.enumerateIndirectObjects()) {
		if (!baseSnapshot.shouldSave(ref.objectNumber)) continue;
		const form = new Uint8Array(object.sizeInBytes());
		object.copyBytesInto(form, 0);
		if (!sameBytes(form, previous.written.get(ref.objectNumber))) changed.set(ref.objectNumber, form);
	}
	const offset = baseLength + previous.tail.byteLength;
	const highest = context.largestObjectNumber;
	// pdf-lib declares one object too few when a classic update leaves the highest object out,
	// and some viewers then ignore that object. An unused number above it keeps the count right.
	if (mode === 'classic-xref') context.largestObjectNumber++;
	const block = await pdfDoc.saveIncremental({
		pdfSize: offset,
		prevStartXRef: previous.startXRef,
		deletedCount: 0,
		// Higher numbers are the containers the writer adds for this update.
		shouldSave: (objectNumber) => objectNumber > highest || changed.has(objectNumber),
		deletedRef: () => null,
		markRefForSave: () => {},
		markRefsForSave: () => {},
		markObjForSave: () => {},
		markObjsForSave: () => {},
		markDeletedRef: () => {},
		markDeletedObj: () => {},
	}, { useObjectStreams: mode === 'xref-stream', objectsPerTick: 1500 });
	const { startXRef, size } = readUpdateEnd(block, offset, mode, previous.startXRef);
	// pdf-lib hands the numbers of its containers out again after saving. In a chain of updates
	// that would hide objects saved earlier, so an update keeps every number it declared.
	context.largestObjectNumber = Math.max(highest, size - 1);
	return {
		block,
		updates: { tail: joinBytes(previous.tail, block), startXRef, written: new Map([...previous.written, ...changed]) },
	};
}

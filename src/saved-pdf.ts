import { fingerprintPdfBytes } from './pdf-in-place';
import { sameBytes } from './pdf-update';

/** What a PDF file holds: the bytes it was opened with, then the updates saved behind them.
 * This identifies a large file exactly without keeping another copy of it in memory. */
export interface SavedPdf {
	readonly baseLength: number;
	readonly baseFingerprint: string;
	readonly tail: Uint8Array;
}

export function wholePdf(length: number, fingerprint: string): SavedPdf {
	return { baseLength: length, baseFingerprint: fingerprint, tail: new Uint8Array(0) };
}

export function savedPdfLength(saved: SavedPdf): number {
	return saved.baseLength + saved.tail.byteLength;
}

export async function matchesSavedPdf(saved: SavedPdf, bytes: Uint8Array): Promise<boolean> {
	return bytes.byteLength === savedPdfLength(saved) &&
		sameBytes(saved.tail, bytes.subarray(saved.baseLength)) &&
		await fingerprintPdfBytes(bytes.subarray(0, saved.baseLength)) === saved.baseFingerprint;
}

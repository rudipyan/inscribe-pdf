import type { ActivePdfView } from './obsidian-pdf-internals';
import { createPdfJsDocumentSnapshot } from './obsidian-pdf-internals';
import { bytesEqual, type PdfMutationCoordinator } from './pdf-mutation';
import type { HighlightEntry, PdfJsDocument } from './pdf-highlights';
import { collectHighlights } from './pdf-highlights';
import type { StoredQuotesByReference } from './annotate';
import type { PdfScanSnapshot } from './pdf-working-session';
import { getStoredQuotes } from './annotate';
import { fingerprintPdfBytes } from './pdf-in-place';

export interface PdfHighlightSnapshotOptions {
	path: string;
	pdfView: ActivePdfView;
	coordinator: PdfMutationCoordinator;
	read(): Promise<Uint8Array | ArrayBuffer>;
	readStoredQuotes?(snapshot: Uint8Array, fingerprint: string, signal?: AbortSignal): Promise<StoredQuotesByReference | null>;
	assertCurrent(): void;
	signal?: AbortSignal;
	onProgress?: (pageNumber: number, pageCount: number) => void;
}

const MAX_CACHED_SCANS = 4;
const MAX_CACHED_RETAINED_BYTES = 1024 * 1024;
const MAX_CACHED_ENTRIES = 2048;
const CACHED_ENTRY_OVERHEAD_BYTES = 256;
const completedScans = new Map<string, { entries: HighlightEntry[]; retainedBytes: number; entryCount: number }>();

export interface PdfHighlightScanOptions {
	path: string;
	pdfView: ActivePdfView;
	snapshot: Omit<PdfScanSnapshot, 'storedQuotes'> & {
		storedQuotes: StoredQuotesByReference | ((signal: AbortSignal) => Promise<StoredQuotesByReference>);
	};
	signal?: AbortSignal;
	onProgress?: (pageNumber: number, pageCount: number) => void;
}

/** Lists the highlights and notes of one immutable copy of a PDF. */
export async function scanPdfHighlights(options: PdfHighlightScanOptions): Promise<HighlightEntry[]> {
	const { snapshot } = options;
	assertNotAborted(options.signal);
	const cacheKey = `${options.path}\u0000${snapshot.fingerprint}`;
	const cached = completedScans.get(cacheKey);
	if (cached) {
		completedScans.delete(cacheKey);
		completedScans.set(cacheKey, cached);
		return cached.entries.map((entry) => ({ ...entry }));
	}
	const documentSnapshot = createPdfJsDocumentSnapshot(options.pdfView, snapshot.bytes);
	const scanController = new AbortController();
	const cancelSnapshot = () => {
		scanController.abort();
		documentSnapshot.cancel();
	};
	options.signal?.addEventListener('abort', cancelSnapshot, { once: true });
	try {
		const documentPromise = (documentSnapshot.document as Promise<PdfJsDocument>).catch((error) => {
			scanController.abort();
			throw error;
		});
		const storedQuotesPromise = (typeof snapshot.storedQuotes === 'function'
			? snapshot.storedQuotes(scanController.signal)
			: Promise.resolve(snapshot.storedQuotes)).catch((error) => {
			documentSnapshot.cancel();
			throw error;
		});
		const [documentResult, storedQuotesResult] = await Promise.allSettled([documentPromise, storedQuotesPromise]);
		if (documentResult.status === 'rejected') throw documentResult.reason;
		if (storedQuotesResult.status === 'rejected') throw storedQuotesResult.reason;
		assertNotAborted(options.signal);
		const entries = await collectHighlights(documentResult.value, storedQuotesResult.value, {
			signal: scanController.signal,
			onProgress: options.onProgress,
		});
		assertNotAborted(options.signal);
		cacheCompletedScan(cacheKey, entries);
		return entries;
	} finally {
		options.signal?.removeEventListener('abort', cancelSnapshot);
		if (options.signal?.aborted) scanController.abort();
		await documentSnapshot.dispose();
	}
}

/** Keeps a read-only highlight scan and its optional note write behind the
 * same per-PDF mutation queue. Both annotation references and text come from
 * the exact byte snapshot read at the start. */
export async function withPdfHighlightSnapshot<T>(
	options: PdfHighlightSnapshotOptions,
	action: (entries: HighlightEntry[], snapshotFingerprint: string, assertUnchanged: () => Promise<void>) => Promise<T>,
): Promise<T> {
	return options.coordinator.runExclusive(options.path, async () => {
		const assertActive = () => {
			assertNotAborted(options.signal);
			options.assertCurrent();
		};
		assertActive();
		const snapshot = new Uint8Array(await options.read());
		assertActive();
		const fingerprint = await fingerprintPdfBytes(snapshot);
		assertActive();
		const assertUnchanged = async () => {
			assertActive();
			const current = new Uint8Array(await options.read());
			assertActive();
			if (!bytesEqual(snapshot, current)) {
				throw new Error('The PDF changed while its highlights were being collected. Open the highlights list again.');
			}
		};
		const entries = await scanPdfHighlights({
			path: options.path,
			pdfView: options.pdfView,
			snapshot: {
				bytes: snapshot,
				fingerprint,
				storedQuotes: async (signal) => await options.readStoredQuotes?.(snapshot, fingerprint, signal) ??
					await getStoredQuotes(snapshot, { signal }),
			},
			signal: options.signal,
			onProgress: options.onProgress,
		});
		await assertUnchanged();
		return await action(entries, fingerprint, assertUnchanged);
	});
}

function cacheCompletedScan(cacheKey: string, entries: HighlightEntry[]): void {
	const retainedBytes = entries.reduce((total, entry) => total + CACHED_ENTRY_OVERHEAD_BYTES + 2 * (
		entry.quote.length + (entry.note?.length ?? 0) + entry.colorCss.length + (entry.annotationId?.length ?? 0)
	), 0);
	if (entries.length > MAX_CACHED_ENTRIES || retainedBytes > MAX_CACHED_RETAINED_BYTES) return;
	completedScans.delete(cacheKey);
	completedScans.set(cacheKey, { entries: entries.map((entry) => ({ ...entry })), retainedBytes, entryCount: entries.length });
	let totalRetainedBytes = Array.from(completedScans.values()).reduce((total, item) => total + item.retainedBytes, 0);
	let totalEntries = Array.from(completedScans.values()).reduce((total, item) => total + item.entryCount, 0);
	while (completedScans.size > MAX_CACHED_SCANS || totalRetainedBytes > MAX_CACHED_RETAINED_BYTES || totalEntries > MAX_CACHED_ENTRIES) {
		const oldestKey = completedScans.keys().next().value;
		if (!oldestKey) break;
		const oldest = completedScans.get(oldestKey);
		completedScans.delete(oldestKey);
		totalRetainedBytes -= oldest?.retainedBytes ?? 0;
		totalEntries -= oldest?.entryCount ?? 0;
	}
}

function assertNotAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	const error = new Error('The highlights scan was cancelled.');
	error.name = 'AbortError';
	throw error;
}

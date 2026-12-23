import { beforeEach, expect, it, vi } from 'vitest';
import { addHighlightAnnotations, getStoredQuotes } from '../src/annotate';
import { fingerprintPdfBytes } from '../src/pdf-in-place';
import type { PdfScanSnapshot } from '../src/pdf-working-session';
import { loadPdfjsDoc, makeFixturePdfBytes } from './helpers/pdf-fixture';

const opened = vi.hoisted(() => ({ count: 0, closed: 0 }));
vi.mock('../src/obsidian-pdf-internals', () => ({
	createPdfJsDocumentSnapshot: (_view: unknown, bytes: Uint8Array) => {
		opened.count++;
		return { document: loadPdfjsDoc(bytes), cancel: () => {}, dispose: async () => { opened.closed++; } };
	},
}));

import { scanPdfHighlights } from '../src/pdf-highlight-snapshot';

async function makeSnapshot(quote: string): Promise<PdfScanSnapshot> {
	const bytes = await addHighlightAnnotations(await makeFixturePdfBytes(), [{
		pageIndex: 0, quadPoints: [10, 220, 100, 220, 10, 200, 100, 200],
		box: { left: 10, right: 100, top: 220, bottom: 200 }, color: { r: 1, g: 1, b: 0 }, quote,
	}]);
	return { bytes, fingerprint: await fingerprintPdfBytes(bytes), storedQuotes: await getStoredQuotes(bytes) };
}

beforeEach(() => { opened.count = 0; opened.closed = 0; });

it('lists the highlights of an in-memory PDF and closes the copy it read them from', async () => {
	const snapshot = await makeSnapshot('from memory');
	const entries = await scanPdfHighlights({ path: 'a.pdf', pdfView: {} as never, snapshot });
	expect(entries).toMatchObject([{ pageNumber: 1, quote: 'from memory', colorCss: 'rgb(255, 255, 0)' }]);
	expect(opened).toEqual({ count: 1, closed: 1 });
});

it('does not reopen a PDF whose highlights are already known', async () => {
	const snapshot = await makeSnapshot('scanned once');
	const first = await scanPdfHighlights({ path: 'b.pdf', pdfView: {} as never, snapshot });
	first[0]!.quote = 'changed by the caller';
	const second = await scanPdfHighlights({ path: 'b.pdf', pdfView: {} as never, snapshot });
	expect(second[0]!.quote).toBe('scanned once');
	expect(opened.count).toBe(1);
});

it('stops when the list is closed', async () => {
	const controller = new AbortController();
	controller.abort();
	const scan = scanPdfHighlights({ path: 'c.pdf', pdfView: {} as never, snapshot: await makeSnapshot('x'), signal: controller.signal });
	await expect(scan).rejects.toMatchObject({ name: 'AbortError' });
	expect(opened.count).toBe(opened.closed);
});

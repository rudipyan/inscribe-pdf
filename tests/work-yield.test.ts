import { afterEach, expect, it, vi } from 'vitest';
import { PDFDocument } from '@cantoo/pdf-lib';
import { getStoredQuotesFromDoc } from '../src/annotate';
import { collectHighlights } from '../src/pdf-highlights';
import { createWorkYield } from '../src/work-yield';

afterEach(() => vi.restoreAllMocks());

it('pauses only once enough time has been spent working', async () => {
	const now = vi.spyOn(performance, 'now').mockReturnValue(0);
	const timers = vi.spyOn(globalThis, 'setTimeout');
	const yieldIfBusy = createWorkYield(12);
	now.mockReturnValue(11);
	await yieldIfBusy();
	expect(timers).not.toHaveBeenCalled();
	now.mockReturnValue(12);
	await yieldIfBusy();
	expect(timers).toHaveBeenCalledOnce();
	now.mockReturnValue(20);
	await yieldIfBusy();
	expect(timers).toHaveBeenCalledOnce();
});

it('does not wait between the pages of a long document that is quick to read', async () => {
	const doc = await PDFDocument.create();
	for (let i = 0; i < 200; i++) doc.addPage([100, 100]);
	const page = { getAnnotations: async () => [], getTextContent: async () => ({ items: [] }) };
	const timers = vi.spyOn(globalThis, 'setTimeout');

	const quotes = await getStoredQuotesFromDoc(doc);
	quotes.annotatedPageIndexes = new Set(Array.from({ length: 200 }, (_, index) => index));
	await collectHighlights({ numPages: 200, getPage: async () => page }, quotes);

	// Pausing every fourth page took 100 timers here, each about 4 ms.
	expect(timers.mock.calls.length).toBeLessThan(10);
});

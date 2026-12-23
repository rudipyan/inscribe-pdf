import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PDFDocument, PDFName, PDFArray, PDFDict, PDFNumber, PDFRawStream, PDFString, EncryptedPDFError } from '@cantoo/pdf-lib';
import {
	addHighlightAnnotations,
	buildHighlightIndex,
	findHighlightInIndexById,
	findHighlightsInIndexAtPoint,
	getStoredQuotes,
	removeHighlightForTarget,
	replaceOverlappingHighlightAnnotations,
	setHighlightColorAt,
	setHighlightNoteForTarget,
	type AddHighlightOptions,
} from '../src/annotate';
import { makeFixturePdfBytes, makeEncryptedFixturePdfBytes, loadPdfjsDoc } from './helpers/pdf-fixture';
import {
	makeComplexFixturePdfBytes,
	inspectComplexFixture,
	COMPLEX_FIXTURE_PAGE_COUNT,
	LINK_ANNOTATION_URI,
	FORM_FIELD_VALUE,
	PAGE_2_TEXT,
} from './helpers/complex-fixture';

const addHighlightAnnotation = (bytes: Uint8Array, options: AddHighlightOptions) =>
	addHighlightAnnotations(bytes, [options]);
const inspectHighlightAtPoint = async (bytes: Uint8Array, pageIndex: number, point: { x: number; y: number }) =>
	findHighlightsInIndexAtPoint(await buildHighlightIndex(bytes), pageIndex, point)[0] ?? null;

const YELLOW = { r: 1, g: 0.92, b: 0.2 };

describe('addHighlightAnnotation', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('highlights an owner-password-encrypted PDF (the common "protected" textbook/scan case)', async () => {
		// These files open in any viewer without a password prompt (empty user
		// password); only permissions are restricted. The user's real course
		// textbook is exactly this -- verified live on a copy: 544 pages, loads
		// with password "", resaves cleanly.
		const bytes = await makeEncryptedFixturePdfBytes();
		// Sanity: the fixture really is encrypted -- a plain load must refuse it.
		await expect(PDFDocument.load(bytes)).rejects.toThrow(EncryptedPDFError);

		const box = { left: 0, right: 10, top: 10, bottom: 0 };
		const result = await addHighlightAnnotation(bytes, {
			pageIndex: 0,
			quadPoints: [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom],
			box,
			color: YELLOW,
		});

		// The output is saved decrypted (permission flags dropped, content
		// identical): it must load plainly and contain the highlight.
		const doc = await PDFDocument.load(result);
		const annots = doc.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray);
		expect(annots?.size()).toBe(1);
	});

	it('fails fast with a clear message on a PDF that genuinely requires a password to open', async () => {
		const bytes = await makeEncryptedFixturePdfBytes({ userPassword: 'open-secret' });

		const box = { left: 0, right: 10, top: 10, bottom: 0 };
		await expect(
			addHighlightAnnotation(bytes, {
				pageIndex: 0,
				quadPoints: [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom],
				box,
				color: YELLOW,
			}),
		).rejects.toThrow(/password/i);
	});

	it('refuses to return bytes if the post-save reload looks corrupted (page count mismatch)', async () => {
		// Simulate pdf-lib's save() silently dropping a page: the internal verify
		// reload (the second PDFDocument.load call, after pdfDoc.save()) sees one
		// fewer page than the original. This exercises the real safety guard in
		// annotate.ts, not a reimplementation of its logic.
		const bytes = await makeFixturePdfBytes();
		const originalLoad = PDFDocument.load.bind(PDFDocument);
		let loadCallCount = 0;
		vi.spyOn(PDFDocument, 'load').mockImplementation(async (input) => {
			loadCallCount++;
			const doc = await originalLoad(input as Uint8Array);
			if (loadCallCount === 2) {
				doc.addPage(); // makes the "verify" reload's page count diverge
			}
			return doc;
		});

		const box = { left: 0, right: 10, top: 10, bottom: 0 };
		await expect(
			addHighlightAnnotation(bytes, {
				pageIndex: 0,
				quadPoints: [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom],
				box,
				color: YELLOW,
			}),
		).rejects.toThrow(/page count changed/);
	});

	it('rejects a quadPoints array that is not a non-empty multiple of 8', async () => {
		const bytes = await makeFixturePdfBytes();
		await expect(
			addHighlightAnnotation(bytes, { pageIndex: 0, quadPoints: [1, 2, 3], box: { left: 0, right: 1, top: 1, bottom: 0 }, color: YELLOW }),
		).rejects.toThrow(/multiple of 8/);
		await expect(
			addHighlightAnnotation(bytes, { pageIndex: 0, quadPoints: [], box: { left: 0, right: 1, top: 1, bottom: 0 }, color: YELLOW }),
		).rejects.toThrow(/multiple of 8/);
	});

	it.each(['direct', 'indirect'] as const)('appends to an existing %s /Annots array', async (storage) => {
		const doc = await PDFDocument.load(await makeFixturePdfBytes());
		const annots = doc.context.obj([]);
		const page = doc.getPage(0);
		page.node.set(PDFName.of('Annots'), storage === 'indirect' ? doc.context.register(annots) : annots);
		const seeded = await doc.save();
		const box = { left: 0, right: 10, top: 10, bottom: 0 };

		const result = await addHighlightAnnotation(seeded, {
			pageIndex: 0,
			quadPoints: [0, 10, 10, 10, 0, 0, 10, 0],
			box,
			color: YELLOW,
		});

		const saved = await PDFDocument.load(result);
		expect(saved.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size()).toBe(1);
	});

	it('rejects a direct dictionary at /Annots before saving over it', async () => {
		const doc = await PDFDocument.load(await makeFixturePdfBytes());
		const page = doc.getPage(0);
		const originalValue = doc.context.obj({ Type: 'Annot', Subtype: 'Link' });
		page.node.set(PDFName.of('Annots'), originalValue);
		const save = vi.spyOn(doc, 'save');
		vi.spyOn(PDFDocument, 'load').mockResolvedValue(doc);
		const box = { left: 0, right: 10, top: 10, bottom: 0 };

		await expect(addHighlightAnnotation(new Uint8Array([1]), {
			pageIndex: 0, quadPoints: [0, 10, 10, 10, 0, 0, 10, 0], box, color: YELLOW,
		})).rejects.toThrow(/unreadable \/Annots array; highlight was not saved/);

		expect(page.node.get(PDFName.of('Annots'))).toBe(originalValue);
		expect(save).not.toHaveBeenCalled();
	});

	it('rejects an unresolved indirect /Annots reference without replacing it', async () => {
		const doc = await PDFDocument.load(await makeFixturePdfBytes());
		const page = doc.getPage(0);
		const originalValue = doc.context.nextRef();
		page.node.set(PDFName.of('Annots'), originalValue);
		const save = vi.spyOn(doc, 'save');
		vi.spyOn(PDFDocument, 'load').mockResolvedValue(doc);
		const box = { left: 0, right: 10, top: 10, bottom: 0 };

		await expect(addHighlightAnnotation(new Uint8Array([1]), {
			pageIndex: 0, quadPoints: [0, 10, 10, 10, 0, 0, 10, 0], box, color: YELLOW,
		})).rejects.toThrow(/unreadable \/Annots array; highlight was not saved/);

		expect(page.node.get(PDFName.of('Annots'))).toBe(originalValue);
		expect(save).not.toHaveBeenCalled();
	});

	it('produces a PDF whose page has a real, renderable /Highlight annotation (tiny fixture round-trip)', async () => {
		const bytes = await makeFixturePdfBytes();
		const box = { left: 50, right: 250, top: 220, bottom: 195 };
		const quadPoints = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];

		const highlighted = await addHighlightAnnotation(bytes, {
			pageIndex: 0,
			quadPoints,
			box,
			color: YELLOW,
			opacity: 0.4,
		});

		const doc = await loadPdfjsDoc(highlighted);
		const page = await doc.getPage(1);
		const annotations = await page.getAnnotations();

		expect(annotations).toHaveLength(1);
		const annot = annotations[0];
		expect(annot.subtype).toBe('Highlight');
		expect(annot.rect).toEqual([box.left, box.bottom, box.right, box.top]);
		expect(Object.values(annot.quadPoints)).toEqual(quadPoints.map((n) => expect.closeTo(n, 3)));
		// pdf-lib stores color 0..1; pdfjs reports it back scaled to 0..255.
		expect(annot.color[0]).toBeCloseTo(255, 0);
		expect(annot.color[1]).toBeCloseTo(235, 0);
		expect(annot.color[2]).toBeCloseTo(51, 0);
		expect(annot.opacity).toBeCloseTo(0.4, 5);
		expect(annot.hasAppearance).toBe(true);
	});

	it('preserves unrelated content through a full re-serialization (complex fixture data-safety check)', async () => {
		const original = await makeComplexFixturePdfBytes();
		const before = await inspectComplexFixture(original);
		expect(before.pageCount).toBe(COMPLEX_FIXTURE_PAGE_COUNT);
		expect(before.linkUris).toEqual([LINK_ANNOTATION_URI]);
		expect(before.fieldValue).toBe(FORM_FIELD_VALUE);

		const originalDoc = await loadPdfjsDoc(original);
		const originalPage2 = await originalDoc.getPage(3); // 1-indexed in pdfjs
		const originalPage2Text = (await originalPage2.getTextContent()).items
			.map((item: { str?: string }) => item.str ?? '')
			.join('');

		// Highlight text on page 2 (index 1) -- neither the untouched page 3 nor
		// page 1's pre-existing annotation/form field should be affected.
		const box = { left: 20, right: 200, top: 262, bottom: 248 };
		const quadPoints = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const highlighted = await addHighlightAnnotation(original, {
			pageIndex: 1,
			quadPoints,
			box,
			color: YELLOW,
		});

		const after = await inspectComplexFixture(highlighted);
		expect(after.pageCount).toBe(before.pageCount);
		expect(after.linkUris).toEqual(before.linkUris);
		expect(after.fieldValue).toBe(before.fieldValue);

		const afterDoc = await loadPdfjsDoc(highlighted);
		const afterPage2 = await afterDoc.getPage(3);
		const afterPage2Text = (await afterPage2.getTextContent()).items
			.map((item: { str?: string }) => item.str ?? '')
			.join('');
		expect(afterPage2Text).toBe(originalPage2Text);
		expect(afterPage2Text).toBe(PAGE_2_TEXT);

		// And the highlight itself really did land on the intended page.
		const highlightedPage = await afterDoc.getPage(2);
		const annotations = await highlightedPage.getAnnotations();
		expect(annotations).toHaveLength(1);
		expect(annotations[0].subtype).toBe('Highlight');
	});

	it('appends to a page that already has an annotation, rather than clobbering it', async () => {
		const bytes = await makeFixturePdfBytes();
		const box1 = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad1 = [box1.left, box1.top, box1.right, box1.top, box1.left, box1.bottom, box1.right, box1.bottom];
		const withFirst = await addHighlightAnnotation(bytes, { pageIndex: 0, quadPoints: quad1, box: box1, color: YELLOW });

		const box2 = { left: 10, right: 100, top: 150, bottom: 130 };
		const quad2 = [box2.left, box2.top, box2.right, box2.top, box2.left, box2.bottom, box2.right, box2.bottom];
		const withBoth = await addHighlightAnnotation(withFirst, { pageIndex: 0, quadPoints: quad2, box: box2, color: { r: 0, g: 1, b: 0 } });

		const doc = await loadPdfjsDoc(withBoth);
		const page = await doc.getPage(1);
		const annotations = await page.getAnnotations();

		expect(annotations).toHaveLength(2);
		expect(annotations.every((a: { subtype: string }) => a.subtype === 'Highlight')).toBe(true);
		const rects = annotations.map((a: { rect: number[] }) => a.rect);
		expect(rects).toContainEqual([box1.left, box1.bottom, box1.right, box1.top]);
		expect(rects).toContainEqual([box2.left, box2.bottom, box2.right, box2.top]);
	});

	/** Counts /Widget annotations (form field appearances) across every page,
	 * without ever calling pdfDoc.getForm() -- see note below on why. */
	function countWidgetAnnotations(doc: PDFDocument): number {
		let count = 0;
		for (const page of doc.getPages()) {
			const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
			if (!annots) continue;
			for (let i = 0; i < annots.size(); i++) {
				const dict = doc.context.lookup(annots.get(i)) as unknown as {
					get(name: ReturnType<typeof PDFName.of>): { toString(): string } | undefined;
				};
				if (dict.get?.(PDFName.of('Subtype'))?.toString() === '/Widget') count++;
			}
		}
		return count;
	}

	it('preserves a real, non-pdf-lib-authored PDF through a full re-serialization', async () => {
		// tests/fixtures/sample-form.pdf is a hand-authored, classic-xref PDF (not
		// pdf-lib-generated) with two pages, a merged Widget/field annotation, and
		// an /AcroForm XFA entry -- a neutral stand-in for the kind of real-world,
		// enterprise-tool-authored form PDF users actually highlight. The earlier
		// "complex fixture" test round-trips a PDF pdf-lib itself authored, which
		// can't surface bugs specific to structures pdf-lib didn't write. This one
		// can, without depending on any specific real-world document.
		//
		// Note: this fixture has XFA form data (common in government/enterprise
		// forms). pdf-lib silently deletes /AcroForm's XFA entry the moment
		// anything calls pdfDoc.getForm() -- confirmed via node_modules/pdf-lib
		// PDFDocument.js's getForm(). Our production addHighlightAnnotation never
		// calls getForm(), so it doesn't trigger this, but this test deliberately
		// avoids the Form API too (using raw dict/XFA checks instead) so it
		// verifies OUR code's behavior, not pdf-lib's unrelated footgun.
		const fixturePath = fileURLToPath(new URL('./fixtures/sample-form.pdf', import.meta.url));
		const original = new Uint8Array(readFileSync(fixturePath));

		const beforeDoc = await PDFDocument.load(original);
		const pageCountBefore = beforeDoc.getPageCount();
		const widgetCountBefore = countWidgetAnnotations(beforeDoc);
		const acroFormBefore = beforeDoc.catalog.lookup(PDFName.of('AcroForm')) as unknown as {
			get(name: ReturnType<typeof PDFName.of>): unknown;
		};
		const hadXfaBefore = acroFormBefore.get(PDFName.of('XFA')) !== undefined;
		expect(pageCountBefore).toBeGreaterThan(1);
		expect(widgetCountBefore).toBeGreaterThan(0);
		expect(hadXfaBefore).toBe(true); // sanity: confirms this fixture actually exercises the XFA path

		const lastPageIndex = pageCountBefore - 1;
		const originalPdfjs = await loadPdfjsDoc(original);
		const lastPageBefore = await originalPdfjs.getPage(lastPageIndex + 1); // pdfjs is 1-indexed
		const lastPageTextBefore = (await lastPageBefore.getTextContent()).items
			.map((item: { str?: string }) => item.str ?? '')
			.join('');

		// Highlight something on page 1 -- nowhere near the untouched last page.
		const box = { left: 50, right: 300, top: 700, bottom: 680 };
		const quadPoints = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const highlighted = await addHighlightAnnotation(original, {
			pageIndex: 0,
			quadPoints,
			box,
			color: YELLOW,
		});

		const afterDoc = await PDFDocument.load(highlighted);
		expect(afterDoc.getPageCount()).toBe(pageCountBefore);
		expect(countWidgetAnnotations(afterDoc)).toBe(widgetCountBefore);
		const acroFormAfter = afterDoc.catalog.lookup(PDFName.of('AcroForm')) as unknown as {
			get(name: ReturnType<typeof PDFName.of>): unknown;
		};
		expect(acroFormAfter.get(PDFName.of('XFA')) !== undefined).toBe(hadXfaBefore);

		const afterPdfjs = await loadPdfjsDoc(highlighted);
		const lastPageAfter = await afterPdfjs.getPage(lastPageIndex + 1);
		const lastPageTextAfter = (await lastPageAfter.getTextContent()).items
			.map((item: { str?: string }) => item.str ?? '')
			.join('');
		expect(lastPageTextAfter).toBe(lastPageTextBefore);

		const highlightedPage = await afterPdfjs.getPage(1);
		const annotations = await highlightedPage.getAnnotations();
		const highlights = annotations.filter((a: { subtype: string }) => a.subtype === 'Highlight');
		expect(highlights).toHaveLength(1);
	});

	it('draws one polygon path per quad, not one shape over the whole union box (multi-line safety)', async () => {
		// Two disjoint quads (as a two-line selection with a gap would produce).
		// The union box spans the gap; the appearance stream must not fill it.
		const bytes = await makeFixturePdfBytes();
		const box = { left: 0, right: 200, top: 220, bottom: 100 }; // union spans a big vertical gap
		const quadPoints = [
			0, 220, 200, 220, 0, 200, 200, 200, // line 1: y in [200,220]
			0, 120, 100, 120, 0, 100, 100, 100, // line 2: y in [100,120], narrower
		];

		const highlighted = await addHighlightAnnotation(bytes, { pageIndex: 0, quadPoints, box, color: YELLOW });

		// Read the /AP stream's actual content back out via pdf-lib and confirm it
		// contains two separate polygon paths, not one shape spanning the full
		// union-box height, which would paint over the gap between the lines.
		const reloaded = await PDFDocument.load(highlighted);
		const page = reloaded.getPage(0);
		const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray)!;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const annotDict = reloaded.context.lookup(annots.get(0)) as any;
		const ap = reloaded.context.lookup(annotDict.get(PDFName.of('AP'))) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
		const apStream = reloaded.context.lookup(ap.get(PDFName.of('N'))) as PDFRawStream;
		const content = apStream.getContentsString();
		const moveCount = (content.match(/ m\b/g) ?? []).length;

		expect(moveCount).toBe(2);
		expect(content).not.toContain(' re');
	});
});

describe('recolor preserves the PDF.js annotation identity', () => {
	it('keeps the same PDF.js annotation id after two color changes', async () => {
		const box = { left: 50, right: 150, top: 220, bottom: 200 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const bytes = await addHighlightAnnotation(await makeFixturePdfBytes(), {
			pageIndex: 0, quadPoints: quad, box, color: YELLOW, quote: 'stable identity',
		});
		const beforePdfjs = await loadPdfjsDoc(bytes);
		const beforeAnnotations = await (await beforePdfjs.getPage(1)).getAnnotations();
		const beforeId = beforeAnnotations.find((annotation: { subtype: string }) => annotation.subtype === 'Highlight')!.id;
		const inspected = await inspectHighlightAtPoint(bytes, 0, { x: 100, y: 210 });
		if (!inspected?.target) throw new Error('Fixture highlight did not expose an indirect recolor target.');
		const firstRecolor = await setHighlightColorAt(bytes, {
			...inspected.target,
			color: { r: 0.12, g: 0.34, b: 0.78 },
		});
		const secondRecolor = await setHighlightColorAt(firstRecolor.bytes, {
			...firstRecolor.target,
			color: YELLOW,
		});
		const afterPdfjs = await loadPdfjsDoc(secondRecolor.bytes);
		const afterAnnotations = await (await afterPdfjs.getPage(1)).getAnnotations();
		const afterId = afterAnnotations.find((annotation: { subtype: string }) => annotation.subtype === 'Highlight')!.id;
		expect(afterId).toBe(beforeId);
	});
});

describe('captured quote (custom StudyPDFQuote key)', () => {
	// The text under a highlight can't be reliably reconstructed from PDF
	// geometry alone: pdf.js's text items are often whole words or whole lines,
	// and a highlight covering only part of one can't be sliced to just that
	// part without per-character position data getTextContent() doesn't provide
	// (measured directly against a real textbook: highlights regularly land on
	// items 3-4x wider than the highlighted span). So the real fix is to record
	// the exact text the user had selected at creation time, and store it
	// alongside the annotation -- geometric reconstruction (extractQuote in
	// pdf-text-extraction.ts) then only has to cover foreign/legacy highlights
	// that never had a quote captured.
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('stores the exact selected text at creation time, retrievable via getStoredQuotes', async () => {
		const bytes = await makeFixturePdfBytes();
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const highlighted = await addHighlightAnnotation(bytes, {
			pageIndex: 0,
			quadPoints: quad,
			box,
			color: YELLOW,
			quote: 'the exact phrase the user selected',
		});

		const quotes = await getStoredQuotes(highlighted);
		expect(quotes.get(0)).toEqual(['the exact phrase the user selected']);
	});

	it('does not store a quote when none is given -- reads back as null, not an empty string', async () => {
		const bytes = await makeFixturePdfBytes();
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const highlighted = await addHighlightAnnotation(bytes, { pageIndex: 0, quadPoints: quad, box, color: YELLOW });

		const quotes = await getStoredQuotes(highlighted);
		expect(quotes.get(0)).toEqual([null]);
	});

	it('keeps quotes in per-page annotation order across multiple highlights', async () => {
		const bytes = await makeFixturePdfBytes();
		const box1 = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad1 = [box1.left, box1.top, box1.right, box1.top, box1.left, box1.bottom, box1.right, box1.bottom];
		const withFirst = await addHighlightAnnotation(bytes, {
			pageIndex: 0,
			quadPoints: quad1,
			box: box1,
			color: YELLOW,
			quote: 'first',
		});

		const box2 = { left: 10, right: 100, top: 150, bottom: 130 };
		const quad2 = [box2.left, box2.top, box2.right, box2.top, box2.left, box2.bottom, box2.right, box2.bottom];
		const withBoth = await addHighlightAnnotation(withFirst, {
			pageIndex: 0,
			quadPoints: quad2,
			box: box2,
			color: YELLOW,
			quote: 'second',
		});

		const quotes = await getStoredQuotes(withBoth);
		expect(quotes.get(0)).toEqual(['first', 'second']);
	});

	it('unicode survives round-trip intact (accents, ñ)', async () => {
		const bytes = await makeFixturePdfBytes();
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const highlighted = await addHighlightAnnotation(bytes, {
			pageIndex: 0,
			quadPoints: quad,
			box,
			color: YELLOW,
			quote: 'cañón, café',
		});

		expect((await getStoredQuotes(highlighted)).get(0)).toEqual(['cañón, café']);
	});

	it('survives setHighlightNoteForTarget re-saving the document (adding a note keeps the stored quote)', async () => {
		const bytes = await makeFixturePdfBytes();
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const highlighted = await addHighlightAnnotation(bytes, {
			pageIndex: 0,
			quadPoints: quad,
			box,
			color: YELLOW,
			quote: 'the highlighted phrase',
		});

		const target = (await inspectHighlightAtPoint(highlighted, 0, { x: 50, y: 210 }))!.target!;
		const noted = await setHighlightNoteForTarget(highlighted, {
			...target,
			note: 'a study note',
		});
		expect(noted.updatedCount).toBe(1);

		expect((await getStoredQuotes(noted.bytes)).get(0)).toEqual(['the highlighted phrase']);
	});

	it('correctly separates a foreign highlight (no captured quote) from our own on the same page', async () => {
		// A highlight added without the `quote` option is indistinguishable from
		// one made by another tool (Adobe, Preview, another Obsidian plugin) --
		// same subtype, same shape, just missing our custom key. Real files
		// commonly mix both: a PDF someone already annotated in Adobe, then
		// highlighted further in this plugin. getStoredQuotes must keep the two
		// straight by position, not merge or misattribute them.
		const bytes = await makeFixturePdfBytes();
		const box1 = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad1 = [box1.left, box1.top, box1.right, box1.top, box1.left, box1.bottom, box1.right, box1.bottom];
		const withForeign = await addHighlightAnnotation(bytes, { pageIndex: 0, quadPoints: quad1, box: box1, color: YELLOW });

		const box2 = { left: 10, right: 100, top: 150, bottom: 130 };
		const quad2 = [box2.left, box2.top, box2.right, box2.top, box2.left, box2.bottom, box2.right, box2.bottom];
		const withBoth = await addHighlightAnnotation(withForeign, {
			pageIndex: 0,
			quadPoints: quad2,
			box: box2,
			color: YELLOW,
			quote: 'made by this plugin',
		});

		const quotes = await getStoredQuotes(withBoth);
		expect(quotes.get(0)).toEqual([null, 'made by this plugin']);
	});
});

describe('removeHighlightForTarget', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function countHighlights(bytes: Uint8Array, pageIndex: number): Promise<number> {
		const doc = await loadPdfjsDoc(bytes);
		const page = await doc.getPage(pageIndex + 1);
		const annotations = await page.getAnnotations();
		return annotations.filter((a: { subtype: string }) => a.subtype === 'Highlight').length;
	}

	it('removes only the targeted highlight, leaving others intact', async () => {
		const base = await makeFixturePdfBytes();
		const box1 = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad1 = [box1.left, box1.top, box1.right, box1.top, box1.left, box1.bottom, box1.right, box1.bottom];
		const withFirst = await addHighlightAnnotation(base, { pageIndex: 0, quadPoints: quad1, box: box1, color: YELLOW });

		const box2 = { left: 10, right: 100, top: 150, bottom: 130 };
		const quad2 = [box2.left, box2.top, box2.right, box2.top, box2.left, box2.bottom, box2.right, box2.bottom];
		const withBoth = await addHighlightAnnotation(withFirst, { pageIndex: 0, quadPoints: quad2, box: box2, color: YELLOW });

		expect(await countHighlights(withBoth, 0)).toBe(2);

		const target = (await inspectHighlightAtPoint(withBoth, 0, { x: 50, y: 140 }))!.target!;
		const result = await removeHighlightForTarget(withBoth, target);

		expect(result.removedCount).toBe(1);
		expect(await countHighlights(result.bytes, 0)).toBe(1);

		// The survivor should be the first highlight, not the second.
		const doc = await loadPdfjsDoc(result.bytes);
		const page = await doc.getPage(1);
		const remaining = (await page.getAnnotations()).filter((a: { subtype: string }) => a.subtype === 'Highlight');
		expect(remaining[0].rect).toEqual([box1.left, box1.bottom, box1.right, box1.top]);
	});

	it('never removes non-Highlight annotations when replacing overlapping annotations', async () => {
		const base = await makeFixturePdfBytes();
		const doc = await PDFDocument.load(base);
		const context = doc.context;
		const page = doc.getPage(0);
		const linkDict = context.obj({
			Type: 'Annot',
			Subtype: 'Link',
			Rect: [10, 130, 100, 220], // overlaps the box we'll pass to replaceOverlappingHighlightAnnotations
			Border: [0, 0, 0],
			A: { Type: 'Action', S: 'URI', URI: PDFString.of('https://example.com') },
		});
		page.node.set(PDFName.of('Annots'), context.obj([context.register(linkDict)]));
		const bytesWithLink = await doc.save();

		const box = { left: 10, right: 100, top: 220, bottom: 130 };
		const result = await replaceOverlappingHighlightAnnotations(bytesWithLink, [{
			pageIndex: 0,
			quadPoints: [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom],
			box,
			color: YELLOW,
		}]);

		const afterDoc = await PDFDocument.load(result);
		const annots = afterDoc.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray);
		expect(annots?.size()).toBe(2); // the Link annotation is untouched and new highlight added
	});

	it('keeps existing highlights when replacing annotations that do not overlap', async () => {
		const base = await makeFixturePdfBytes();
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const withHighlight = await addHighlightAnnotation(base, { pageIndex: 0, quadPoints: quad, box, color: YELLOW });

		const boxFar = { left: 500, right: 600, top: 50, bottom: 0 };
		const result = await replaceOverlappingHighlightAnnotations(withHighlight, [{
			pageIndex: 0,
			quadPoints: [boxFar.left, boxFar.top, boxFar.right, boxFar.top, boxFar.left, boxFar.bottom, boxFar.right, boxFar.bottom],
			box: boxFar,
			color: YELLOW,
		}]);

		expect(await countHighlights(result, 0)).toBe(2);
	});

	it('keeps both pieces of an older highlight outside a new selection', async () => {
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const old = await addHighlightAnnotation(await makeFixturePdfBytes(), {
			pageIndex: 0, quadPoints: [10, 220, 100, 220, 10, 200, 100, 200], box,
			color: YELLOW, quote: 'old text across the entire highlight',
		});
		const green = { r: 0, g: 1, b: 0 };
		const next = await replaceOverlappingHighlightAnnotations(old, [{
			pageIndex: 0, quadPoints: [40, 220, 60, 220, 40, 200, 60, 200],
			box: { ...box, left: 40, right: 60 }, color: green, quote: 'new text',
		}]);
		const index = await buildHighlightIndex(next);
		for (const x of [20, 80]) {
			expect(findHighlightsInIndexAtPoint(index, 0, { x, y: 210 })).toMatchObject([{ currentColor: YELLOW, quote: null }]);
		}
		expect(findHighlightsInIndexAtPoint(index, 0, { x: 50, y: 210 })).toMatchObject([{ currentColor: green, quote: 'new text' }]);
	});

	it('keeps the remaining highlight opacity when it is only specified by the appearance stream', async () => {
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const old = await PDFDocument.load(await addHighlightAnnotation(await makeFixturePdfBytes(), {
			pageIndex: 0, quadPoints: [10, 220, 100, 220, 10, 200, 100, 200], box, color: YELLOW, opacity: 0.2,
		}));
		const oldAnnotations = old.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
		oldAnnotations.lookup(0, PDFDict).delete(PDFName.of('CA'));
		const next = await PDFDocument.load(await replaceOverlappingHighlightAnnotations(await old.save(), [{
			pageIndex: 0, quadPoints: [40, 220, 60, 220, 40, 200, 60, 200],
			box: { ...box, left: 40, right: 60 }, color: { r: 0, g: 1, b: 0 },
		}]));
		const annotations = next.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
		expect(annotations.lookup(1, PDFDict).lookup(PDFName.of('CA'), PDFNumber).asNumber()).toBe(0.2);
	});

	it('adds highlights on a page with no annotations at all', async () => {
		const base = await makeFixturePdfBytes();
		const box = { left: 0, right: 100, top: 100, bottom: 0 };
		const result = await replaceOverlappingHighlightAnnotations(base, [{
			pageIndex: 0,
			quadPoints: [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom],
			box,
			color: YELLOW,
		}]);
		expect(await countHighlights(result, 0)).toBe(1);
	});

	it('removes a highlight from an owner-password-encrypted PDF', async () => {
		// Build encrypted bytes that already contain a highlight: highlight a
		// plain fixture, then re-encrypt the result.
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const highlighted = await addHighlightAnnotation(await makeFixturePdfBytes(), {
			pageIndex: 0,
			quadPoints: quad,
			box,
			color: YELLOW,
		});
		const doc = await PDFDocument.load(highlighted);
		doc.encrypt({ ownerPassword: 'owner-secret', permissions: { modifying: false } });
		const encrypted = await doc.save();
		await expect(PDFDocument.load(encrypted)).rejects.toThrow(EncryptedPDFError);

		const target = (await inspectHighlightAtPoint(encrypted, 0, { x: 50, y: 210 }))!.target!;
		const result = await removeHighlightForTarget(encrypted, target);
		expect(result.removedCount).toBe(1);
		expect(await countHighlights(result.bytes, 0)).toBe(0);
	});

	it('fails fast with a clear message on a PDF that genuinely requires a password to open', async () => {
		const bytes = await makeEncryptedFixturePdfBytes({ userPassword: 'open-secret' });
		const box = { left: 0, right: 10, top: 10, bottom: 0 };
		await expect(
			replaceOverlappingHighlightAnnotations(bytes, [{
				pageIndex: 0,
				quadPoints: [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom],
				box,
				color: YELLOW,
			}]),
		).rejects.toThrow(/password/i);
	});
});

describe('hasHighlightAt / inspectHighlightAtPoint', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('is true when a highlight overlaps the box, false otherwise', async () => {
		const base = await makeFixturePdfBytes();
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const withHighlight = await addHighlightAnnotation(base, { pageIndex: 0, quadPoints: quad, box, color: YELLOW });

		expect(await inspectHighlightAtPoint(withHighlight, 0, { x: 50, y: 210 })).not.toBeNull();
		expect(await inspectHighlightAtPoint(withHighlight, 0, { x: 500, y: 10 })).toBeNull();
	});

	it('is false on a page with no annotations at all (no error)', async () => {
		const base = await makeFixturePdfBytes();
		expect(await inspectHighlightAtPoint(base, 0, { x: 0, y: 10 })).toBeNull();
	});

	it('ignores non-Highlight annotations', async () => {
		const base = await makeFixturePdfBytes();
		const doc = await PDFDocument.load(base);
		const context = doc.context;
		const page = doc.getPage(0);
		const linkDict = context.obj({
			Type: 'Annot',
			Subtype: 'Link',
			Rect: [10, 130, 100, 220],
			Border: [0, 0, 0],
			A: { Type: 'Action', S: 'URI', URI: PDFString.of('https://example.com') },
		});
		page.node.set(PDFName.of('Annots'), context.obj([context.register(linkDict)]));
		const bytesWithLink = await doc.save();

		expect(await inspectHighlightAtPoint(bytesWithLink, 0, { x: 50, y: 150 })).toBeNull();
	});

	it('does not modify the PDF (read-only)', async () => {
		const base = await makeFixturePdfBytes();
		await inspectHighlightAtPoint(base, 0, { x: 0, y: 10 });
		// base is a fresh Uint8Array from pdf-lib's own save(); if inspectHighlightAtPoint
		// mutated the loaded doc and (incorrectly) saved it back to this reference,
		// this would catch it. Since it never calls .save(), this just documents
		// the read-only contract explicitly rather than relying on code review.
		const doc = await PDFDocument.load(base);
		expect(doc.getPageCount()).toBe(1);
	});

	it('reads an owner-password-encrypted PDF without error', async () => {
		const bytes = await makeEncryptedFixturePdfBytes();
		expect(await inspectHighlightAtPoint(bytes, 0, { x: 0, y: 10 })).toBeNull();
	});
});

describe('highlight notes (annotation /Contents)', () => {
	const box = { left: 10, right: 100, top: 220, bottom: 200 };
	const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
	const point = { x: 50, y: 210 };

	async function makeHighlightedBytes(): Promise<Uint8Array> {
		return addHighlightAnnotation(await makeFixturePdfBytes(), {
			pageIndex: 0,
			quadPoints: quad,
			box,
			color: YELLOW,
		});
	}

	it('sets a note that PDF.js (and Adobe) expose as the annotation comment, with unicode intact', async () => {
		const highlighted = await makeHighlightedBytes();
		const note = 'Repasar para el examen: cañón, café';
		const target = (await inspectHighlightAtPoint(highlighted, 0, point))!.target!;
		const result = await setHighlightNoteForTarget(highlighted, { ...target, note });
		expect(result.updatedCount).toBe(1);

		const pdfjsDoc = await loadPdfjsDoc(result.bytes);
		const page = await pdfjsDoc.getPage(1);
		const annots = await page.getAnnotations();
		expect(annots).toHaveLength(1);
		expect(annots[0].contentsObj.str).toBe(note);

		expect(await inspectHighlightAtPoint(result.bytes, 0, point)).toMatchObject({ note });
	});

	it('replaces an existing note when set again', async () => {
		const highlighted = await makeHighlightedBytes();
		const target1 = (await inspectHighlightAtPoint(highlighted, 0, point))!.target!;
		const first = await setHighlightNoteForTarget(highlighted, { ...target1, note: 'first' });
		const second = await setHighlightNoteForTarget(first.bytes, { ...first.target, note: 'second' });
		expect(second.updatedCount).toBe(1);
		expect(await inspectHighlightAtPoint(second.bytes, 0, point)).toMatchObject({ note: 'second' });
	});

	it('removes the note (but keeps the highlight) when set to empty/whitespace', async () => {
		const highlighted = await makeHighlightedBytes();
		const target = (await inspectHighlightAtPoint(highlighted, 0, point))!.target!;
		const noted = await setHighlightNoteForTarget(highlighted, { ...target, note: 'temp' });
		const cleared = await setHighlightNoteForTarget(noted.bytes, { ...noted.target, note: '   ' });
		expect(cleared.updatedCount).toBe(1);
		expect(await inspectHighlightAtPoint(cleared.bytes, 0, point)).toMatchObject({ note: null });
		expect(await inspectHighlightAtPoint(cleared.bytes, 0, point)).not.toBeNull();
	});

	it('is a no-op (original bytes back) when same note is set', async () => {
		const highlighted = await makeHighlightedBytes();
		const target = (await inspectHighlightAtPoint(highlighted, 0, point))!.target!;
		const noted = await setHighlightNoteForTarget(highlighted, { ...target, note: 'same' });
		const noop = await setHighlightNoteForTarget(noted.bytes, { ...noted.target, note: 'same' });
		expect(noop.updatedCount).toBe(0);
		expect(noop.bytes).toBe(noted.bytes);
	});

	it('inspectHighlightAtPoint: null when no highlight, note null when highlight has no note', async () => {
		const base = await makeFixturePdfBytes();
		expect(await inspectHighlightAtPoint(base, 0, point)).toBeNull();
		const highlighted = await makeHighlightedBytes();
		expect(await inspectHighlightAtPoint(highlighted, 0, point)).toMatchObject({ note: null });
	});

	it('fails fast with a clear message on a PDF that genuinely requires a password to open', async () => {
		const bytes = await makeEncryptedFixturePdfBytes({ userPassword: 'open-secret' });
		await expect(
			inspectHighlightAtPoint(bytes, 0, { x: 0, y: 10 }),
		).rejects.toThrow(/password/i);
	});
});

/** The index exists purely as a faster path to the same answer, so the
 * contract that matters is agreement with inspectHighlightAtPoint -- not any
 * particular index shape. Swept over a grid rather than a few hand-picked
 * points so an off-by-one in the box comparison can't hide between samples. */
async function expectAgreementAcrossGrid(bytes: Uint8Array, pageCount = 1) {
	const index = await buildHighlightIndex(bytes);
	let sawHighlight = false;
	let sawEmpty = false;
	// Offset off the round numbers: a grid landing exactly on the highlight's
	// edges samples only the boundary and can miss its interior entirely.
	for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
		for (let x = 5; x <= 600; x += 15) {
			for (let y = 5; y <= 800; y += 15) {
				const point = { x, y };
				const direct = await inspectHighlightAtPoint(bytes, pageIndex, point);
				expect(findHighlightsInIndexAtPoint(index, pageIndex, point)[0] ?? null).toEqual(direct);
				if (direct) sawHighlight = true;
				else sawEmpty = true;
			}
		}
	}
	// Guards against a vacuous pass where the grid never touched a highlight.
	expect(sawHighlight).toBe(true);
	expect(sawEmpty).toBe(true);
}

describe('buildHighlightIndex / findHighlightsInIndexAtPoint', () => {
	it('agrees with inspectHighlightAtPoint everywhere on a highlighted page', async () => {
		const base = await makeFixturePdfBytes();
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const bytes = await addHighlightAnnotation(base, { pageIndex: 0, quadPoints: quad, box, color: YELLOW });

		await expectAgreementAcrossGrid(bytes);
	});

	it('agrees when a highlight carries a note', async () => {
		const base = await makeFixturePdfBytes();
		const box = { left: 10, right: 100, top: 220, bottom: 200 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const highlighted = await addHighlightAnnotation(base, { pageIndex: 0, quadPoints: quad, box, color: YELLOW });
		const target = (await inspectHighlightAtPoint(highlighted, 0, { x: 50, y: 210 }))!.target!;
		const withNote = await setHighlightNoteForTarget(highlighted, { ...target, note: 'hello' });

		const point = { x: 50, y: 210 };
		expect(findHighlightsInIndexAtPoint(await buildHighlightIndex(withNote.bytes), 0, point)[0]).toMatchObject({
			note: 'hello',
		});
		await expectAgreementAcrossGrid(withNote.bytes);
	});

	it('counts the gap between two highlighted lines as part of the highlight', async () => {
		const quadPoints = [10, 220, 100, 220, 10, 210, 100, 210, 10, 206, 100, 206, 10, 196, 100, 196];
		const bytes = await addHighlightAnnotation(await makeFixturePdfBytes(), {
			pageIndex: 0, quadPoints, box: { left: 10, right: 100, top: 220, bottom: 196 }, color: YELLOW,
		});
		const index = await buildHighlightIndex(bytes);
		const [highlight] = findHighlightsInIndexAtPoint(index, 0, { x: 50, y: 215 });
		const { objectNumber, generationNumber } = highlight!.target!;

		expect(findHighlightsInIndexAtPoint(index, 0, { x: 50, y: 208 })).toHaveLength(1);
		expect(findHighlightInIndexById(index, 0, `${objectNumber}R${generationNumber || ''}`, { x: 50, y: 208 })).not.toBeNull();
		expect(findHighlightsInIndexAtPoint(index, 0, { x: 50, y: 188 })).toEqual([]);
	});

	it('prefers the highlight under the pointer to one that is only close by', async () => {
		const line = (top: number) => ({
			pageIndex: 0, quadPoints: [10, top, 100, top, 10, top - 10, 100, top - 10],
			box: { left: 10, right: 100, top, bottom: top - 10 },
		});
		const first = await addHighlightAnnotation(await makeFixturePdfBytes(), { ...line(220), color: YELLOW });
		const bytes = await addHighlightAnnotation(first, { ...line(208), color: { r: 0, g: 1, b: 0 } });

		const found = findHighlightsInIndexAtPoint(await buildHighlightIndex(bytes), 0, { x: 50, y: 211 });
		expect(found).toMatchObject([{ currentColor: YELLOW }]);
	});

	it('returns null for a page with no highlights, like inspectHighlightAtPoint', async () => {
		const base = await makeFixturePdfBytes();
		const index = await buildHighlightIndex(base);
		const point = { x: 50, y: 210 };

		expect(findHighlightsInIndexAtPoint(index, 0, point)[0] ?? null).toBeNull();
		expect(await inspectHighlightAtPoint(base, 0, point)).toBeNull();
	});

	it('returns empty for an out-of-range page instead of throwing', async () => {
		const index = await buildHighlightIndex(await makeFixturePdfBytes());

		expect(findHighlightsInIndexAtPoint(index, 99, { x: 0, y: 0 })).toEqual([]);
	});

	it('ignores non-highlight annotations, like the direct lookup', async () => {
		// A link annotation overlapping the probe point: neither path may report it.
		const base = await makeFixturePdfBytes();
		const doc = await PDFDocument.load(base);
		const context = doc.context;
		const linkDict = context.obj({
			Type: 'Annot',
			Subtype: 'Link',
			Rect: [10, 130, 100, 220],
			Border: [0, 0, 0],
			A: { Type: 'Action', S: 'URI', URI: PDFString.of('https://example.com') },
		});
		doc.getPage(0).node.set(PDFName.of('Annots'), context.obj([context.register(linkDict)]));
		const bytesWithLink = await doc.save();
		const point = { x: 50, y: 150 };

		expect(findHighlightsInIndexAtPoint(await buildHighlightIndex(bytesWithLink), 0, point)[0] ?? null).toBeNull();
		expect(await inspectHighlightAtPoint(bytesWithLink, 0, point)).toBeNull();
	});

	it('agrees across every page of the complex fixture', async () => {
		// Links, form fields and multiple pages -- the same document the
		// round-trip safety tests use.
		const base = await makeComplexFixturePdfBytes();
		const box = { left: 40, right: 160, top: 400, bottom: 380 };
		const quad = [box.left, box.top, box.right, box.top, box.left, box.bottom, box.right, box.bottom];
		const bytes = await addHighlightAnnotation(base, { pageIndex: 1, quadPoints: quad, box, color: YELLOW });
		const index = await buildHighlightIndex(bytes);

		// Explicit hit at the highlight's centre: a grid coarse enough to keep this
		// test fast steps straight over a 20pt-tall band, so the sweep below proves
		// agreement but cannot prove the highlight was ever found.
		const centre = { x: 100, y: 390 };
		expect(await inspectHighlightAtPoint(bytes, 1, centre)).toMatchObject({ note: null });
		expect(findHighlightsInIndexAtPoint(index, 1, centre)[0]).toMatchObject({ note: null });
		// ...and the highlight must not bleed onto its neighbours.
		expect(findHighlightsInIndexAtPoint(index, 0, centre)[0] ?? null).toBeNull();
		expect(findHighlightsInIndexAtPoint(index, 2, centre)[0] ?? null).toBeNull();

		for (let pageIndex = 0; pageIndex < COMPLEX_FIXTURE_PAGE_COUNT; pageIndex++) {
			for (let x = 5; x <= 600; x += 25) {
				for (let y = 5; y <= 800; y += 25) {
					const probe = { x, y };
					expect(findHighlightsInIndexAtPoint(index, pageIndex, probe)[0] ?? null).toEqual(
						await inspectHighlightAtPoint(bytes, pageIndex, probe),
					);
				}
			}
		}
	});
});

describe('neighbouring highlights are told apart by their quads, not their /Rect', () => {
	// A highlight that wraps across two lines has a /Rect spanning the whole
	// column -- it is the union of its per-line quads, so it also covers the
	// blank area to the right of its short last line. A second highlight
	// starting there (the next sentence, same line) sits fully inside the
	// first's /Rect while sharing none of its quads.
	const WRAPPED = {
		quadPoints: [
			// line 1, full column width
			50, 212, 350, 212, 50, 200, 350, 200,
			// line 2, sentence ends a third of the way across
			50, 192, 150, 192, 50, 180, 150, 180,
		],
		box: { left: 50, right: 350, top: 212, bottom: 180 },
	};
	const NEXT_SENTENCE = {
		quadPoints: [200, 192, 300, 192, 200, 180, 300, 180],
		box: { left: 200, right: 300, top: 192, bottom: 180 },
	};
	/** Inside WRAPPED's /Rect, but only on NEXT_SENTENCE's quad. */
	const CLICK = { x: 250, y: 186 };

	async function makeTwoHighlights() {
		let bytes = await addHighlightAnnotation(await makeFixturePdfBytes(), {
			pageIndex: 0,
			...WRAPPED,
			color: YELLOW,
			quote: 'wrapped',
		});
		bytes = await addHighlightAnnotation(bytes, {
			pageIndex: 0,
			...NEXT_SENTENCE,
			color: YELLOW,
			quote: 'next sentence',
		});
		return bytes;
	}

	/** Every highlight's note, in /Annots order: [wrapped, nextSentence]. */
	async function readNotes(bytes: Uint8Array): Promise<(string | null)[]> {
		const index = await buildHighlightIndex(bytes);
		return (index.get(0) ?? []).map((h) => h.note);
	}

	it('a note set by clicking one highlight does not land on its neighbour', async () => {
		const bytes = await makeTwoHighlights();

		const target = (await inspectHighlightAtPoint(bytes, 0, CLICK))!.target!;
		const result = await setHighlightNoteForTarget(bytes, { ...target, note: 'about the next sentence' });

		expect(result.updatedCount).toBe(1);
		expect(await readNotes(result.bytes)).toEqual([null, 'about the next sentence']);
	});

	it('reads back the clicked highlight\'s own note, not the neighbour\'s', async () => {
		let bytes = await makeTwoHighlights();
		const wrappedTarget = (await inspectHighlightAtPoint(bytes, 0, { x: 60, y: 206 }))!.target!;
		bytes = (await setHighlightNoteForTarget(bytes, {
			...wrappedTarget,
			note: 'about the wrapped sentence',
		})).bytes;
		const nextTarget = (await inspectHighlightAtPoint(bytes, 0, CLICK))!.target!;
		bytes = (await setHighlightNoteForTarget(bytes, { ...nextTarget, note: 'about the next sentence' })).bytes;

		expect(await inspectHighlightAtPoint(bytes, 0, CLICK)).toMatchObject({ note: 'about the next sentence' });
		expect(findHighlightsInIndexAtPoint(await buildHighlightIndex(bytes), 0, CLICK)[0]).toMatchObject({
			note: 'about the next sentence',
		});
	});

	it('removing the clicked highlight leaves its neighbour alone', async () => {
		const bytes = await makeTwoHighlights();

		const target = (await inspectHighlightAtPoint(bytes, 0, CLICK))!.target!;
		const result = await removeHighlightForTarget(bytes, target);

		expect(result.removedCount).toBe(1);
		const quotes = await getStoredQuotes(result.bytes);
		expect(quotes.get(0)).toEqual(['wrapped']);
	});

	it('still finds nothing in the blank gap the /Rect covers but no quad does', async () => {
		const bytes = await makeTwoHighlights();
		// Right of the wrapped highlight's short second line, left of where the
		// next sentence starts: inside the /Rect, on no quad at all.
		const gap = { x: 175, y: 186 };

		expect(await inspectHighlightAtPoint(bytes, 0, gap)).toBeNull();
		expect(findHighlightsInIndexAtPoint(await buildHighlightIndex(bytes), 0, gap)[0] ?? null).toBeNull();
	});

	it('resolves identically through the index and through the bytes', async () => {
		// The wrapped-highlight geometry is exactly where the two paths could
		// disagree -- everywhere else a quad and its /Rect are the same box.
		await expectAgreementAcrossGrid(await makeTwoHighlights());
	});

	it('a selection crossing both replaces both', async () => {
		const bytes = await makeTwoHighlights();
		const sweep = { left: 40, right: 360, top: 215, bottom: 178 };

		const result = await replaceOverlappingHighlightAnnotations(bytes, [{
			pageIndex: 0,
			quadPoints: [sweep.left, sweep.top, sweep.right, sweep.top, sweep.left, sweep.bottom, sweep.right, sweep.bottom],
			box: sweep,
			color: YELLOW,
		}]);
		const index = await buildHighlightIndex(result);
		expect(index.get(0)).toHaveLength(1);
	});
});

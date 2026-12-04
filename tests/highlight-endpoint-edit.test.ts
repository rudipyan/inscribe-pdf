import { expect, it } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFHexString } from '@cantoo/pdf-lib';
import { addHighlightsToDoc, applyUndoPatchToDoc, buildHighlightIndexFromDoc, resizeHighlightInDoc } from '../src/annotate';

it('keeps the annotation reference, comment and color through resize, undo, redo and save', async () => {
	const doc = await PDFDocument.create();
	doc.addPage();
	const original = { box: { left: 10, bottom: 20, right: 30, top: 40 },
		quadPoints: [10, 40, 30, 40, 10, 20, 30, 20], quote: 'first' };
	const color = { r: 1, g: 0.75, b: 0 };
	const ref = addHighlightsToDoc(doc, null, [{ ...original, pageIndex: 0, color, opacity: 0.7 }]).addedRefs[0]!;
	const dict = doc.context.lookup(ref, PDFDict);
	dict.set(PDFName.of('Contents'), PDFHexString.fromText('My comment'));
	const target = buildHighlightIndexFromDoc(doc, 'local').get(0)![0]!.target!;
	const edit = { box: { ...original.box, right: 60 }, quadPoints: [10, 40, 60, 40, 10, 20, 60, 20], quote: 'first and second' };
	const patches = resizeHighlightInDoc(doc, null, target, edit);
	expect(() => resizeHighlightInDoc(doc, null, target, edit)).toThrow(/geometry changed/);
	const inspect = (model: typeof doc) => buildHighlightIndexFromDoc(model, 'local').get(0)![0]!;
	expect(inspect(doc)).toMatchObject({ quote: edit.quote, note: 'My comment', currentColor: color, quoteRects: [edit.box] });
	applyUndoPatchToDoc(doc, null, patches, 'undo');
	expect(inspect(doc)).toMatchObject({ quote: original.quote, quoteRects: [original.box], target });
	applyUndoPatchToDoc(doc, null, patches, 'redo');
	const saved = await PDFDocument.load(await doc.save());
	expect(inspect(saved)).toMatchObject({ quote: edit.quote, note: 'My comment', currentColor: color,
		target: { objectNumber: ref.objectNumber, generationNumber: ref.generationNumber } });
	expect(saved.context.lookup(ref, PDFDict).get(PDFName.of('CA'))?.toString()).toBe('0.7');
});

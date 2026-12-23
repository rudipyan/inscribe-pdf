import { expect, it, vi } from 'vitest';
import { enforcePdfCanvasBudget, pdfCanvasBudget } from '../src/pdf-canvas-budget';

it('releases the farthest finished canvases while protecting visible, adjacent and rendering pages', () => {
	const pages = [1, 2, 3, 4, 5, 6, 7].map((id) => ({
		id, canvas: { width: 100, height: 100 }, renderingState: id === 7 ? 1 : 3, reset: vi.fn(),
	}));
	enforcePdfCanvasBudget(pages, new Set([3, 4]), 200_000);
	expect(pages.filter((page) => page.reset.mock.calls.length).map(({ id }) => id)).toEqual([1, 6]);
	expect(pages[5]!.reset).toHaveBeenCalledWith({
		keepAnnotationLayer: true, keepAnnotationEditorLayer: true, keepXfaLayer: true, keepTextLayer: true,
	});
});

it('keeps as many pages on an iPad, whose page images are larger, as on a phone', () => {
	const kept = (megabytesPerPage: number, isTablet: boolean) => {
		const pages = Array.from({ length: 10 }, (_, index) => ({
			id: index + 1, canvas: { width: megabytesPerPage * 256, height: 1024 }, renderingState: 3, reset: vi.fn(),
		}));
		enforcePdfCanvasBudget(pages, new Set([10]), pdfCanvasBudget(isTablet));
		return pages.filter((page) => !page.reset.mock.calls.length).length;
	};
	expect(kept(8, false)).toBe(8);
	expect(kept(16, true)).toBe(10); // Upright: everything the viewer itself keeps.
	expect(kept(20, true)).toBe(8); // Sideways or zoomed, the largest image PDF.js makes.
});

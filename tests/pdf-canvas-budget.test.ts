import { expect, it, vi } from 'vitest';
import { enforcePdfCanvasBudget } from '../src/pdf-canvas-budget';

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

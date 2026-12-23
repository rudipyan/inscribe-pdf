import type { PdfBox } from '../geometry';
import type { ActivePdfView } from '../obsidian-pdf-internals';
import type { PopupAnchor } from './icon-popup';

const GAP_PX = 8;
/** Beyond this distance the menu would open too far from the finger or pointer. */
const MAX_DISTANCE_PX = 160;

/** Top and bottom of a highlight's lines on screen, or null when they are unknown. */
export function highlightScreenBounds(
	view: ActivePdfView,
	pageIndex: number,
	boxes: readonly PdfBox[],
): { top: number; bottom: number } | null {
	const page = boxes.length ? view.getPageElement(pageIndex) : null;
	if (!page) return null;
	const viewport = view.getPageViewport(pageIndex) as { convertToViewportPoint?: (x: number, y: number) => number[] };
	if (!viewport.convertToViewportPoint) return null;
	const originTop = page.getBoundingClientRect().top;
	const edges = boxes.flatMap((box) => [
		viewport.convertToViewportPoint!(box.left, box.top)[1]!,
		viewport.convertToViewportPoint!(box.right, box.bottom)[1]!,
	]);
	return { top: originTop + Math.min(...edges), bottom: originTop + Math.max(...edges) };
}

/** Opens the menu just below or above the highlight, so its lines stay readable.
 * A side that ends far from the click uses the click itself. */
export function highlightMenuAnchor(
	click: { x: number; y: number },
	bounds: { top: number; bottom: number } | null,
): PopupAnchor {
	const near = (edge: number | undefined) => edge !== undefined && Math.abs(edge - click.y) <= MAX_DISTANCE_PX ? edge : click.y;
	return { x: click.x, y: near(bounds?.bottom) + GAP_PX, aboveY: near(bounds?.top) - GAP_PX };
}

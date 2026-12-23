import type { PdfBox } from '../geometry';
import type { ActivePdfView } from '../obsidian-pdf-internals';
import { caretPointInTextLayer, type PencilCaretPoint } from '../pencil-caret';

type Point = { x: number; y: number };

/** Recover the nearest glyph boundary even when a rendered annotation covers the text. */
function boundaryAt(layer: HTMLElement, point: Point, allowLayerScan = true): PencilCaretPoint | null {
	const doc = layer.ownerDocument;
	const direct = caretPointInTextLayer(doc, layer, point.x, point.y);
	if (direct) return direct;
	const hit = doc.elementsFromPoint(point.x, point.y)
		.find(el => el.matches('span') && layer.contains(el) && !el.firstElementChild);
	if (!hit && !allowLayerScan) return null;
	const walker = doc.createTreeWalker(hit ?? layer, 4);
	const range = doc.createRange();
	let nearest: PencilCaretPoint | null = null;
	let distance = Infinity;
	while (walker.nextNode()) {
		const node = walker.currentNode as Text;
		range.selectNodeContents(node);
		const rect = range.getBoundingClientRect();
		if (!rect.width || point.y < rect.top || point.y > rect.bottom ||
			point.x < rect.left - 2 || point.x > rect.right + 2) continue;
		for (let offset = 0; offset <= node.length; offset++) {
			range.setStart(node, offset);
			range.collapse(true);
			const caret = range.getBoundingClientRect();
			const dx = Math.abs(point.x - caret.left);
			if (caret.height && dx < distance) {
				nearest = { node, offset };
				distance = dx;
			}
		}
	}
	return nearest;
}

export function showHighlightEndpoints(
	popup: HTMLElement, view: ActivePdfView, page: number, boxes: readonly PdfBox[],
	save: (range: Range) => void,
): (() => void) | undefined {
	const layer = view.getPageElement(page);
	if (!layer || !boxes.length) return;
	const doc = popup.ownerDocument;
	const win = doc.defaultView;
	if (!win) return;
	const ends = [boxes[0]!, boxes[boxes.length - 1]!];
	const getEdge = (index: number, right: boolean): Point | null => {
		if (!layer.isConnected || view.getPageElement(page) !== layer) return null;
		const viewport = view.getPageViewport(page) as { convertToViewportPoint?: (x: number, y: number) => number[] };
		if (!viewport.convertToViewportPoint) return null;
		const origin = layer.getBoundingClientRect();
		const box = ends[index]!;
		const a = viewport.convertToViewportPoint(box.left, box.top);
		const b = viewport.convertToViewportPoint(box.right, box.bottom);
		return { x: origin.left + (right ? Math.max(a[0]!, b[0]!) : Math.min(a[0]!, b[0]!)),
			y: origin.top + (a[1]! + b[1]!) / 2 };
	};
	// Determine reading direction independently on the first and last line.
	const endpoints = ends.map((_, index) => {
		const left = getEdge(index, false), right = getEdge(index, true);
		if (!left || !right) return null;
		const l = boundaryAt(layer, left), r = boundaryAt(layer, right);
		if (!l || !r) return null;
		const range = doc.createRange();
		range.setStart(l.node, l.offset);
		range.collapse(true);
		const useRight = range.comparePoint(r.node, r.offset) < 0 ? index === 0 : index === 1;
		return { point: useRight ? right : left, caret: useRight ? r : l, right: useRight };
	});
	if (!endpoints[0] || !endpoints[1]) return;
	const updates: (() => void)[] = [];
	const cleanup: (() => void)[] = [];

	for (const index of [0, 1]) {
		const end = endpoints[index]!;
		let edge = end.point;
		const fixed = endpoints[1 - index]!.caret;
		const handle = popup.createDiv({ cls: 'study-pdf-highlight-endpoint' });
		handle.setAttribute('aria-label', index ? 'Drag highlight end' : 'Drag highlight start');
		const position = (point: Point) => handle.setCssStyles({ left: point.x + 'px', top: point.y + 'px' });
		position(edge);
		let drag: { id: number; x: number; y: number } | null = null;
		const previews: HTMLElement[] = [];
		const clearPreview = () => { for (const element of previews.splice(0)) element.remove(); };
		/** What the preview shows, and what is saved when the drag ends off the text. */
		let shown: { point: Point; range: Range } | null = null;
		const resolve = (evt: PointerEvent, allowLayerScan = false) => {
			if (!drag || view.getPageElement(page) !== layer || !layer.isConnected || !layer.contains(fixed.node)) return null;
			const point = { x: edge.x + evt.clientX - drag.x, y: edge.y + evt.clientY - drag.y };
			const focus = boundaryAt(layer, point, allowLayerScan);
			if (!focus) return shown;
			const range = doc.createRange();
			const [start, end] = index ? [fixed, focus] : [focus, fixed];
			range.setStart(start.node, start.offset);
			range.setEnd(end.node, end.offset);
			if (range.collapsed) return null;
			return { point, range };
		};
		handle.addEventListener('pointerdown', evt => {
			if (drag || !evt.isPrimary || evt.button !== 0) return;
			evt.stopPropagation(); evt.preventDefault();
			drag = { id: evt.pointerId, x: evt.clientX, y: evt.clientY };
			handle.setPointerCapture(evt.pointerId);
		});
		let frame = 0;
		let latest: PointerEvent | null = null;
		const paint = () => {
			frame = 0;
			if (!latest || !popup.isConnected) return;
			const result = resolve(latest);
			latest = null;
			if (!result || result === shown) return;
			shown = result;
			const rects = Array.from(result.range.getClientRects()).filter(rect => rect.width && rect.height);
			position(result.point);
			for (const [i, rect] of rects.entries()) {
				const el = previews[i] ?? popup.createDiv({ cls: 'study-pdf-endpoint-preview' });
				previews[i] = el;
				el.setCssStyles({ left: rect.left + 'px', top: rect.top + 'px',
					width: rect.width + 'px', height: rect.height + 'px' });
			}
			for (const el of previews.splice(rects.length)) el.remove();
		};
		handle.addEventListener('pointermove', evt => {
			if (evt.pointerId !== drag?.id) return;
			evt.stopPropagation();
			latest = evt;
			if (!frame) frame = win.requestAnimationFrame(paint);
		});
		const reset = () => {
			drag = null;
			latest = null;
			shown = null;
			if (frame) win.cancelAnimationFrame(frame);
			frame = 0;
			clearPreview();
			position(edge);
		};
		cleanup.push(reset);
		updates.push(() => {
			const current = getEdge(index, end.right);
			handle.hidden = !current;
			if (current) edge = current;
			reset();
		});
		handle.addEventListener('lostpointercapture', reset);
		handle.addEventListener('pointercancel', reset);
		handle.addEventListener('pointerup', evt => {
			if (!drag || evt.pointerId !== drag.id) return;
			evt.stopPropagation(); evt.preventDefault();
			const result = Math.hypot(evt.clientX - drag.x, evt.clientY - drag.y) >= 2 ? resolve(evt, true) : null;
			reset();
			if (result) save(result.range);
		});
	}
	const update = () => updates.forEach(reposition => reposition());
	doc.addEventListener('scroll', update, true);
	doc.defaultView?.addEventListener('resize', update);
	return () => {
		cleanup.forEach(reset => reset());
		doc.removeEventListener('scroll', update, true);
		doc.defaultView?.removeEventListener('resize', update);
	};
}

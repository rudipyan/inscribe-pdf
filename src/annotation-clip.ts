export interface ClipRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

const percent = (value: number) => `${+(value * 100).toFixed(4)}%`;

/** One CSS polygon covering the same rectangles as an SVG clip path, or null
 * when none of them has an area. Sizes are fractions of the clipped element.
 * The outline runs around each rectangle and then back through their starting
 * corners, so the lines joining them are crossed twice and enclose nothing. */
export function clipPolygon(rects: readonly ClipRect[]): string | null {
	const solid = rects.filter((rect) => Number.isFinite(rect.x) && Number.isFinite(rect.y) && rect.width > 0 && rect.height > 0);
	if (!solid.length) return null;
	const corner = (x: number, y: number) => `${percent(x)} ${percent(y)}`;
	const starts = solid.map(({ x, y }) => corner(x, y));
	const outline = solid.flatMap(({ x, y, width, height }, index) => [
		starts[index]!, corner(x + width, y), corner(x + width, y + height), corner(x, y + height), starts[index]!,
	]);
	return `polygon(${[...outline, ...starts.slice(0, -1).reverse()].join(', ')})`;
}

/** PDF.js clips each annotation that spans several lines with an SVG clip path.
 * WebKit has no fast way to draw one made of several shapes, and a page of such
 * highlights brings scrolling and zooming on iPad down to a few frames a
 * second. The same shape as a CSS polygon keeps 60. The SVG itself stays: its
 * rectangles are still the source for the outline of a selected highlight. */
export function drawClipsAsPolygons(layer: Pick<ParentNode, 'querySelectorAll'>): void {
	for (const svg of Array.from(layer.querySelectorAll('svg.quadrilateralsContainer'))) {
		const section = svg.parentElement;
		if (!section?.style.clipPath.startsWith('url(')) continue;
		const size = (rect: Element, name: string) => Number(rect.getAttribute(name));
		const clipPath = clipPolygon(Array.from(svg.querySelectorAll('clipPath rect'), (rect) => ({
			x: size(rect, 'x'), y: size(rect, 'y'), width: size(rect, 'width'), height: size(rect, 'height'),
		})));
		if (clipPath) section.setCssStyles({ clipPath });
	}
}

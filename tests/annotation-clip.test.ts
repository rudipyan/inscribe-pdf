import { describe, expect, it } from 'vitest';
import { clipPolygon, drawClipsAsPolygons } from '../src/annotation-clip';

type Rect = { x: number; y: number; width: number; height: number };

/** Nonzero winding, the rule CSS polygons and SVG clip paths both use. */
function covers(polygon: string, x: number, y: number): boolean {
	const points = [...polygon.matchAll(/(-?[\d.]+)% (-?[\d.]+)%/g)].map((match) => [Number(match[1]) / 100, Number(match[2]) / 100] as const);
	let winding = 0;
	for (let i = 0; i < points.length; i++) {
		const [ax, ay] = points[i]!;
		const [bx, by] = points[(i + 1) % points.length]!;
		const side = (bx - ax) * (y - ay) - (x - ax) * (by - ay);
		if (ay <= y && by > y && side > 0) winding++;
		if (ay > y && by <= y && side < 0) winding--;
	}
	return winding !== 0;
}

function expectSameArea(rects: Rect[]) {
	const polygon = clipPolygon(rects)!;
	for (let i = 0; i < 40; i++) for (let j = 0; j < 40; j++) {
		const x = (i + 0.5) / 40, y = (j + 0.5) / 40;
		const inside = rects.some((r) => x > r.x && x < r.x + r.width && y > r.y && y < r.y + r.height);
		expect(covers(polygon, x, y), `${x}, ${y}`).toBe(inside);
	}
}

describe('clipPolygon', () => {
	it('covers exactly the lines of a highlight and not the space around them', () => {
		expectSameArea([
			{ x: 0.35, y: 0, width: 0.65, height: 0.28 },
			{ x: 0, y: 0.36, width: 1, height: 0.28 },
			{ x: 0, y: 0.72, width: 0.6, height: 0.28 },
		]);
	});

	it('keeps separate pieces on one line separate, and overlapping pieces solid', () => {
		expectSameArea([
			{ x: 0.7, y: 0, width: 0.25, height: 0.3 },
			{ x: 0.05, y: 0.1, width: 0.2, height: 0.3 },
			{ x: 0.1, y: 0.5, width: 0.5, height: 0.3 },
			{ x: 0.4, y: 0.6, width: 0.5, height: 0.35 },
		]);
	});

	it('ignores empty or unreadable rectangles, like the SVG clip does', () => {
		const line = { x: 0, y: 0, width: 0.5, height: 0.5 };
		expect(clipPolygon([{ x: 0.6, y: 0, width: 0, height: 1 }, line, { x: NaN, y: 0, width: 1, height: 1 }])).toBe(clipPolygon([line]));
		expect(clipPolygon([{ x: 0, y: 0, width: -1, height: 1 }])).toBeNull();
		expect(clipPolygon([])).toBeNull();
	});
});

describe('drawClipsAsPolygons', () => {
	const clipped = (clipPath: string, rects: Rect[]) => {
		const section = {
			style: { clipPath },
			setCssStyles(styles: { clipPath: string }) { Object.assign(this.style, styles); },
		};
		const svg = {
			parentElement: section,
			querySelectorAll: () => rects.map((rect) => ({ getAttribute: (name: keyof Rect) => String(rect[name]) })),
		};
		return { section, svg };
	};
	const layerOf = (...svgs: unknown[]) => ({ querySelectorAll: () => svgs }) as unknown as ParentNode;
	const lines = [{ x: 0.5, y: 0, width: 0.5, height: 0.4 }, { x: 0, y: 0.6, width: 0.7, height: 0.4 }];

	it('replaces the viewer SVG clip with the same shape', () => {
		const highlight = clipped('url("#clippath_265R")', lines);
		drawClipsAsPolygons(layerOf(highlight.svg));
		expect(highlight.section.style.clipPath).toBe(clipPolygon(lines));
		expect(highlight.section.style.clipPath).toMatch(/^polygon\(/);
	});

	it('leaves alone what is not clipped by the viewer SVG', () => {
		const converted = clipped('polygon(0% 0%, 10% 0%, 10% 10%)', lines);
		const unreadable = clipped('url("#clippath_9R")', [{ x: 0, y: 0, width: 0, height: 0 }]);
		drawClipsAsPolygons(layerOf(converted.svg, unreadable.svg, { parentElement: null, querySelectorAll: () => [] }));
		expect(converted.section.style.clipPath).toBe('polygon(0% 0%, 10% 0%, 10% 10%)');
		expect(unreadable.section.style.clipPath).toBe('url("#clippath_9R")');
	});
});

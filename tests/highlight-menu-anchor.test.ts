import { describe, expect, it } from 'vitest';
import { highlightMenuAnchor, highlightScreenBounds } from '../src/ui/highlight-menu-anchor';

const click = { x: 300, y: 205 };

describe('highlight menu position', () => {
	it('opens clear of the highlighted lines, below or above them', () => {
		expect(highlightMenuAnchor(click, { top: 190, bottom: 240 })).toEqual({ x: 300, y: 248, aboveY: 182 });
	});

	it('stays by the click on a side where a long highlight ends far away', () => {
		expect(highlightMenuAnchor(click, { top: 190, bottom: 900 })).toEqual({ x: 300, y: 213, aboveY: 182 });
	});

	it('uses the click when the highlight has no known lines', () => {
		expect(highlightMenuAnchor(click, null)).toEqual({ x: 300, y: 213, aboveY: 197 });
	});
});

describe('highlight bounds on screen', () => {
	const view = (convert: (x: number, y: number) => number[]) => ({
		getPageElement: () => ({ getBoundingClientRect: () => ({ left: 10, top: 100 }) }),
		getPageViewport: () => ({ convertToViewportPoint: convert }),
	}) as never;

	it('covers every line, whichever way the page is turned', () => {
		const lines = [{ left: 50, right: 90, bottom: 680, top: 700 }, { left: 20, right: 60, bottom: 650, top: 670 }];
		expect(highlightScreenBounds(view((x, y) => [x, 800 - y]), 0, lines)).toEqual({ top: 200, bottom: 250 });
		expect(highlightScreenBounds(view((x, y) => [y, x]), 0, lines)).toEqual({ top: 120, bottom: 190 });
	});

	it('is unknown without lines or a rendered page', () => {
		expect(highlightScreenBounds(view((x, y) => [x, y]), 0, [])).toBeNull();
		expect(highlightScreenBounds({ getPageElement: () => null } as never, 0, [{ left: 0, right: 1, bottom: 0, top: 1 }])).toBeNull();
	});
});

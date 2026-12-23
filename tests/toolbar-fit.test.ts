import { describe, expect, it } from 'vitest';
import { fitToolbar } from '../src/ui/toolbar-fit';

// Measured in Obsidian with touch-sized (44px) buttons, five colors and a three-digit page count.
const select = 44;
const timer = 56;
const more = 44;
const gap = 4;
const colors = { full: 228, slim: 150 };
const others = [
	{ name: 'modes', width: 84 }, { name: 'undo', width: 90 }, { name: 'page', width: 78 }, { name: 'timer', width: timer },
	{ name: 'sidebar', width: 53 }, { name: 'appearance', width: 44 }, { name: 'zoom', width: 189 },
];
const everything = select + colors.full + gap + others.reduce((sum, { width }) => sum + width + gap, 0);
const fit = (available: number, always = select, rest = others) => {
	const result = fitToolbar({ available, gap, always, more, colors }, rest);
	return { colors: result.colors, tucked: result.tucked.map(({ name }) => name) };
};

describe('fitting the toolbar to a narrow pane', () => {
	it('on an upright iPad, tucks away only zoom and reading appearance', () => {
		expect(fit(707)).toEqual({ colors: 'beside', tucked: ['appearance', 'zoom'] });
	});

	it('in half an iPad screen, keeps the modes and every color', () => {
		const { colors: place, tucked } = fit(477);
		expect(place).toBe('beside');
		expect(tucked).not.toContain('modes');
	});

	it('on a phone, keeps one row with Select and narrower colors', () => {
		expect(fit(277)).toEqual({ colors: 'slim', tucked: others.map(({ name }) => name) });
	});

	it('gives the colors a second row, rather than hiding them, when even that is too wide', () => {
		expect(fit(207)).toEqual({ colors: 'below', tucked: ['undo', 'page', 'timer', 'sidebar', 'appearance', 'zoom'] });
		const running = others.filter(({ name }) => name !== 'timer');
		expect(fit(277, select + gap + timer, running).colors).toBe('below');
	});

	it('needs no "More tools" button when everything fits exactly, and tucks only zoom one pixel short of that', () => {
		expect(fit(everything)).toEqual({ colors: 'beside', tucked: [] });
		expect(fit(everything - 1)).toEqual({ colors: 'beside', tucked: ['zoom'] });
	});

	it('hides tools strictly from the least needed up, so none comes back as the pane narrows', () => {
		const order = others.map(({ name }) => name);
		let hidden = 0;
		for (let available = everything; available >= 280; available--) {
			const { tucked } = fit(available);
			expect(tucked).toEqual(order.slice(order.length - tucked.length));
			expect(tucked.length).toBeGreaterThanOrEqual(hidden);
			hidden = tucked.length;
		}
	});
});

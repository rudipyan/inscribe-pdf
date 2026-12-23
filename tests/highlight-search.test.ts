import { describe, expect, it } from 'vitest';
import { matchesSearch } from '../src/ui/highlight-search';

describe('searching highlights', () => {
	it('finds every typed word in any order, ignoring case', () => {
		expect(matchesSearch('Place illusion and plausibility', 'PLAUSIBILITY place')).toBe(true);
		expect(matchesSearch('Place illusion and plausibility', 'plausibility presence')).toBe(false);
	});

	it('shows everything for an empty search', () => {
		expect(matchesSearch('anything', '  ')).toBe(true);
	});

	it.each([
		['İstanbul’un kaybolan sokakları', 'istanbul sokaklari'],
		['ISPARTA', 'ısparta'],
		['Beyoğlu’ndaki çeşme', 'beyoglu cesme'],
		['A naïve reading', 'naive'],
		['the \uFB01rst of\uFB01ce', 'first office'],
	])('ignores accents, Turkish i forms and printed ligatures in “%s”', (text, query) => {
		expect(matchesSearch(text, query)).toBe(true);
	});

	it('finds a word that the printed line broke with a hyphen, and keeps real hyphens searchable', () => {
		expect(matchesSearch('its own unique conventions and pos- sibilities', 'possibilities')).toBe(true);
		expect(matchesSearch('trans\u00adcending', 'transcending')).toBe(true);
		expect(matchesSearch('pre- and post-visit', 'pre- post-visit')).toBe(true);
	});
});

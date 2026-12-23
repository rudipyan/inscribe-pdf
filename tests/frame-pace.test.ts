import { describe, expect, it } from 'vitest';
import { FramePace } from '../src/frame-pace';

/** Moves on every frame for `forMs`, then stays still. Returns what was reported. */
function play(pace: FramePace, kinds: string[], frameMs: number, forMs: number, from = 1000): string[] {
	const reports: string[] = [];
	const frame = (at: number) => { const report = pace.frame(at); if (report) reports.push(report); };
	let at = from;
	for (; at <= from + forMs; at += frameMs) {
		for (const kind of kinds) pace.moved(kind, at);
		frame(at);
	}
	for (let still = 0; still < 40; still++, at += 16) frame(at);
	return reports;
}

describe('FramePace', () => {
	it('reports a smooth scroll once, after it ends', () => {
		expect(play(new FramePace(), ['scroll'], 16, 1600)).toEqual(['scroll, 63 frames/s for 1.6 s, longest 16 ms']);
	});

	it('reports steady slow scrolling, which has no single long stall', () => {
		expect(play(new FramePace(), ['scroll'], 125, 1500)).toEqual(['scroll, 8 frames/s for 1.5 s, longest 125 ms']);
	});

	it('keeps a pinch together whose frames come long after the fingers moved', () => {
		const pace = new FramePace();
		const reports: (string | null)[] = [];
		for (let at = 1000; at < 3000; at += 500) { pace.moved('zoom', at); reports.push(pace.frame(at + 500)); }
		expect(reports).toEqual([null, null, null, null]);
		expect(pace.frame(3400)).toBe('zoom, 2 frames/s for 1.5 s, longest 500 ms');
	});

	it('names a pinch a zoom although it scrolls too', () => {
		expect(play(new FramePace(), ['scroll', 'zoom', 'scroll'], 20, 1000)).toEqual(['zoom, 50 frames/s for 1.0 s, longest 20 ms']);
	});

	it('leaves out a jump or a nudge, and starts over for the next movement', () => {
		const pace = new FramePace();
		expect(play(pace, ['scroll'], 16, 100)).toEqual([]);
		expect(play(pace, ['scroll'], 50, 1000, 9000)).toEqual(['scroll, 20 frames/s for 1.0 s, longest 50 ms']);
	});
});

import { expect, it } from 'vitest';
import { DiagnosticsLog } from '../src/diagnostics-log';
import { DiagnosticsRecorder } from '../src/diagnostics-recorder';
import type { ActivePdfView } from '../src/obsidian-pdf-internals';

it('logs how smoothly each scroll ran, with the page it ended on', () => {
	let now = 0;
	const frames = new Map<number, FrameRequestCallback>();
	let nextFrame = 0;
	const win = {
		document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
		performance: { now: () => now },
		requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; },
		cancelAnimationFrame: (id: number) => frames.delete(id),
	} as unknown as Window;
	const paint = (ms: number) => { now += ms; const due = [...frames.values()]; frames.clear(); for (const callback of due) callback(now); };
	const scroller = Object.assign(new EventTarget(), { scrollTop: 0, scrollLeft: 0, clientHeight: 1000 });
	const view = {
		file: { path: 'paper.pdf' }, containerEl: {},
		getPdfScrollElement: () => scroller, getCurrentPageNumber: () => 5, getPageViewport: () => ({ scale: 1 }),
		watchPageRenderEvents: () => () => {},
	} as unknown as ActivePdfView;
	const log = new DiagnosticsLog(() => now);
	log.start();
	const recorder = new DiagnosticsRecorder(log, win);
	recorder.start();
	recorder.syncViews([view]);
	for (let i = 0; i < 10; i++) { scroller.scrollTop += 40; scroller.dispatchEvent(new Event('scroll')); paint(125); }
	for (let i = 0; i < 30; i++) paint(16);
	expect(log.format([])).toMatch(/\| pace \| scroll, 8 frames\/s for 1\.\d s, longest 125 ms, page 5 \|/);
	recorder.stop();
	expect(frames.size).toBe(0);
});

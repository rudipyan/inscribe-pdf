// Feeds a DiagnosticsLog from a live Obsidian window: main-thread stalls, the
// frame rate of each scroll and pinch, every zoom event (combined per frame),
// and single scroll events that jump far (the "snaps back" symptom). Only runs
// while recording is on.
import type { ActivePdfView, PdfScaleChangingEvent } from './obsidian-pdf-internals';
import type { DiagnosticsLog } from './diagnostics-log';
import { FramePace } from './frame-pace';

const STALL_THRESHOLD_MS = 200;

export class DiagnosticsRecorder {
	private frame = 0;
	private lastFrameAt = 0;
	private readonly pace = new FramePace();
	private pacedView: ActivePdfView | null = null;
	private readonly watched = new Map<HTMLElement, { file: unknown; scroller: HTMLElement | null; dispose: () => void }>();

	constructor(private readonly log: DiagnosticsLog, private readonly win: Window) {}

	private readonly onVisibility = () => {
		// Returning from the background is not a freeze.
		this.lastFrameAt = this.win.performance.now();
	};

	start(): void {
		this.stop();
		this.win.document.addEventListener('visibilitychange', this.onVisibility);
		this.lastFrameAt = this.win.performance.now();
		const tick = (at: number) => {
			if (!this.log.isRecording) return;
			const gap = at - this.lastFrameAt;
			// A hidden app does not paint; that gap is not a freeze.
			if (gap > STALL_THRESHOLD_MS && this.win.document.visibilityState === 'visible') {
				this.log.record('stall', `${Math.round(gap)}ms without a frame`);
			}
			this.lastFrameAt = at;
			const pace = this.pace.frame(at);
			if (pace) this.log.record('pace', `${pace}, page ${safe(() => this.pacedView!.getCurrentPageNumber())}`);
			this.frame = this.win.requestAnimationFrame(tick);
		};
		this.frame = this.win.requestAnimationFrame(tick);
	}

	stop(): void {
		if (this.frame) this.win.cancelAnimationFrame(this.frame);
		this.frame = 0;
		this.win.document.removeEventListener('visibilitychange', this.onVisibility);
		for (const { dispose } of this.watched.values()) dispose();
		this.watched.clear();
	}

	/** Attaches to new PDF views and detaches from closed ones. */
	syncViews(views: readonly ActivePdfView[]): void {
		if (!this.log.isRecording) return;
		const live = new Set(views.map((view) => view.containerEl));
		for (const [container, state] of this.watched) {
			const view = views.find((candidate) => candidate.containerEl === container);
			if (live.has(container) && view?.file === state.file && view?.getPdfScrollElement() === state.scroller) continue;
			state.dispose();
			this.watched.delete(container);
		}
		for (const view of views) {
			if (this.watched.has(view.containerEl)) continue;
			this.watched.set(view.containerEl, { file: view.file, scroller: view.getPdfScrollElement(), dispose: this.watchView(view) });
			this.log.record('view', `${view.file.path}, page ${safe(() => view.getCurrentPageNumber())}, scale ${scaleOf(view)}`);
		}
	}

	private watchView(view: ActivePdfView): () => void {
		const scroller = view.getPdfScrollElement();
		let lastTop = scroller?.scrollTop ?? 0;
		let lastLeft = scroller?.scrollLeft ?? 0;
		let zoomFrame = 0;
		let zoomEvents = 0;
		let lastEvent: PdfScaleChangingEvent | undefined;
		const moved = (kind: string) => {
			this.pacedView = view;
			this.pace.moved(kind, this.win.performance.now());
		};
		const onScroll = () => {
			if (!scroller) return;
			moved('scroll');
			const dy = scroller.scrollTop - lastTop;
			const dx = scroller.scrollLeft - lastLeft;
			if (Math.abs(dy) > scroller.clientHeight * 0.9 || Math.abs(dx) > 120) {
				this.log.record('jump', `dy ${Math.round(dy)}, dx ${Math.round(dx)}, page ${safe(() => view.getCurrentPageNumber())}, scale ${scaleOf(view)}`);
			}
			lastTop = scroller.scrollTop;
			lastLeft = scroller.scrollLeft;
		};
		// Every zoom event, combined once per frame, so a pinch that snaps
		// back within a moment still shows both steps and any named preset.
		const onScaleChanging = (event?: PdfScaleChangingEvent) => {
			moved('zoom');
			lastEvent = event;
			zoomEvents++;
			if (zoomFrame) return;
			zoomFrame = this.win.requestAnimationFrame(() => {
				zoomFrame = 0;
				const scale = typeof lastEvent?.scale === 'number' ? lastEvent.scale.toFixed(3) : scaleOf(view);
				const preset = lastEvent?.presetValue ? `, preset ${lastEvent.presetValue}` : '';
				this.log.record('zoom', `scale ${scale}${preset}, ${zoomEvents} event(s), page ${safe(() => view.getCurrentPageNumber())}`);
				zoomEvents = 0;
			});
		};
		scroller?.addEventListener('scroll', onScroll, { passive: true });
		const unwatch = view.watchPageRenderEvents?.(() => {}, onScaleChanging) ?? null;
		return () => {
			if (zoomFrame) this.win.cancelAnimationFrame(zoomFrame);
			scroller?.removeEventListener('scroll', onScroll);
			unwatch?.();
		};
	}
}

function safe(read: () => number): string {
	try { return String(read()); } catch { return '?'; }
}

function scaleOf(view: ActivePdfView): string {
	try {
		const page = Math.max(0, view.getCurrentPageNumber() - 1);
		const scale = (view.getPageViewport(page) as { scale?: number }).scale;
		return typeof scale === 'number' ? scale.toFixed(3) : '?';
	} catch {
		return '?';
	}
}

// Feeds a DiagnosticsLog from a live Obsidian window: main-thread stalls,
// settled zoom changes, and single scroll events that jump far (the "snaps back"
// symptom). Only runs while recording is on.
import type { ActivePdfView } from './obsidian-pdf-internals';
import type { DiagnosticsLog } from './diagnostics-log';

const STALL_THRESHOLD_MS = 200;
const ZOOM_SETTLE_MS = 400;

export class DiagnosticsRecorder {
	private frame = 0;
	private lastFrameAt = 0;
	private readonly watched = new Map<HTMLElement, { file: unknown; dispose: () => void }>();

	constructor(private readonly log: DiagnosticsLog, private readonly win: Window) {}

	start(): void {
		this.stop();
		this.lastFrameAt = this.win.performance.now();
		const tick = (at: number) => {
			if (!this.log.isRecording) return;
			const gap = at - this.lastFrameAt;
			// A hidden app does not paint; that gap is not a freeze.
			if (gap > STALL_THRESHOLD_MS && this.win.document.visibilityState === 'visible') {
				this.log.record('stall', `${Math.round(gap)}ms without a frame`);
			}
			this.lastFrameAt = at;
			this.frame = this.win.requestAnimationFrame(tick);
		};
		this.frame = this.win.requestAnimationFrame(tick);
	}

	stop(): void {
		if (this.frame) this.win.cancelAnimationFrame(this.frame);
		this.frame = 0;
		for (const { dispose } of this.watched.values()) dispose();
		this.watched.clear();
	}

	/** Attaches to new PDF views and detaches from closed ones. */
	syncViews(views: readonly ActivePdfView[]): void {
		if (!this.log.isRecording) return;
		const live = new Set(views.map((view) => view.containerEl));
		for (const [container, state] of this.watched) {
			const view = views.find((candidate) => candidate.containerEl === container);
			if (live.has(container) && view?.file === state.file) continue;
			state.dispose();
			this.watched.delete(container);
		}
		for (const view of views) {
			if (this.watched.has(view.containerEl)) continue;
			this.watched.set(view.containerEl, { file: view.file, dispose: this.watchView(view) });
			this.log.record('view', `${view.file.path}, page ${safe(() => view.getCurrentPageNumber())}, scale ${scaleOf(view)}`);
		}
	}

	private watchView(view: ActivePdfView): () => void {
		const scroller = view.getPdfScrollElement();
		let lastTop = scroller?.scrollTop ?? 0;
		let lastLeft = scroller?.scrollLeft ?? 0;
		let lastScale = scaleOf(view);
		let zoomTimer = 0;
		const onScroll = () => {
			if (!scroller) return;
			const dy = scroller.scrollTop - lastTop;
			const dx = scroller.scrollLeft - lastLeft;
			if (Math.abs(dy) > scroller.clientHeight * 0.9 || Math.abs(dx) > 120) {
				this.log.record('jump', `dy ${Math.round(dy)}, dx ${Math.round(dx)}, page ${safe(() => view.getCurrentPageNumber())}, scale ${scaleOf(view)}`);
			}
			lastTop = scroller.scrollTop;
			lastLeft = scroller.scrollLeft;
		};
		const onScaleChanging = () => {
			this.win.clearTimeout(zoomTimer);
			zoomTimer = this.win.setTimeout(() => {
				const scale = scaleOf(view);
				if (scale !== lastScale) this.log.record('zoom', `${lastScale} -> ${scale}, page ${safe(() => view.getCurrentPageNumber())}`);
				lastScale = scale;
			}, ZOOM_SETTLE_MS);
		};
		scroller?.addEventListener('scroll', onScroll, { passive: true });
		const unwatch = view.watchPageRenderEvents?.(() => {}, onScaleChanging) ?? null;
		return () => {
			this.win.clearTimeout(zoomTimer);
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

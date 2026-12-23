/** Still for this long, a scroll or pinch is over. */
const SETTLED_MS = 250;
/** Shorter movements are jumps and nudges, with too few frames to judge. */
const SHORTEST_MS = 300;

/** Measures the frame rate of each scroll and pinch. Steady slowness never
 * shows one long gap, so counting stalls alone would miss it. */
export class FramePace {
	private kind: string | null = null;
	private startedAt: number | null = null;
	private movedAt = 0;
	private movedSinceFrame = false;
	private lastFrameAt = 0;
	private frames = 0;
	private longest = 0;
	/** What had been counted when it last moved; the wait for it to settle is not part of the movement. */
	private counted = { frames: 0, longest: 0, endedAt: 0 };

	moved(kind: string, at: number): void {
		if (!this.kind) {
			this.startedAt = null;
			this.lastFrameAt = at;
			this.frames = this.longest = 0;
		}
		// A pinch scrolls as well; it is still a zoom.
		if (!this.kind || kind === 'zoom') this.kind = kind;
		this.movedAt = at;
		this.movedSinceFrame = true;
	}

	/** Call on every frame. Returns one line when a movement has ended. */
	frame(at: number): string | null {
		if (!this.kind) return null;
		this.longest = Math.max(this.longest, at - this.lastFrameAt);
		if (this.startedAt === null) this.startedAt = at;
		else this.frames++;
		const moved = this.movedSinceFrame;
		if (moved) this.counted = { frames: this.frames, longest: this.longest, endedAt: at };
		this.movedSinceFrame = false;
		this.lastFrameAt = at;
		// A late frame after a movement is slowness, not the end of it.
		if (moved || at - this.movedAt <= SETTLED_MS) return null;
		const { kind, counted } = this;
		const ms = counted.endedAt - this.startedAt;
		this.kind = null;
		if (ms < SHORTEST_MS) return null;
		return `${kind}, ${Math.round(counted.frames / ms * 1000)} frames/s for ${(ms / 1000).toFixed(1)} s, longest ${Math.round(counted.longest)} ms`;
	}
}

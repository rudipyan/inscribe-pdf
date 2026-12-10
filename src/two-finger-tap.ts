// Recognises a quick two-finger tap: both fingers land close together in time,
// barely move, and lift quickly. A pinch (even a small one), a two-finger
// scroll, a long hold, a third finger, any Apple Pencil contact, or a gesture
// the system cancelled (palm rejection) disqualifies it.
//
// Pure and DOM-free so it can be unit tested, like tap-gesture.ts.

export interface TouchContact {
	id: number;
	x: number;
	y: number;
	/** Apple Pencil (Touch.touchType === 'stylus'). */
	stylus: boolean;
}

/** Per-finger travel still counted as a tap, in CSS pixels. Matches the thumb
 * drift allowance of the single-finger tap. */
export const TWO_FINGER_TAP_MAX_TRAVEL_PX = 16;
/** Change in finger separation still counted as a tap. pdf.js starts zooming
 * at roughly 17px of spread change on a 2x iPad, so stay well under that. */
export const TWO_FINGER_TAP_MAX_SPREAD_CHANGE_PX = 8;
/** First finger down to last finger up. */
export const TWO_FINGER_TAP_MAX_DURATION_MS = 450;
/** The second finger must land this soon after the first. */
export const TWO_FINGER_TAP_MAX_LANDING_GAP_MS = 200;

export class TwoFingerTapDetector {
	private readonly starts = new Map<number, { x: number; y: number }>();
	private readonly current = new Map<number, { x: number; y: number }>();
	private startSpread: number | null = null;
	private firstAt = 0;
	private fingersSeen = 0;
	private valid = true;

	/** Feeds the contacts that just landed (TouchEvent.changedTouches). */
	start(contacts: readonly TouchContact[], now: number): void {
		if (this.starts.size === 0) {
			this.firstAt = now;
			this.fingersSeen = 0;
			this.valid = true;
		}
		for (const contact of contacts) {
			if (contact.stylus) this.valid = false;
			if (this.starts.has(contact.id)) continue;
			this.starts.set(contact.id, { x: contact.x, y: contact.y });
			this.current.set(contact.id, { x: contact.x, y: contact.y });
			this.fingersSeen++;
		}
		if (this.startSpread === null && this.current.size === 2) this.startSpread = this.spread();
		if (this.fingersSeen > 2 || now - this.firstAt > TWO_FINGER_TAP_MAX_LANDING_GAP_MS) this.valid = false;
	}

	/** Feeds contacts that moved (TouchEvent.changedTouches). */
	move(contacts: readonly TouchContact[]): void {
		if (this.valid) this.checkTravel(contacts);
	}

	/** Feeds contacts that lifted, or that the system cancelled. Returns true
	 * exactly once, when the last finger of a valid two-finger tap leaves. */
	end(contacts: readonly TouchContact[], now: number, cancelled = false): boolean {
		if (cancelled) this.valid = false;
		if (this.valid) this.checkTravel(contacts);
		for (const contact of contacts) this.starts.delete(contact.id);
		if (this.starts.size > 0) return false;
		const recognised = this.valid && this.fingersSeen === 2 && now - this.firstAt <= TWO_FINGER_TAP_MAX_DURATION_MS;
		this.reset();
		return recognised;
	}

	reset(): void {
		this.starts.clear();
		this.current.clear();
		this.startSpread = null;
		this.fingersSeen = 0;
		this.valid = true;
	}

	private checkTravel(contacts: readonly TouchContact[]): void {
		for (const contact of contacts) {
			if (contact.stylus) {
				this.valid = false;
				return;
			}
			const start = this.starts.get(contact.id);
			if (!start) continue;
			if (Math.hypot(contact.x - start.x, contact.y - start.y) > TWO_FINGER_TAP_MAX_TRAVEL_PX) {
				this.valid = false;
				return;
			}
			this.current.set(contact.id, { x: contact.x, y: contact.y });
		}
		if (this.startSpread !== null && this.current.size === 2 &&
			Math.abs(this.spread() - this.startSpread) > TWO_FINGER_TAP_MAX_SPREAD_CHANGE_PX) this.valid = false;
	}

	private spread(): number {
		const [a, b] = [...this.current.values()];
		return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
	}
}

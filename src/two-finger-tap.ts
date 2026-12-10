// Recognises a quick two-finger tap: both fingers land close together in time,
// barely move, and lift quickly. A pinch, a two-finger scroll, a long hold, a
// third finger, or any Apple Pencil contact disqualifies the gesture.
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
/** First finger down to last finger up. */
export const TWO_FINGER_TAP_MAX_DURATION_MS = 450;
/** The second finger must land this soon after the first. */
export const TWO_FINGER_TAP_MAX_LANDING_GAP_MS = 200;

export class TwoFingerTapDetector {
	private readonly starts = new Map<number, { x: number; y: number }>();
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
			this.fingersSeen++;
		}
		if (this.fingersSeen > 2 || now - this.firstAt > TWO_FINGER_TAP_MAX_LANDING_GAP_MS) this.valid = false;
	}

	/** Feeds contacts that moved (TouchEvent.changedTouches). */
	move(contacts: readonly TouchContact[]): void {
		if (this.valid) this.checkTravel(contacts);
	}

	/** Feeds contacts that lifted. Returns true exactly once, when the last
	 * finger of a valid two-finger tap leaves the screen. */
	end(contacts: readonly TouchContact[], now: number): boolean {
		if (this.valid) this.checkTravel(contacts);
		for (const contact of contacts) this.starts.delete(contact.id);
		if (this.starts.size > 0) return false;
		const recognised = this.valid && this.fingersSeen === 2 && now - this.firstAt <= TWO_FINGER_TAP_MAX_DURATION_MS;
		this.reset();
		return recognised;
	}

	reset(): void {
		this.starts.clear();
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
			if (start && Math.hypot(contact.x - start.x, contact.y - start.y) > TWO_FINGER_TAP_MAX_TRAVEL_PX) {
				this.valid = false;
				return;
			}
		}
	}
}

import { describe, expect, it } from 'vitest';
import { TwoFingerTapDetector, TWO_FINGER_TAP_MAX_DURATION_MS, TWO_FINGER_TAP_MAX_SPREAD_CHANGE_PX, TWO_FINGER_TAP_MAX_TRAVEL_PX } from '../src/two-finger-tap';

const finger = (id: number, x: number, y: number) => ({ id, x, y, stylus: false });
const pencil = (id: number, x: number, y: number) => ({ id, x, y, stylus: true });

describe('TwoFingerTapDetector', () => {
	it('recognises two fingers landing and lifting together without travel', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100)], 0);
		tap.start([finger(2, 200, 100)], 40);
		expect(tap.end([finger(1, 102, 101)], 120)).toBe(false);
		expect(tap.end([finger(2, 199, 103)], 140)).toBe(true);
	});

	it('accepts both fingers arriving in the same event', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100), finger(2, 200, 100)], 0);
		expect(tap.end([finger(1, 100, 100), finger(2, 200, 100)], 150)).toBe(true);
	});

	it('rejects a pinch', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100), finger(2, 200, 100)], 0);
		tap.move([finger(1, 100 - TWO_FINGER_TAP_MAX_TRAVEL_PX - 1, 100)]);
		expect(tap.end([finger(1, 60, 100), finger(2, 240, 100)], 150)).toBe(false);
	});

	it('rejects a small pinch even when each finger stays within the tap slop', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100), finger(2, 200, 100)], 0);
		const step = TWO_FINGER_TAP_MAX_SPREAD_CHANGE_PX / 2 + 1;
		tap.move([finger(1, 100 - step, 100), finger(2, 200 + step, 100)]);
		expect(step).toBeLessThan(TWO_FINGER_TAP_MAX_TRAVEL_PX);
		expect(tap.end([finger(1, 100 - step, 100), finger(2, 200 + step, 100)], 150)).toBe(false);
	});

	it('rejects a gesture the system cancelled, such as a rejected palm', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100), finger(2, 200, 100)], 0);
		expect(tap.end([finger(1, 100, 100), finger(2, 200, 100)], 100, true)).toBe(false);
	});

	it('rejects travel measured only at lift', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100), finger(2, 200, 100)], 0);
		expect(tap.end([finger(1, 100, 160), finger(2, 200, 160)], 150)).toBe(false);
	});

	it('rejects a long two-finger hold', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100), finger(2, 200, 100)], 0);
		expect(tap.end([finger(1, 100, 100), finger(2, 200, 100)], TWO_FINGER_TAP_MAX_DURATION_MS + 1)).toBe(false);
	});

	it('rejects a single-finger tap and a three-finger tap', () => {
		const one = new TwoFingerTapDetector();
		one.start([finger(1, 100, 100)], 0);
		expect(one.end([finger(1, 100, 100)], 80)).toBe(false);

		const three = new TwoFingerTapDetector();
		three.start([finger(1, 100, 100), finger(2, 200, 100), finger(3, 300, 100)], 0);
		expect(three.end([finger(1, 100, 100), finger(2, 200, 100), finger(3, 300, 100)], 100)).toBe(false);
	});

	it('ignores any gesture that involves Apple Pencil', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100), pencil(2, 200, 100)], 0);
		expect(tap.end([finger(1, 100, 100), pencil(2, 200, 100)], 100)).toBe(false);
	});

	it('rejects a second finger that lands well after the first', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100)], 0);
		tap.start([finger(2, 200, 100)], 300);
		expect(tap.end([finger(1, 100, 100), finger(2, 200, 100)], 380)).toBe(false);
	});

	it('resets after each gesture so the next one is judged fresh', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100), finger(2, 200, 100)], 0);
		tap.move([finger(1, 0, 0)]);
		expect(tap.end([finger(1, 0, 0), finger(2, 200, 100)], 100)).toBe(false);
		tap.start([finger(3, 100, 100), finger(4, 200, 100)], 1000);
		expect(tap.end([finger(3, 100, 100), finger(4, 200, 100)], 1100)).toBe(true);
	});

	it('does not leave state behind when a touch was cancelled', () => {
		const tap = new TwoFingerTapDetector();
		tap.start([finger(1, 100, 100)], 0);
		tap.reset();
		tap.start([finger(2, 100, 100), finger(3, 200, 100)], 500);
		expect(tap.end([finger(2, 100, 100), finger(3, 200, 100)], 600)).toBe(true);
	});
});

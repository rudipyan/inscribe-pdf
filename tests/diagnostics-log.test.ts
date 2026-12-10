import { describe, expect, it } from 'vitest';
import { DiagnosticsLog } from '../src/diagnostics-log';

describe('DiagnosticsLog', () => {
	it('records nothing until started', () => {
		let now = 0;
		const log = new DiagnosticsLog(() => now);
		log.record('stall', '500ms');
		log.start();
		now = 40;
		log.record('stall', '300ms');
		const text = log.format(['file: a.pdf']);
		expect(text).not.toContain('500ms');
		expect(text).toContain('| 40 | stall | 300ms |');
		expect(text).toContain('- file: a.pdf');
	});

	it('keeps the newest entries and reports how many were dropped', () => {
		let now = 0;
		const log = new DiagnosticsLog(() => now, 2);
		log.start();
		for (const label of ['a', 'b', 'c']) { now++; log.record('x', label); }
		const text = log.format([]);
		expect(text).not.toContain('| x | a |');
		expect(text).toContain('| x | c |');
		expect(text).toContain('1 older entries dropped');
	});

	it('escapes table pipes and tracks unsaved entries', () => {
		const log = new DiagnosticsLog(() => 0);
		log.start();
		log.record('save', 'a|b');
		expect(log.hasUnsavedEntries).toBe(true);
		expect(log.format([])).toContain('a\\|b');
		// Formatting alone is not saving: a failed write must be retried.
		expect(log.hasUnsavedEntries).toBe(true);
		log.markSaved();
		expect(log.hasUnsavedEntries).toBe(false);
		log.stop();
		expect(log.isRecording).toBe(false);
		expect(log.hasUnsavedEntries).toBe(true);
	});
});

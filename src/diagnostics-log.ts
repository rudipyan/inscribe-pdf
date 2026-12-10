// In-memory ring buffer for on-device diagnostics (main-thread stalls, zoom
// and scroll jumps, how saves refreshed the view). iPad-only behaviour has
// repeatedly defeated desktop simulation, so record what the device does and
// save it as a vault note that can be read back from the Mac.
//
// Pure and DOM-free so it can be unit tested.

export interface DiagnosticEntry {
	/** Milliseconds since recording started. */
	at: number;
	kind: string;
	detail: string;
}

export const DIAGNOSTICS_MAX_ENTRIES = 1000;

export class DiagnosticsLog {
	private entries: DiagnosticEntry[] = [];
	private startedAt = 0;
	private recording = false;
	private dropped = 0;
	private changedSinceSave = false;

	constructor(private readonly now: () => number, private readonly maxEntries = DIAGNOSTICS_MAX_ENTRIES) {}

	get isRecording(): boolean {
		return this.recording;
	}

	get hasUnsavedEntries(): boolean {
		return this.changedSinceSave;
	}

	start(): void {
		this.entries = [];
		this.dropped = 0;
		this.startedAt = this.now();
		this.recording = true;
		this.changedSinceSave = true;
	}

	stop(): void {
		this.record('recording', 'stopped');
		this.recording = false;
	}

	record(kind: string, detail: string): void {
		if (!this.recording) return;
		this.entries.push({ at: Math.round(this.now() - this.startedAt), kind, detail });
		if (this.entries.length > this.maxEntries) {
			this.entries.shift();
			this.dropped++;
		}
		this.changedSinceSave = true;
	}

	/** Call once the formatted log has actually been written. */
	markSaved(): void {
		this.changedSinceSave = false;
	}

	/** Markdown note body. */
	format(header: readonly string[]): string {
		const lines = ['# Inscribe PDF diagnostics', '', ...header.map((line) => `- ${line}`)];
		if (this.dropped) lines.push(`- ${this.dropped} older entries dropped`);
		lines.push('', '| ms | kind | detail |', '| ---: | --- | --- |');
		for (const entry of this.entries) {
			lines.push(`| ${entry.at} | ${entry.kind} | ${entry.detail.replace(/\|/g, '\\|')} |`);
		}
		return lines.join('\n') + '\n';
	}
}

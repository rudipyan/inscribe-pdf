// One shared hook so viewer modules can report diagnostics events without
// depending on the plugin or the log. A no-op unless recording is on.

type DiagnosticsSink = (kind: string, detail: string) => void;

let sink: DiagnosticsSink | null = null;

export function setDiagnosticsSink(next: DiagnosticsSink | null): void {
	sink = next;
}

export function diag(kind: string, detail: string): void {
	sink?.(kind, detail);
}

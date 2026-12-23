export interface ToolbarFit<T> {
	/** The colors share the first row, share it in a narrower form, or take a row of their own. */
	colors: 'beside' | 'slim' | 'below';
	/** Tools that go behind "More tools". */
	tucked: T[];
}

export interface ToolbarRow {
	available: number;
	gap: number;
	/** Tools that never leave the row: Select, and the timer while it is in use. */
	always: number;
	/** The "More tools" button, needed as soon as one tool is tucked away. */
	more: number;
	colors: { full: number; slim: number };
}

/**
 * Decides what a toolbar too narrow for all its tools keeps on its first row.
 * The colors are how one highlights, so they are never hidden. The others go
 * strictly from the least needed up: each has one width at which it leaves.
 *
 * @param others The remaining tools, most needed first.
 */
export function fitToolbar<T extends { width: number }>(row: ToolbarRow, others: readonly T[]): ToolbarFit<T> {
	const { gap, colors } = row;
	const room = row.available - row.always;
	if (others.reduce((sum, { width }) => sum + width + gap, colors.full + gap) <= room) return { colors: 'beside', tucked: [] };
	const spare = room - row.more - gap;
	const place = spare >= gap + colors.full ? 'beside' : spare >= gap + colors.slim ? 'slim' : 'below';
	// Slim colors grow into whatever is left, so nothing else joins them.
	let left = place === 'beside' ? spare - gap - colors.full : place === 'slim' ? 0 : spare;
	const kept = others.findIndex(({ width }) => (left -= width + gap) < 0);
	return { colors: place, tucked: kept < 0 ? [] : others.slice(kept) };
}

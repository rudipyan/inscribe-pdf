import { diag } from './diagnostics-sink';

export interface BudgetedPageView {
	id?: number;
	renderingState?: number;
	canvas?: { width: number; height: number } | null;
	detailView?: { canvas?: { width: number; height: number } | null; renderingState?: number } | null;
	reset?(options: {
		keepAnnotationLayer: boolean;
		keepAnnotationEditorLayer: boolean;
		keepXfaLayer: boolean;
		keepTextLayer: boolean;
	}): void;
}

const MB = 1024 * 1024;

/** How much page imagery to keep. A page takes about 8 MB on a phone but 13 to
 * 20 MB on an iPad, so one limit for both left an iPad only four pages and
 * redrew the rest each time the reader scrolled back. PDF.js keeps ten. */
export function pdfCanvasBudget(isTablet: boolean): number {
	return (isTablet ? 160 : 64) * MB;
}

/** The native queue renders one adjacent page ahead. Never evict it or an
 * actively rendering/paused page, even if this leaves us above the budget. */
export function enforcePdfCanvasBudget(
	pages: Iterable<BudgetedPageView>,
	visible: ReadonlySet<number>,
	budget: number,
): void {
	if (!visible.size) return;
	const visiblePages = [...visible];
	const first = Math.min(...visiblePages);
	const last = Math.max(...visiblePages);
	let total = 0;
	const candidates: { page: BudgetedPageView; bytes: number; distance: number }[] = [];
	const bytesOf = (canvas: BudgetedPageView['canvas']) => canvas ? canvas.width * canvas.height * 4 : 0;
	for (const page of pages) {
		const bytes = bytesOf(page.canvas) + bytesOf(page.detailView?.canvas);
		total += bytes;
		const id = page.id;
		const finished = page.renderingState === 3 && (page.detailView?.renderingState == null || page.detailView.renderingState === 3);
		if (id === undefined || !finished || !bytes || !page.reset) continue;
		const distance = Math.max(first - id, id - last, 0);
		if (distance > 1) candidates.push({ page, bytes, distance });
	}
	if (total <= budget) return;
	candidates.sort((a, b) => b.distance - a.distance || b.bytes - a.bytes);
	for (const { page, bytes } of candidates) {
		if (total <= budget) break;
		page.reset?.({ keepAnnotationLayer: true, keepAnnotationEditorLayer: true, keepXfaLayer: true, keepTextLayer: true });
		diag('canvas', `released page ${page.id ?? '?'} (${Math.round(bytes / MB)} MB) to stay under budget`);
		total -= bytes;
	}
}

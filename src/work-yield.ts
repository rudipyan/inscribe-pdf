/** Returns a function to await between steps of a long job. It lets the interface
 * respond once `budgetMs` has been spent working, and otherwise returns at once:
 * a timer costs about 4 ms, so pausing by step count can take longer than the job. */
export function createWorkYield(budgetMs = 12): () => Promise<void> {
	let started = performance.now();
	return async () => {
		if (performance.now() - started < budgetMs) return;
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		started = performance.now();
	};
}

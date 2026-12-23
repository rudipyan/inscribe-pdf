// One PDF.js worker for every copy of a PDF this plugin reopens.
//
// Each change to a saved highlight reopens the PDF. Starting a worker for that
// takes longer than parsing a typical paper, so one is kept while a PDF is open.
//
// No Obsidian imports -- the PDF.js library object is passed in.

interface PdfWorkerLike {
	destroy(): void;
}

export interface PdfWorkerLibrary {
	PDFWorker?: new () => PdfWorkerLike;
}

interface SharedWorker {
	worker: PdfWorkerLike;
	openDocuments: number;
	released: boolean;
}

// Popout windows have their own PDF.js, whose workers cannot be mixed.
const workers = new Map<PdfWorkerLibrary, SharedWorker>();
let maxSharedBytes = Infinity;

/** PDFs above this size get a worker of their own, which frees their memory the
 * moment they close. A shared worker frees it only when it next collects garbage. */
export function limitSharedPdfWorker(maxBytes: number): void {
	maxSharedBytes = maxBytes;
}

/** Starts the worker ahead of the first edit. */
export function warmSharedPdfWorker(library: PdfWorkerLibrary): SharedWorker | null {
	const existing = workers.get(library);
	if (existing) return existing;
	if (!library.PDFWorker) return null;
	try {
		const shared = { worker: new library.PDFWorker(), openDocuments: 0, released: false };
		workers.set(library, shared);
		return shared;
	} catch {
		return null;
	}
}

/** Opens a document on the shared worker, or on its own when none is available. */
export function openWithSharedPdfWorker<Task extends { promise: Promise<unknown>; destroy(): Promise<void> | void }>(
	library: PdfWorkerLibrary,
	byteLength: number,
	open: (worker?: PdfWorkerLike) => Task,
): Task {
	const shared = byteLength <= maxSharedBytes ? warmSharedPdfWorker(library) : null;
	if (!shared) return open();
	const task = open(shared.worker);
	shared.openDocuments++;
	let closed = false;
	const destroy = task.destroy.bind(task);
	// Obsidian closes the copy its viewer adopted, so count closings on the task itself.
	task.destroy = async () => {
		const first = !closed;
		closed = true;
		try {
			await destroy();
		} finally {
			if (first) {
				shared.openDocuments--;
				stopIfUnused(shared);
			}
		}
	};
	task.promise.catch(() => {
		// The worker itself may have failed, so do not hand it to the next copy.
		if (!closed) release(library, shared);
	});
	return task;
}

/** Lets go of the workers, except those of the given libraries. One that still
 * serves an open PDF stops when that PDF closes. */
export function releaseSharedPdfWorkers(keep: ReadonlySet<unknown> = new Set()): void {
	for (const [library, shared] of [...workers]) if (!keep.has(library)) release(library, shared);
}

function release(library: PdfWorkerLibrary, shared: SharedWorker): void {
	if (workers.get(library) === shared) workers.delete(library);
	shared.released = true;
	stopIfUnused(shared);
}

function stopIfUnused(shared: SharedWorker): void {
	if (shared.released && shared.openDocuments === 0) shared.worker.destroy();
}

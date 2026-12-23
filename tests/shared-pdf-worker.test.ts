import { afterEach, expect, it, vi } from 'vitest';
import { openWithSharedPdfWorker, releaseSharedPdfWorkers, warmSharedPdfWorker } from '../src/shared-pdf-worker';

function makeLibrary() {
	const workers: { destroy: ReturnType<typeof vi.fn> }[] = [];
	class PDFWorker {
		destroy = vi.fn();
		constructor() { workers.push(this); }
	}
	return { library: { PDFWorker }, workers };
}

function open(library: object, promise: Promise<unknown> = Promise.resolve({})) {
	let usedWorker: unknown;
	const destroy = vi.fn(async () => {});
	const task = openWithSharedPdfWorker(library, 1, (worker) => {
		usedWorker = worker;
		return { promise, destroy: destroy as () => Promise<void> };
	});
	return { task, destroy, usedWorker };
}

afterEach(() => releaseSharedPdfWorkers());

it('opens every copy of a PDF on one worker, started ahead of the first', () => {
	const { library, workers } = makeLibrary();
	warmSharedPdfWorker(library);
	expect(workers).toHaveLength(1);
	expect(open(library).usedWorker).toBe(workers[0]);
	expect(open(library).usedWorker).toBe(workers[0]);
	expect(workers).toHaveLength(1);
});

it('keeps the worker running until the last copy that uses it is closed', async () => {
	const { library, workers } = makeLibrary();
	const first = open(library);
	const second = open(library);
	releaseSharedPdfWorkers();
	await first.task.destroy();
	await first.task.destroy();
	expect(workers[0]!.destroy).not.toHaveBeenCalled();
	await second.task.destroy();
	expect(second.destroy).toHaveBeenCalledOnce();
	expect(workers[0]!.destroy).toHaveBeenCalledOnce();
});

it('stops an unused worker at once and starts a new one for the next PDF', () => {
	const { library, workers } = makeLibrary();
	warmSharedPdfWorker(library);
	releaseSharedPdfWorkers();
	expect(workers[0]!.destroy).toHaveBeenCalledOnce();
	expect(open(library).usedWorker).toBe(workers[1]);
});

it('replaces the worker after a PDF fails to open on it, but not after one is closed early', async () => {
	const { library, workers } = makeLibrary();
	let abort!: (error: Error) => void;
	const closedEarly = open(library, new Promise((_resolve, reject) => { abort = reject; }));
	const closing = closedEarly.task.destroy();
	abort(new Error('Loading aborted'));
	await closing;
	await Promise.resolve();
	expect(open(library).usedWorker).toBe(workers[0]);

	open(library, Promise.reject(new Error('worker crashed')));
	await Promise.resolve();
	await Promise.resolve();
	expect(open(library).usedWorker).toBe(workers[1]);
});

it('lets PDF.js manage its own worker when none can be shared', () => {
	expect(open({}).usedWorker).toBeUndefined();
	class PDFWorker { constructor() { throw new Error('blocked'); } }
	expect(open({ PDFWorker }).usedWorker).toBeUndefined();
});

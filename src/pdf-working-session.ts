import { PDFArray, PDFName, PDFRef, type PDFDocument } from '@cantoo/pdf-lib';
import {
	addHighlightsToDoc,
	addPageNoteToDoc,
	applyUndoPatchToDoc,
	buildHighlightIndexFromDoc,
	indexHighlightPageFromDoc,
	getSessionPageNotes,
	getStoredQuotesFromDoc,
	loadPdfDocForSession,
	recolorHighlightInDoc,
	reinspectHighlightTargetInDoc,
	removeHighlightInDoc,
	replaceOverlappingHighlightsInDoc,
	serializeSessionBytes,
	setHighlightNoteInDoc,
	updateHighlightIndexForPages,
	type AddHighlightOptions,
	type DocumentSnapshot,
	type HighlightIndex,
	type HighlightTarget,
	type IncrementalSaveMode,
	type PdfObjectUndoPatch,
	type RgbColor,
	type StoredQuotesByReference,
	type StoredQuotesOptions,
} from './annotate';
import { fingerprintPdfBytes } from './pdf-in-place';
import { normalizeVaultRelativePath } from './pdf-mutation';

export const FLUSH_DEBOUNCE_MS = 5000;
export const FLUSH_MAX_WAIT_MS = 15000;
export const MAX_OPEN_SESSIONS = 3;
export const MAX_CLEAN_BASE_BYTES = 160 * 1024 * 1024;
export const MAX_UNDO_STEPS = 50;
const OWN_WRITE_EVENT_GRACE_MS = 2500;
const OWN_WRITE_SIZE_MEMORY_MS = 15000;

export interface SessionFileLike {
	path: string;
	stat: { mtime: number; size: number };
}

export interface PendingOverlayEntry {
	readonly refKey: string;
	readonly pageIndex: number;
	readonly quadPoints: number[];
	readonly colorCss: string;
	readonly opacity: number;
	readonly revision: number;
	readonly isRegion?: boolean;
}

export type VisualRefreshMode = 'overlay-only' | 'memory-canvas-refresh';

export interface SessionMutationResult {
	changed: boolean;
	revision: number;
	changedPageIndexes: number[];
	visualMode: VisualRefreshMode;
	memoryBytes?: Uint8Array;
	pendingOverlays: PendingOverlayEntry[];
	highlightIndex: HighlightIndex;
	sessionFingerprint: string;
}

export interface SessionUndoResult {
	status: 'applied' | 'empty';
	revision: number;
	changedPageIndexes: number[];
	visualMode: VisualRefreshMode;
	memoryBytes?: Uint8Array;
	pendingOverlays: PendingOverlayEntry[];
	highlightIndex: HighlightIndex;
}

export type SessionMutationOp =
	| { kind: 'add-highlights'; optionsList: AddHighlightOptions[] }
	| { kind: 'replace-overlapping'; optionsList: AddHighlightOptions[] }
	| { kind: 'recolor'; target: HighlightTarget; color: RgbColor }
	| { kind: 'set-note'; target: HighlightTarget; note: string }
	| { kind: 'remove'; target: HighlightTarget }
	| { kind: 'add-page-note'; pageIndex: number; point: { x: number; y: number }; note: string };

export interface PdfSessionWriteContext {
	fingerprint: string;
	pagesToRefresh: number[];
	visualBytes?: Uint8Array;
	flushRevision: number;
	alreadyVisuallyRefreshed: boolean;
	isRevisionCurrent(): boolean;
	isDiskStatCurrent(): boolean;
	markOwnWriteStarted(mtime: number): void;
}

export type PdfSaveStatus = 'idle' | 'saving' | 'error';

export interface PdfSaveStatusSnapshot {
	status: PdfSaveStatus;
	errorMessage?: string;
}

export interface PdfSessionAdapter<File extends SessionFileLike> {
	readBinary(file: File): Promise<Uint8Array>;
	writeBinary(file: File, bytes: Uint8Array, context: PdfSessionWriteContext): Promise<void>;
	isFileCurrent(file: File, path: string): boolean;
	onExternalConflict(file: File, path: string, reason: string): Promise<void> | void;
	onFlushError?(file: File, path: string, error: unknown): void;
	onHistoryChanged?(file: File, path: string): void;
	onSaveStatusChanged?(file: File, path: string): void;
	onSessionDropped?(file: File, path: string): void;
	onDiskVerified?(file: File): void;
	isOpen?(file: File): boolean;
	onVisualSynced?(file: File, path: string, flushRevision: number, refreshedPages: number[]): void;
}

interface UndoEntry {
	readonly patches: PdfObjectUndoPatch[];
	readonly overlaysBefore: PendingOverlayEntry[];
	readonly overlaysAfter: PendingOverlayEntry[];
	readonly canvasChanged: boolean;
}

interface PdfWorkingSession<File extends SessionFileLike> {
	file: File;
	readonly path: string;
	baseBytes: Uint8Array;
	baseFingerprint: string;
	basePrevStartXRef: number;
	lastDiskFingerprint: string;
	lastDiskByteLength: number;
	recentOwnWriteByteLengths: Map<number, number>;
	externalVerifyInFlight: boolean;
	openedStat: { mtime: number; size: number };
	diskCheckRequired: boolean;
	externalModifyEpoch: number;
	ownWriteStat?: { mtime: number; size: number };
	pdfDoc: PDFDocument;
	baseSnapshot: DocumentSnapshot | null;
	incrementalMode: IncrementalSaveMode;
	revision: number;
	flushedRevision: number;
	pageVisualRevision: Map<number, number>;
	canvasDirtyRevision: Map<number, number>;
	standaloneRefs: Map<string, number>;
	indexedPages: Set<number>;
	pageNotes: Map<number, ReturnType<typeof getSessionPageNotes>>;
	overlayPages: Set<number>;
	dirtyPages: Set<number>;
	pendingAddedRefs: Map<string, PendingOverlayEntry>;
	cachedSerialized: { revision: number; bytes: Uint8Array; fingerprint?: string } | null;
	highlightIndex: HighlightIndex;
	sessionFingerprint: string;
	acceptedCleanFingerprints: Set<string>;
	undoStack: UndoEntry[];
	undoCursor: number;
	debounceTimer: ReturnType<typeof setTimeout> | null;
	maxWaitTimer: ReturnType<typeof setTimeout> | null;
	inMemoryQueue: Promise<void>;
	flushQueue: Promise<void>;
	isFlushing: boolean;
	lastFlushError: string | null;
	lastOwnWriteCompletedAt: number;
	lastUsed: number;
	disposed: boolean;
}

function refKeyOf(ref: PDFRef): string {
	return `${ref.objectNumber}:${ref.generationNumber}`;
}

function targetRefKey(target: Pick<HighlightTarget, 'objectNumber' | 'generationNumber'>): string {
	return `${target.objectNumber}:${target.generationNumber}`;
}

function rgbToCss(color: RgbColor): string {
	return `rgb(${Math.round(color.r * 255)}, ${Math.round(color.g * 255)}, ${Math.round(color.b * 255)})`;
}

async function syntheticRevisionFingerprint(baseFingerprint: string, revision: number): Promise<string> {
	if (revision === 0) return baseFingerprint;
	const encoded = new TextEncoder().encode(`study-pdf-session:${baseFingerprint}:${revision}`);
	return fingerprintPdfBytes(encoded);
}

/** Manages in-memory PDFDocument editing sessions with O(1) undo/redo,
 * incremental delta serialization, and debounced background disk flushes. */
export class PdfSessionManager<File extends SessionFileLike> {
	private readonly sessions = new Map<string, PdfWorkingSession<File>>();
	private readonly pendingMutations = new Set<Promise<unknown>>();
	private readonly opening = new Map<string, Promise<PdfWorkingSession<File>>>();
	private readonly adapter: PdfSessionAdapter<File>;
	private readonly debounceMs: number;
	private readonly maxWaitMs: number;
	private readonly maxOpenSessions: number;
	private readonly maxCleanBaseBytes: number;
	private useCounter = 0;

	constructor(
		adapter: PdfSessionAdapter<File>,
		options?: {
			debounceMs?: number;
			maxWaitMs?: number;
			maxOpenSessions?: number;
			maxCleanBaseBytes?: number;
		},
	) {
		this.adapter = adapter;
		this.debounceMs = options?.debounceMs ?? FLUSH_DEBOUNCE_MS;
		this.maxWaitMs = options?.maxWaitMs ?? FLUSH_MAX_WAIT_MS;
		this.maxOpenSessions = Math.max(1, options?.maxOpenSessions ?? MAX_OPEN_SESSIONS);
		this.maxCleanBaseBytes = Math.max(1, options?.maxCleanBaseBytes ?? MAX_CLEAN_BASE_BYTES);
	}

	hasSession(path: string): boolean {
		return this.sessions.has(normalizeVaultRelativePath(path));
	}

	hasDirtySessions(): boolean {
		for (const session of this.sessions.values()) {
			if (!session.disposed && session.revision > session.flushedRevision) return true;
		}
		return false;
	}

	isDirty(path: string): boolean {
		const session = this.sessions.get(normalizeVaultRelativePath(path));
		return Boolean(session && !session.disposed && session.revision > session.flushedRevision);
	}

	getPendingOverlays(path: string): PendingOverlayEntry[] {
		const session = this.sessions.get(normalizeVaultRelativePath(path));
		if (!session || session.disposed) return [];
		return [...session.pendingAddedRefs.values()].sort(
			(a, b) => a.pageIndex - b.pageIndex || a.revision - b.revision,
		);
	}

	historyStatus(file: File, path: string): { canUndo: boolean; canRedo: boolean } {
		const key = normalizeVaultRelativePath(path);
		const session = this.sessions.get(key);
		if (!session || session.disposed || session.file !== file) {
			return { canUndo: false, canRedo: false };
		}
		return {
			canUndo: session.undoCursor > 0,
			canRedo: session.undoCursor < session.undoStack.length,
		};
	}

	getSaveStatus(path: string): PdfSaveStatusSnapshot {
		const session = this.sessions.get(normalizeVaultRelativePath(path));
		if (!session || session.disposed) return { status: 'idle' };
		if (session.lastFlushError !== null) {
			return { status: 'error', errorMessage: session.lastFlushError };
		}
		if (session.isFlushing || session.revision > session.flushedRevision) {
			return { status: 'saving' };
		}
		return { status: 'idle' };
	}

	async getStoredQuotesForFingerprint(
		path: string,
		fingerprint: string,
		options?: StoredQuotesOptions,
	): Promise<StoredQuotesByReference | null> {
		const key = normalizeVaultRelativePath(path);
		const session = this.sessions.get(key);
		if (!session || session.disposed || session.revision > session.flushedRevision ||
			session.lastDiskFingerprint !== fingerprint) {
			return null;
		}
		return this.enqueueInMemory(session, async () => {
			if (session.disposed || session.revision > session.flushedRevision ||
				session.lastDiskFingerprint !== fingerprint) {
				return null;
			}
			return getStoredQuotesFromDoc(session.pdfDoc, options);
		});
	}

	async warmSession(file: File): Promise<void> {
		const key = normalizeVaultRelativePath(file.path);
		if (this.sessions.has(key) || this.opening.has(key)) return;
		await this.ensureSession(file);
	}

	/** Records that the UI successfully painted pages up through revision and
	 * returns the remaining pending overlays (preserving newer edits). */
	confirmVisualRefresh(path: string, pageIndexes: readonly number[], revision: number): PendingOverlayEntry[] {
		const key = normalizeVaultRelativePath(path);
		const session = this.sessions.get(key);
		if (!session || session.disposed) return [];
		this.markPagesVisuallyRefreshed(session, pageIndexes, revision);
		return this.getPendingOverlays(key);
	}

	/** Returns the highlight index from memory in O(1) without waiting for any
	 * in-flight background flush, loading once when the session is cold. */
	async getHighlightIndex(file: File, pageIndex?: number): Promise<HighlightIndex> {
		const key = normalizeVaultRelativePath(file.path);
		const existing = this.sessions.get(key);
		if (existing && this.isCleanSessionStale(existing, file)) this.dropSession(key);
		const session = await this.ensureSession(file);
		return this.enqueueInMemory(session, async () => {
			session.lastUsed = ++this.useCounter;
			if (pageIndex === undefined && session.indexedPages.size < session.pdfDoc.getPageCount()) {
				session.highlightIndex = buildHighlightIndexFromDoc(session.pdfDoc, session.sessionFingerprint);
				session.indexedPages = new Set(Array.from({ length: session.pdfDoc.getPageCount() }, (_, index) => index));
			} else if (pageIndex !== undefined) {
				this.indexPage(session, pageIndex);
			}
			return session.highlightIndex;
		});
	}

	private indexPage(session: PdfWorkingSession<File>, pageIndex: number): void {
		if (session.indexedPages.has(pageIndex) || pageIndex < 0 || pageIndex >= session.pdfDoc.getPageCount()) return;
		session.highlightIndex.set(pageIndex, indexHighlightPageFromDoc(session.pdfDoc, pageIndex, session.sessionFingerprint));
		session.indexedPages.add(pageIndex);
	}

	getPageNotes(path: string, pageIndex: number): ReturnType<typeof getSessionPageNotes> | undefined {
		return this.sessions.get(path)?.pageNotes.get(pageIndex);
	}

	hasViewProjection(path: string): boolean {
		const session = this.sessions.get(path);
		return Boolean(session && (session.flushedRevision > 0 || session.ownWriteStat) && (session.overlayPages.size || session.standaloneRefs.size));
	}

	/** A newly opened pane can have loaded our persisted overlays into its canvas. */
	async getViewProjection(path: string): Promise<{ bytes: Uint8Array; pages: number[]; isDiskCurrent(): boolean } | null> {
		const session = this.sessions.get(path);
		if (!session || session.flushedRevision === 0 && !session.ownWriteStat) return null;
		return this.enqueueInMemory(session, async () => {
			if (session.disposed) return null;
			const epoch = session.externalModifyEpoch;
			const isDiskCurrent = () => {
				const live = session.file.stat;
				const own = session.ownWriteStat;
				return !session.disposed && session.externalModifyEpoch === epoch &&
					((own?.size === live.size && own.mtime === live.mtime) ||
					(!session.diskCheckRequired && session.openedStat.size === live.size && session.openedStat.mtime === live.mtime));
			};
			if (!isDiskCurrent()) throw new Error('The view projection is waiting for disk verification.');
			// Include removed session refs too: a pane may have opened on the previous disk revision.
			const pages = new Set([...session.overlayPages, ...session.standaloneRefs.values()]);
			for (const [page, revision] of session.canvasDirtyRevision) {
				if (revision > session.flushedRevision) pages.add(page);
			}
			return pages.size ? { bytes: await this.serializeView(session), pages: [...pages], isDiskCurrent } : null;
		});
	}


	mutate(file: File, op: SessionMutationOp): Promise<SessionMutationResult> {
		return this.trackMutation(this.applyMutation(file, op));
	}

	private trackMutation<T>(operation: Promise<T>): Promise<T> {
		this.pendingMutations.add(operation);
		const remove = () => this.pendingMutations.delete(operation);
		void operation.then(remove, remove);
		return operation;
	}

	private async applyMutation(file: File, op: SessionMutationOp): Promise<SessionMutationResult> {
		const key = normalizeVaultRelativePath(file.path);
		let session = await this.ensureSession(file);
		if (this.isCleanSessionStale(session, file)) {
			this.dropSession(key);
			session = await this.ensureSession(file);
		}
		return this.enqueueInMemory(session, async () => {
			if (session.disposed || !this.adapter.isFileCurrent(file, key)) {
				throw new Error(`PDF is no longer at "${key}". Select it again before changing highlights.`);
			}
			session.lastUsed = ++this.useCounter;

			let activeOp = op;
			if (session.incrementalMode === 'full-rewrite') {
				activeOp = await this.upgradeEncryptedSessionBeforeMutation(session, op);
			}

			if (activeOp.kind === 'add-highlights') {
				const { addedRefs, changedPageIndexes, patches } = addHighlightsToDoc(
					session.pdfDoc,
					session.baseSnapshot,
					activeOp.optionsList,
				);
				const addedOverlays: Omit<PendingOverlayEntry, 'revision'>[] = [];
				activeOp.optionsList.forEach((opt, idx) => {
					const ref = addedRefs[idx];
					if (!ref) return;
					addedOverlays.push({
						refKey: refKeyOf(ref),
						pageIndex: opt.pageIndex,
						quadPoints: [...opt.quadPoints],
						colorCss: rgbToCss(opt.color),
						opacity: opt.opacity ?? 1,
						isRegion: opt.isRegion,
					});
				});
				return this.commitInMemoryMutation(
					session,
					changedPageIndexes,
					patches,
					'overlay-only',
					(revision) => {
						for (const entry of addedOverlays) {
							session.pendingAddedRefs.set(entry.refKey, { ...entry, revision });
						}
					},
				);
			}

			if (activeOp.kind === 'replace-overlapping') {
				const { addedAnnotations, removedRefs, changedPageIndexes, patches } = replaceOverlappingHighlightsInDoc(
					session.pdfDoc,
					session.baseSnapshot,
					activeOp.optionsList,
				);
				const removedBaked = removedRefs.some((ref) => !session.pendingAddedRefs.has(refKeyOf(ref)));
				const mode: VisualRefreshMode = removedBaked ? 'memory-canvas-refresh' : 'overlay-only';
				const addedOverlays: Omit<PendingOverlayEntry, 'revision'>[] = addedAnnotations.map(({ ref, replacement }) => ({
					refKey: refKeyOf(ref),
					pageIndex: replacement.options.pageIndex,
					quadPoints: [...replacement.options.quadPoints],
					colorCss: rgbToCss(replacement.options.color),
					opacity: replacement.opacity,
				}));
				return this.commitInMemoryMutation(
					session,
					changedPageIndexes,
					patches,
					mode,
					(revision) => {
						for (const ref of removedRefs) session.pendingAddedRefs.delete(refKeyOf(ref));
						for (const entry of addedOverlays) {
							session.pendingAddedRefs.set(entry.refKey, { ...entry, revision });
						}
					},
				);
			}

			if (activeOp.kind === 'recolor') {
				this.assertTargetMatchesSession(session, activeOp.target);
				const { updatedCount, patches } = recolorHighlightInDoc(session.pdfDoc, session.baseSnapshot, {
					pageIndex: activeOp.target.pageIndex,
					objectNumber: activeOp.target.objectNumber,
					generationNumber: activeOp.target.generationNumber,
					geometrySignature: activeOp.target.geometrySignature,
					color: activeOp.color,
				});
				if (updatedCount === 0) {
					return {
						changed: false,
						revision: session.revision,
						changedPageIndexes: [],
						visualMode: 'overlay-only',
						pendingOverlays: this.getPendingOverlays(key),
						highlightIndex: session.highlightIndex,
						sessionFingerprint: session.sessionFingerprint,
					};
				}
				const refKey = targetRefKey(activeOp.target);
				const pending = session.pendingAddedRefs.get(refKey);
				const nextColorCss = rgbToCss(activeOp.color);
				const mode: VisualRefreshMode = pending ? 'overlay-only' : 'memory-canvas-refresh';
				return this.commitInMemoryMutation(
					session,
					[activeOp.target.pageIndex],
					patches,
					mode,
					(revision) => {
						if (pending) {
							session.pendingAddedRefs.set(refKey, {
								...pending,
								colorCss: nextColorCss,
								revision,
							});
						}
					},
				);
			}

			if (activeOp.kind === 'set-note') {
				const effectiveTarget = this.resolveTargetForNote(session, activeOp.target);
				const { updatedCount, patches } = setHighlightNoteInDoc(session.pdfDoc, session.baseSnapshot, {
					pageIndex: effectiveTarget.pageIndex,
					objectNumber: effectiveTarget.objectNumber,
					generationNumber: effectiveTarget.generationNumber,
					geometrySignature: effectiveTarget.geometrySignature,
					note: activeOp.note,
				});
				if (updatedCount === 0) {
					return {
						changed: false,
						revision: session.revision,
						changedPageIndexes: [],
						visualMode: 'overlay-only',
						pendingOverlays: this.getPendingOverlays(key),
						highlightIndex: session.highlightIndex,
						sessionFingerprint: session.sessionFingerprint,
					};
				}

				return this.commitInMemoryMutation(
					session,
					[effectiveTarget.pageIndex],
					patches,
					'overlay-only',
					() => {},
				);
			}

			if (activeOp.kind === 'remove') {
				this.assertTargetMatchesSession(session, activeOp.target);
				const { removedCount, removedRef, patches } = removeHighlightInDoc(
					session.pdfDoc,
					session.baseSnapshot,
					{
						pageIndex: activeOp.target.pageIndex,
						objectNumber: activeOp.target.objectNumber,
						generationNumber: activeOp.target.generationNumber,
						geometrySignature: activeOp.target.geometrySignature,
					},
				);
				if (removedCount === 0) {
					return {
						changed: false,
						revision: session.revision,
						changedPageIndexes: [],
						visualMode: 'overlay-only',
						pendingOverlays: this.getPendingOverlays(key),
						highlightIndex: session.highlightIndex,
						sessionFingerprint: session.sessionFingerprint,
					};
				}
				const refKey = refKeyOf(removedRef);
				const wasPending = session.pendingAddedRefs.has(refKey);
				const mode: VisualRefreshMode = wasPending ? 'overlay-only' : 'memory-canvas-refresh';
				return this.commitInMemoryMutation(session, [activeOp.target.pageIndex], patches, mode, () => {
					if (wasPending) session.pendingAddedRefs.delete(refKey);
				});
			}

			// add-page-note
			const { addedRef, patches } = addPageNoteToDoc(session.pdfDoc, session.baseSnapshot, {
				pageIndex: activeOp.pageIndex,
				point: activeOp.point,
				note: activeOp.note,
			});
			session.standaloneRefs.set(refKeyOf(addedRef), activeOp.pageIndex);
			return this.commitInMemoryMutation(session, [activeOp.pageIndex], patches, 'overlay-only', () => {});
		});
	}

	undoOrRedo(file: File, direction: 'undo' | 'redo'): Promise<SessionUndoResult> {
		return this.trackMutation(this.applyHistory(file, direction));
	}

	private async applyHistory(file: File, direction: 'undo' | 'redo'): Promise<SessionUndoResult> {
		const key = normalizeVaultRelativePath(file.path);
		const session = this.sessions.get(key);
		if (!session || session.disposed || session.file !== file) {
			return {
				status: 'empty',
				revision: 0,
				changedPageIndexes: [],
				visualMode: 'memory-canvas-refresh',
				pendingOverlays: [],
				highlightIndex: new Map(),
			};
		}
		return this.enqueueInMemory(session, async () => {
			if (session.disposed || !this.adapter.isFileCurrent(file, key)) {
				throw new Error(`PDF is no longer at "${key}".`);
			}
			const stepIndex = direction === 'undo' ? session.undoCursor - 1 : session.undoCursor;
			if (stepIndex < 0 || stepIndex >= session.undoStack.length) {
				return {
					status: 'empty',
					revision: session.revision,
					changedPageIndexes: [],
					visualMode: 'memory-canvas-refresh',
					pendingOverlays: this.getPendingOverlays(key),
					highlightIndex: session.highlightIndex,
				};
			}
			const entry = session.undoStack[stepIndex]!;
			const changedPageIndexes = applyUndoPatchToDoc(session.pdfDoc, session.baseSnapshot, entry.patches, direction);
			session.undoCursor += direction === 'undo' ? -1 : 1;

			const toRestore = direction === 'undo' ? entry.overlaysBefore : entry.overlaysAfter;
			const touchedRefs = new Set([...entry.overlaysBefore, ...entry.overlaysAfter].map(({ refKey }) => refKey));
			const result = await this.finalizeRevisionChange(
				session,
				changedPageIndexes,
				entry.canvasChanged ? 'memory-canvas-refresh' : 'overlay-only',
				(revision) => {
					for (const ref of touchedRefs) session.pendingAddedRefs.delete(ref);
					for (const overlay of toRestore) session.pendingAddedRefs.set(overlay.refKey, { ...overlay, revision });
				},
			);
			this.adapter.onHistoryChanged?.(session.file, session.path);
			return {
				status: 'applied',
				revision: result.revision,
				changedPageIndexes: result.changedPageIndexes,
				visualMode: result.visualMode,
				memoryBytes: result.memoryBytes,
				pendingOverlays: result.pendingOverlays,
				highlightIndex: result.highlightIndex,
			};
		});
	}

	/** Immediately writes any pending edits for this PDF path to disk after checking
	 * for external modifications. Safe to call when no session or clean session exists. */
	async flushNow(path: string): Promise<void> {
		const key = normalizeVaultRelativePath(path);
		const session = this.sessions.get(key);
		if (!session || session.disposed) return;
		this.clearSessionTimers(session);

		if (session.revision <= session.flushedRevision) {
			await session.flushQueue;
			return;
		}

		// Serialize the disk flush through flushQueue so two concurrent flushNow
		// callers never race writeBinary calls, while keeping inMemoryQueue unlocked
		// during the slow disk I/O.
		const run = session.flushQueue.then(() => this.performFlush(session));
		session.flushQueue = run.then(() => undefined, () => undefined);
		await run;
	}

	async flushAllDirty(): Promise<void> {
		await Promise.allSettled(this.pendingMutations);
		const dirtyPaths = [...this.sessions.values()]
			.filter((session) => !session.disposed && session.revision > session.flushedRevision)
			.map((session) => session.path);
		await Promise.allSettled(dirtyPaths.map((path) => this.flushNow(path)));
	}

	/** Evict closed clean sessions that exceed the session count or clean-bytes budget. */
	trimCleanSessions(): void {
		this.evictCleanSessionsIfNeeded('', 0);
	}

	/** Flush dirty sessions that are no longer open in any PDF view (e.g. tab closed). */
	async flushClosedSessions(openPaths: ReadonlySet<string>): Promise<void> {
		const closedDirty = [...this.sessions.values()]
			.filter((session) => !session.disposed && session.revision > session.flushedRevision && !openPaths.has(session.path))
			.map((session) => session.path);
		await Promise.allSettled(closedDirty.map((path) => this.flushNow(path)));
		this.evictCleanSessionsIfNeeded('', 0);
	}

	/** Notifies the session manager of an Obsidian vault 'modify' event. Clean
	 * sessions modified externally are evicted; own flush echoes and delayed
	 * iCloud coordination callbacks are checked safely without losing Undo/Redo. */
	onExternalModify(path: string, currentStatSize?: number): boolean {
		const key = normalizeVaultRelativePath(path);
		const session = this.sessions.get(key);
		if (!session || session.disposed) return false;
		const mtime = session.file.stat.mtime;
		const size = currentStatSize ?? session.file.stat.size;
		if (session.ownWriteStat?.mtime === mtime && session.ownWriteStat.size === size) return false;
		if (!session.diskCheckRequired && mtime === session.openedStat.mtime && size === session.openedStat.size &&
			session.lastOwnWriteCompletedAt > -Infinity) return false;
		session.externalModifyEpoch++;
		session.diskCheckRequired = true;
		if (session.isFlushing) return false;
		if (session.revision > session.flushedRevision) {
			// Preserve unsaved edits in memory; the next flushNow will run the exact
			// disk byte comparison and invoke onExternalConflict before any write.
			return false;
		}
		this.pruneRecentOwnWriteSizes(session);
		if (currentStatSize !== undefined) {
			if (currentStatSize === session.lastDiskByteLength) {
				void this.verifyCleanSessionAgainstDisk(session);
				return false;
			}
			if (session.recentOwnWriteByteLengths.has(currentStatSize)) {
				void this.verifyCleanSessionAgainstDisk(session);
				return false;
			}
			this.dropSession(key);
			return true;
		}
		void this.verifyCleanSessionAgainstDisk(session);
		return false;
	}

	private async verifyCleanSessionAgainstDisk(session: PdfWorkingSession<File>): Promise<void> {
		if (session.externalVerifyInFlight || session.disposed || session.isFlushing ||
			session.revision > session.flushedRevision) return;
		session.externalVerifyInFlight = true;
		try {
			while (!session.disposed && !session.isFlushing && session.revision <= session.flushedRevision) {
				if (!this.adapter.isFileCurrent(session.file, session.path)) {
					this.dropSession(session.path);
					return;
				}
				const epoch = session.externalModifyEpoch;
				const { mtime, size } = session.file.stat;
				const diskBytes = await this.adapter.readBinary(session.file);
				const matches = diskBytes.byteLength === session.lastDiskByteLength &&
					await fingerprintPdfBytes(diskBytes) === session.lastDiskFingerprint;
				if (session.disposed || session.isFlushing || session.revision > session.flushedRevision) return;
				if (session.externalModifyEpoch !== epoch || session.file.stat.mtime !== mtime || session.file.stat.size !== size) continue;
				if (matches) {
					session.openedStat = { mtime, size: session.lastDiskByteLength };
					session.diskCheckRequired = false;
					this.adapter.onDiskVerified?.(session.file);
				} else this.dropSession(session.path);
				return;
			}
		} catch {
			if (!session.disposed && !session.isFlushing && session.revision <= session.flushedRevision) {
				this.dropSession(session.path);
			}
		} finally {
			session.externalVerifyInFlight = false;
		}
	}

	private pruneRecentOwnWriteSizes(session: PdfWorkingSession<File>, now = Date.now()): void {
		for (const [size, recordedAt] of session.recentOwnWriteByteLengths) {
			if (now - recordedAt > OWN_WRITE_SIZE_MEMORY_MS) session.recentOwnWriteByteLengths.delete(size);
		}
	}

	onFileRemovedOrRenamed(path: string): void {
		const key = normalizeVaultRelativePath(path);
		this.dropSession(key);
	}

	disposeAll(): void {
		for (const key of [...this.sessions.keys()]) this.dropSession(key);
		this.opening.clear();
	}

	private async ensureSession(file: File): Promise<PdfWorkingSession<File>> {
		const key = normalizeVaultRelativePath(file.path);
		const existing = this.sessions.get(key);
		if (existing && !existing.disposed && existing.file === file) {
			return existing;
		}
		if (existing) this.dropSession(key);

		const pending = this.opening.get(key);
		if (pending) return pending;

		const loadPromise = (async () => {
			if (!this.adapter.isFileCurrent(file, key)) {
				throw new Error(`PDF is no longer at "${key}".`);
			}
			const openedStat = { ...file.stat };
			const raw = await this.adapter.readBinary(file);
			const baseBytes = raw instanceof Uint8Array ? new Uint8Array(raw) : new Uint8Array(raw);
			const baseFingerprint = await fingerprintPdfBytes(baseBytes);
			if (!this.adapter.isFileCurrent(file, key)) {
				throw new Error(`PDF changed while loading "${key}".`);
			}
			const loaded = await loadPdfDocForSession(baseBytes);
			const highlightIndex: HighlightIndex = new Map();
			const session: PdfWorkingSession<File> = {
				file,
				path: key,
				baseBytes,
				baseFingerprint,
				basePrevStartXRef: loaded.basePrevStartXRef,
				lastDiskFingerprint: baseFingerprint,
				lastDiskByteLength: baseBytes.byteLength,
				recentOwnWriteByteLengths: new Map(),
				externalVerifyInFlight: false,
				openedStat,
				diskCheckRequired: openedStat.size !== baseBytes.byteLength,
				externalModifyEpoch: 0,
				pdfDoc: loaded.pdfDoc,
				baseSnapshot: loaded.baseSnapshot,
				incrementalMode: loaded.incrementalMode,
				revision: 0,
				flushedRevision: 0,
				pageVisualRevision: new Map(),
				canvasDirtyRevision: new Map(),
				standaloneRefs: new Map(),
				indexedPages: new Set(),
				pageNotes: new Map(),
				overlayPages: new Set(),
				dirtyPages: new Set(),
				pendingAddedRefs: new Map(),
				cachedSerialized: null,
				highlightIndex,
				sessionFingerprint: baseFingerprint,
				acceptedCleanFingerprints: new Set([baseFingerprint]),
				undoStack: [],
				undoCursor: 0,
				debounceTimer: null,
				maxWaitTimer: null,
				inMemoryQueue: Promise.resolve(),
				flushQueue: Promise.resolve(),
				isFlushing: false,
				lastFlushError: null,
				lastOwnWriteCompletedAt: -Infinity,
				lastUsed: ++this.useCounter,
				disposed: false,
			};
			this.evictCleanSessionsIfNeeded(key, baseBytes.byteLength);
			this.sessions.set(key, session);
			return session;
		})();

		this.opening.set(key, loadPromise);
		try {
			return await loadPromise;
		} finally {
			if (this.opening.get(key) === loadPromise) this.opening.delete(key);
		}
	}

	private isCleanSessionStale(session: PdfWorkingSession<File>, file: File): boolean {
		if (session.revision > session.flushedRevision || session.isFlushing) return false;
		if (Date.now() - session.lastOwnWriteCompletedAt <= OWN_WRITE_EVENT_GRACE_MS) return false;
		this.pruneRecentOwnWriteSizes(session);
		if (file.stat.size !== session.lastDiskByteLength && !session.recentOwnWriteByteLengths.has(file.stat.size)) {
			return true;
		}
		// Never treat an updated mtime alone as stale after our own flush when
		// file size still matches the bytes we wrote.
		if (session.lastOwnWriteCompletedAt > -Infinity && file.stat.size === session.lastDiskByteLength) {
			return false;
		}
		return session.openedStat.mtime !== file.stat.mtime || session.openedStat.size !== file.stat.size;
	}

	private async upgradeEncryptedSessionBeforeMutation(
		session: PdfWorkingSession<File>,
		op: SessionMutationOp,
	): Promise<SessionMutationOp> {
		let mappedTargetOrder: { pageIndex: number; annotsOrder: number; geometrySignature?: string } | null = null;
		let validatedTarget: HighlightTarget | null = null;
		if (op.kind === 'recolor' || op.kind === 'remove') {
			this.assertTargetMatchesSession(session, op.target);
			validatedTarget = op.target;
		} else if (op.kind === 'set-note') {
			validatedTarget = this.resolveTargetForNote(session, op.target);
		}
		if (validatedTarget) {
			const target = validatedTarget;
			this.indexPage(session, target.pageIndex);
			const pageEntries = session.highlightIndex.get(target.pageIndex) ?? [];
			const match = pageEntries.find((entry) =>
				entry.target?.objectNumber === target.objectNumber &&
				entry.target?.generationNumber === target.generationNumber,
			);
			if (match) {
				mappedTargetOrder = {
					pageIndex: target.pageIndex,
					annotsOrder: match.annotsOrder,
					geometrySignature: target.geometrySignature,
				};
			}
		}

		const decryptedBase = await serializeSessionBytes(session.pdfDoc, session.baseBytes, null, 'full-rewrite', 0);
		const upgraded = await loadPdfDocForSession(decryptedBase);
		if (upgraded.incrementalMode !== 'full-rewrite' && upgraded.baseSnapshot) {
			session.baseBytes = decryptedBase;
			session.basePrevStartXRef = upgraded.basePrevStartXRef;
			session.pdfDoc = upgraded.pdfDoc;
			session.baseSnapshot = upgraded.baseSnapshot;
			session.incrementalMode = upgraded.incrementalMode;
			session.highlightIndex = new Map();
			session.indexedPages.clear();
			if (mappedTargetOrder && (op.kind === 'recolor' || op.kind === 'set-note' || op.kind === 'remove')) {
				const order = mappedTargetOrder;
				this.indexPage(session, order.pageIndex);
				const upgradedEntries = session.highlightIndex.get(order.pageIndex) ?? [];
				const remapped = upgradedEntries.find((entry) =>
					entry.annotsOrder === order.annotsOrder &&
					entry.target &&
					(!order.geometrySignature ||
						entry.target.geometrySignature === order.geometrySignature),
				);
				if (remapped?.target) {
					return { ...op, target: remapped.target };
				}
			}
		}
		return op;
	}

	private assertTargetMatchesSession(session: PdfWorkingSession<File>, target: HighlightTarget): void {
		if (target.sourceFingerprint === session.sessionFingerprint ||
			session.acceptedCleanFingerprints.has(target.sourceFingerprint)) {
			return;
		}
		throw new Error('Inscribe PDF: highlight target belongs to an earlier PDF state. Click the highlight again before changing it.');
	}

	private resolveTargetForNote(session: PdfWorkingSession<File>, target: HighlightTarget): HighlightTarget {
		if (target.sourceFingerprint === session.sessionFingerprint ||
			session.acceptedCleanFingerprints.has(target.sourceFingerprint)) {
			return target;
		}
		const reinspected = reinspectHighlightTargetInDoc(session.pdfDoc, target, session.sessionFingerprint);
		if (!reinspected) {
			throw new Error('The original highlight is no longer uniquely identifiable. Reopen its popup before trying again; your draft is still here.');
		}
		return reinspected;
	}

	private async commitInMemoryMutation(
		session: PdfWorkingSession<File>,
		changedPageIndexes: number[],
		patches: PdfObjectUndoPatch[],
		visualMode: VisualRefreshMode,
		onBeforeFinalize: (nextRevision: number) => void,
	): Promise<SessionMutationResult> {
		if (session.undoCursor < session.undoStack.length) {
			session.undoStack.splice(session.undoCursor);
		}
		const pages = new Set(changedPageIndexes);
		const before = new Map([...session.pendingAddedRefs].filter(([, entry]) => pages.has(entry.pageIndex)));
		const result = await this.finalizeRevisionChange(session, changedPageIndexes, visualMode, onBeforeFinalize);
		const after = session.pendingAddedRefs;
		const overlaysBefore = [...before.values()].filter((entry) => after.get(entry.refKey) !== entry);
		const overlaysAfter = [...after.values()].filter((entry) => pages.has(entry.pageIndex) && before.get(entry.refKey) !== entry);
		for (const entry of overlaysAfter) session.overlayPages.add(entry.pageIndex);
		session.undoStack.push({ patches, overlaysBefore, overlaysAfter, canvasChanged: visualMode === 'memory-canvas-refresh' });
		session.undoCursor++;
		while (session.undoStack.length > MAX_UNDO_STEPS) {
			session.undoStack.shift();
			session.undoCursor--;
		}
		this.adapter.onHistoryChanged?.(session.file, session.path);
		return { changed: true, ...result };
	}

	private async finalizeRevisionChange(
		session: PdfWorkingSession<File>,
		changedPageIndexes: number[],
		visualMode: VisualRefreshMode,
		onUpdateOverlays: (nextRevision: number) => void,
	): Promise<Omit<SessionMutationResult, 'changed'>> {
		const nextRevision = session.revision + 1;
		session.revision = nextRevision;
		session.lastUsed = ++this.useCounter;
		for (const pageIndex of changedPageIndexes) {
			session.dirtyPages.add(pageIndex);
			session.indexedPages.add(pageIndex);
			if (visualMode === 'memory-canvas-refresh') session.canvasDirtyRevision.set(pageIndex, nextRevision);
		}
		onUpdateOverlays(nextRevision);

		const nextFingerprint = await syntheticRevisionFingerprint(session.baseFingerprint, nextRevision);
		session.sessionFingerprint = nextFingerprint;
		session.acceptedCleanFingerprints = new Set([nextFingerprint]);
		session.highlightIndex = updateHighlightIndexForPages(
			session.pdfDoc,
			nextFingerprint,
			session.highlightIndex,
			changedPageIndexes,
		);
		for (const pageIndex of changedPageIndexes) {
			session.pageNotes.set(pageIndex, getSessionPageNotes(session.pdfDoc, pageIndex)
				.filter((note) => note.subtype === 'Highlight' || session.standaloneRefs.has(note.id.replace(/R(\d*)$/, (_match, generation: string) => ':' + (generation || '0')))));
		}
		session.cachedSerialized = null;

		let memoryBytes: Uint8Array | undefined;
		if (visualMode === 'memory-canvas-refresh') {
			try { memoryBytes = await this.serializeView(session); }
			catch { /* A later flush can retry the visual projection. */ }
		}

		this.scheduleFlush(session);
		this.adapter.onSaveStatusChanged?.(session.file, session.path);

		return {
			revision: nextRevision,
			changedPageIndexes,
			visualMode,
			memoryBytes,
			pendingOverlays: this.getPendingOverlays(session.path),
			highlightIndex: session.highlightIndex,
			sessionFingerprint: nextFingerprint,
		};
	}

	/** PDF.js renders a projection of the canonical document without session-owned
	 * marks. Native raster refreshes therefore cannot bake those marks in. */
	private async serializeView(session: PdfWorkingSession<File>): Promise<Uint8Array> {
		const excluded = new Map<number, Set<string>>();
		const exclude = (pageIndex: number, key: string) => {
			const refs = excluded.get(pageIndex) ?? new Set<string>();
			refs.add(key);
			excluded.set(pageIndex, refs);
		};
		for (const entry of session.pendingAddedRefs.values()) exclude(entry.pageIndex, entry.refKey);
		for (const [key, pageIndex] of session.standaloneRefs) exclude(pageIndex, key);
		const annotsKey = PDFName.of('Annots');
		const restore: (() => void)[] = [];
		try {
			for (const [pageIndex, refs] of excluded) {
				const page = session.pdfDoc.getPage(pageIndex);
				const original = page.node.get(annotsKey);
				const annots = page.node.lookupMaybe(annotsKey, PDFArray);
				if (!original || !annots) continue;
				const filtered = PDFArray.withContext(session.pdfDoc.context);
				for (const ref of annots.asArray()) {
					if (!(ref instanceof PDFRef) || !refs.has(refKeyOf(ref))) filtered.push(ref);
				}
				page.node.set(annotsKey, filtered);
				restore.push(() => page.node.set(annotsKey, original));
			}
			return await serializeSessionBytes(session.pdfDoc, session.baseBytes, session.baseSnapshot,
				session.incrementalMode, session.basePrevStartXRef);
		} finally {
			for (const putBack of restore) putBack();
		}
	}

	private markPagesVisuallyRefreshed(
		session: PdfWorkingSession<File>,
		pageIndexes: readonly number[],
		revision: number,
	): void {
		for (const pageIndex of pageIndexes) {
			const prev = session.pageVisualRevision.get(pageIndex) ?? 0;
			if (revision > prev) session.pageVisualRevision.set(pageIndex, revision);
		}
	}

	private scheduleFlush(session: PdfWorkingSession<File>): void {
		if (session.disposed) return;
		if (!session.isFlushing && this.adapter.isOpen?.(session.file) === false) {
			void this.flushNow(session.path).catch(() => {});
			return;
		}
		if (session.debounceTimer !== null) clearTimeout(session.debounceTimer);
		session.debounceTimer = setTimeout(() => {
			session.debounceTimer = null;
			void this.flushNow(session.path).catch(() => {
				// Errors are reported through adapter.onFlushError inside performFlush.
			});
		}, this.debounceMs);

		if (session.maxWaitTimer === null) {
			session.maxWaitTimer = setTimeout(() => {
				session.maxWaitTimer = null;
				if (session.debounceTimer !== null) {
					clearTimeout(session.debounceTimer);
					session.debounceTimer = null;
				}
				void this.flushNow(session.path).catch(() => {
					// Errors are reported through adapter.onFlushError inside performFlush.
				});
			}, this.maxWaitMs);
		}
	}

	private clearSessionTimers(session: PdfWorkingSession<File>): void {
		if (session.debounceTimer !== null) {
			clearTimeout(session.debounceTimer);
			session.debounceTimer = null;
		}
		if (session.maxWaitTimer !== null) {
			clearTimeout(session.maxWaitTimer);
			session.maxWaitTimer = null;
		}
	}

	private async performFlush(session: PdfWorkingSession<File>): Promise<void> {
		if (session.disposed || session.revision <= session.flushedRevision) return;
		if (!this.adapter.isFileCurrent(session.file, session.path)) {
			const reason = `PDF is no longer at "${session.path}".`;
			this.dropSession(session.path);
			await this.adapter.onExternalConflict(session.file, session.path, reason);
			return;
		}

		session.isFlushing = true;
		session.lastFlushError = null;
		this.adapter.onSaveStatusChanged?.(session.file, session.path);
		try {
			// Snapshot + serialize under the fast in-memory queue, then release it
			// before touching disk so user edits never block on slow iCloud I/O.
			const snapshot = await this.enqueueInMemory(session, async () => {
				if (session.disposed || session.revision <= session.flushedRevision) return null;
				const flushRevision = session.revision;
				let bytes: Uint8Array;
				let fingerprint: string;
				if (session.cachedSerialized?.revision === flushRevision) {
					bytes = session.cachedSerialized.bytes;
					fingerprint = session.cachedSerialized.fingerprint ?? await fingerprintPdfBytes(bytes);
					session.cachedSerialized.fingerprint = fingerprint;
				} else {
					bytes = await serializeSessionBytes(
						session.pdfDoc,
						session.baseBytes,
						session.baseSnapshot,
						session.incrementalMode,
						session.basePrevStartXRef,
					);
					fingerprint = await fingerprintPdfBytes(bytes);
					session.cachedSerialized = { revision: flushRevision, bytes, fingerprint };
				}
				const dirtySnapshot = [...session.dirtyPages].sort((a, b) => a - b);
				const pagesToRefresh = dirtySnapshot.filter((pageIndex) =>
					(session.pageVisualRevision.get(pageIndex) ?? 0) < (session.canvasDirtyRevision.get(pageIndex) ?? 0));
				let visualBytes: Uint8Array | undefined;
				if (pagesToRefresh.length) {
					try { visualBytes = await this.serializeView(session); }
					catch { /* Persist the canonical bytes even if the viewer projection failed. */ }
				}
				return {
					flushRevision,
					bytes,
					fingerprint,
					pagesToRefresh,
					visualBytes,
					alreadyVisuallyRefreshed: pagesToRefresh.length === 0,
				};
			});

			if (!snapshot || session.disposed) return;

			// Only reject stable, different bytes. A delayed iCloud metadata echo
			// can invalidate a check in flight without changing the PDF itself.
			let diskMatches: boolean;
			let epoch: number;
			let mtime: number;
			let size: number;
			do {
				({ mtime, size } = session.file.stat);
				epoch = session.externalModifyEpoch;
				diskMatches = !session.diskCheckRequired && Number.isFinite(mtime) &&
					mtime === session.openedStat.mtime && size === session.lastDiskByteLength && size === session.openedStat.size;
				if (!diskMatches) {
					const diskBytes = await this.adapter.readBinary(session.file);
					diskMatches = diskBytes.byteLength === session.lastDiskByteLength &&
						await fingerprintPdfBytes(diskBytes) === session.lastDiskFingerprint;
				}
				if (session.disposed || !this.adapter.isFileCurrent(session.file, session.path)) return;
			} while (session.externalModifyEpoch !== epoch || session.file.stat.mtime !== mtime || session.file.stat.size !== size);

			if (!diskMatches) {
				const reason = `PDF changed externally on disk ("${session.path}"). Reloading the disk version to avoid overwriting external edits.`;
				this.dropSession(session.path);
				await this.adapter.onExternalConflict(session.file, session.path, reason);
				return;
			}

			await this.adapter.writeBinary(session.file, snapshot.bytes, {
				fingerprint: snapshot.fingerprint,
				pagesToRefresh: snapshot.pagesToRefresh,
				visualBytes: snapshot.visualBytes,
				flushRevision: snapshot.flushRevision,
				alreadyVisuallyRefreshed: snapshot.alreadyVisuallyRefreshed,
				isRevisionCurrent: () => !session.disposed && session.revision === snapshot.flushRevision,
				isDiskStatCurrent: () => !session.disposed && session.externalModifyEpoch === epoch &&
					session.file.stat.mtime === mtime && session.file.stat.size === size,
				markOwnWriteStarted: (writeMtime) => { session.ownWriteStat = { mtime: writeMtime, size: snapshot.bytes.byteLength }; },
			});

			const completedAt = Date.now();
			session.lastOwnWriteCompletedAt = completedAt;
			session.lastDiskFingerprint = snapshot.fingerprint;
			session.lastDiskByteLength = snapshot.bytes.byteLength;
			this.pruneRecentOwnWriteSizes(session, completedAt);
			session.recentOwnWriteByteLengths.set(snapshot.bytes.byteLength, completedAt);
			session.openedStat = session.ownWriteStat ?? { mtime: session.file.stat.mtime, size: snapshot.bytes.byteLength };
			session.diskCheckRequired = session.externalModifyEpoch !== epoch ||
				session.file.stat.mtime !== session.openedStat.mtime || session.file.stat.size !== session.openedStat.size;
			session.flushedRevision = Math.max(session.flushedRevision, snapshot.flushRevision);
			session.acceptedCleanFingerprints.add(snapshot.fingerprint);
			if (session.cachedSerialized?.revision === snapshot.flushRevision) {
				session.cachedSerialized = null;
			}

			if (!session.disposed && session.revision === snapshot.flushRevision) {
				this.markPagesVisuallyRefreshed(session, snapshot.pagesToRefresh, snapshot.flushRevision);
				session.dirtyPages.clear();
				this.adapter.onVisualSynced?.(session.file, session.path, snapshot.flushRevision, snapshot.pagesToRefresh);
			}

			session.isFlushing = false;
			if (!session.disposed) this.adapter.onSaveStatusChanged?.(session.file, session.path);

			if (!session.disposed && session.revision > session.flushedRevision) {
				this.scheduleFlush(session);
			}
		} catch (error) {
			session.isFlushing = false;
			session.lastFlushError = error instanceof Error ? error.message : String(error);
			if (!session.disposed) this.adapter.onSaveStatusChanged?.(session.file, session.path);
			this.adapter.onFlushError?.(session.file, session.path, error);
			throw error;
		} finally {
			session.ownWriteStat = undefined;
			session.isFlushing = false;
		}
	}

	private enqueueInMemory<T>(session: PdfWorkingSession<File>, task: () => Promise<T>): Promise<T> {
		const next = session.inMemoryQueue.then(task);
		session.inMemoryQueue = next.then(() => undefined, () => undefined);
		return next;
	}

	private dropSession(path: string): void {
		const session = this.sessions.get(path);
		if (!session) return;
		session.disposed = true;
		this.clearSessionTimers(session);
		session.pendingAddedRefs.clear();
		session.cachedSerialized = null;
		this.sessions.delete(path);
		this.adapter.onHistoryChanged?.(session.file, session.path);
		this.adapter.onSaveStatusChanged?.(session.file, session.path);
		this.adapter.onSessionDropped?.(session.file, session.path);
	}

	private evictCleanSessionsIfNeeded(incomingPath: string, incomingByteLength: number): void {
		const cleanSessions = () => [...this.sessions.values()]
			.filter((s) => s.path !== incomingPath && !((s.overlayPages.size || s.standaloneRefs.size) && this.adapter.isOpen?.(s.file)) && s.revision <= s.flushedRevision && !s.isFlushing)
			.sort((a, b) => a.lastUsed - b.lastUsed);

		while (this.sessions.size >= this.maxOpenSessions) {
			const victim = cleanSessions()[0];
			if (!victim) break;
			this.dropSession(victim.path);
		}

		let cleanBytes = cleanSessions().reduce((sum, s) => sum + s.baseBytes.byteLength, 0);
		while (cleanBytes + incomingByteLength > this.maxCleanBaseBytes) {
			const victim = cleanSessions()[0];
			if (!victim) break;
			cleanBytes -= victim.baseBytes.byteLength;
			this.dropSession(victim.path);
		}
	}
}

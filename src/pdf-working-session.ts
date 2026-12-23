import { PDFArray, PDFContext, PDFName, PDFRef, type PDFDocument } from '@cantoo/pdf-lib';
import {
	addHighlightsToDoc,
	addPageNoteToDoc,
	applyUndoPatchToDoc,
	withExplicitSnapshotTracking,
	buildHighlightIndexFromDoc,
	copyUndoPatch,
	indexHighlightPageFromDoc,
	getSessionPageNotes,
	getStoredQuotesFromDoc,
	loadPdfDocForSession,
	recolorHighlightInDoc,
	resizeHighlightInDoc,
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
import { createPdfUpdate, finishedPdfLength, joinBytes, noUpdates, sameBytes, type PdfUpdates } from './pdf-update';
import { matchesSavedPdf, savedPdfLength, wholePdf, type SavedPdf } from './saved-pdf';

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

/** One moment of a PDF, with everything a highlight scan needs from it. */
export interface PdfScanSnapshot {
	bytes: Uint8Array;
	fingerprint: string;
	storedQuotes: StoredQuotesByReference;
}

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
	| { kind: 'resize'; target: HighlightTarget; edit: Pick<AddHighlightOptions, 'box' | 'quadPoints'> & { quote: string } }
	| { kind: 'recolor'; target: HighlightTarget; color: RgbColor }
	| { kind: 'set-note'; target: HighlightTarget; note: string }
	| { kind: 'remove'; target: HighlightTarget }
	| { kind: 'add-page-note'; pageIndex: number; point: { x: number; y: number }; note: string };

export interface PdfSessionWriteContext {
	/** What the file holds once this write is done. */
	saved: SavedPdf;
	pagesToRefresh: number[];
	canvasRevisions: ReadonlyMap<number, number>;
	visualBytes?: Uint8Array;
	getVisualBytes?(): Promise<Uint8Array | undefined>;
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
	/** Returns a fresh, owned byte snapshot for the manager to retain. */
	readBinary(file: File): Promise<Uint8Array>;
	writeBinary(file: File, bytes: Uint8Array, context: PdfSessionWriteContext): Promise<void>;
	/** Adds a block to the end of the file. Without it every save writes the whole PDF. */
	appendBinary?(file: File, block: Uint8Array, context: PdfSessionWriteContext): Promise<void>;
	/** The file as it is on disk right now, or null when it is not there. */
	statFile?(file: File): Promise<{ mtime: number; size: number } | null>;
	isFileCurrent(file: File, path: string): boolean;
	writeConflictCopy?(file: File, bytes: Uint8Array): Promise<string>;
	onExternalConflict(file: File, path: string, reason: string): Promise<void> | void;
	onFlushError?(file: File, path: string, error: unknown): void;
	onHistoryChanged?(file: File, path: string): void;
	onSaveStatusChanged?(file: File, path: string): void;
	onSessionDropped?(file: File, path: string): void;
	onDiskVerified?(file: File): void;
	isOpen?(file: File): boolean;
	isActive?(file: File): boolean;
	onVisualSynced?(file: File, path: string, flushRevision: number, refreshedPages: number[]): void;
}

interface UndoEntry {
	readonly patches: PdfObjectUndoPatch[];
	readonly overlaysBefore: PendingOverlayEntry[];
	readonly overlaysAfter: PendingOverlayEntry[];
	readonly canvasChanged: boolean;
}

/** One save, prepared in memory. */
interface PreparedSave {
	readonly revision: number;
	readonly saved: SavedPdf;
	/** The new part, when the rest is what `previous` already describes. */
	readonly update?: { readonly block: Uint8Array; readonly updates: PdfUpdates };
	readonly previous: PdfUpdates;
	/** The complete file. Only built when something needs it. */
	bytes(): Uint8Array;
}

interface PdfWorkingSession<File extends SessionFileLike> {
	file: File;
	path: string;
	baseBytes: Uint8Array;
	/** The file as first read. Differs from `contentFingerprint` once an encrypted PDF is converted. */
	baseFingerprint: string;
	contentFingerprint: string;
	basePrevStartXRef: number;
	updates: PdfUpdates;
	disk: SavedPdf;
	/** The save on its way to disk, or an append that failed and may have arrived in part. */
	writing: PreparedSave | null;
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
	pendingAddedRefs: Map<string, PendingOverlayEntry>;
	preparedSave: PreparedSave | null;
	highlightIndex: HighlightIndex;
	sessionFingerprint: string;
	/** The last save, while the document still equals it. */
	acceptedSave: SavedPdf | null;
	undoStack: UndoEntry[];
	undoCursor: number;
	debounceTimer: ReturnType<typeof setTimeout> | null;
	maxWaitTimer: ReturnType<typeof setTimeout> | null;
	inMemoryQueue: Promise<void>;
	inMemoryJobs: number;
	flushQueue: Promise<void>;
	isFlushing: boolean;
	removed: boolean;
	conflictError?: PdfSaveConflictError;
	lastFlushError: string | null;
	lastOwnWriteCompletedAt: number;
	lastUsed: number;
	disposed: boolean;
}

type SuspendedSession<File extends SessionFileLike> = Pick<PdfWorkingSession<File>,
	'file' | 'path' | 'disk' | 'openedStat' | 'revision' | 'sessionFingerprint' |
	'pendingAddedRefs' | 'overlayPages' | 'standaloneRefs' | 'pageNotes' | 'undoStack' | 'undoCursor' | 'canvasDirtyRevision' |
	'externalModifyEpoch' | 'externalVerifyInFlight'
>;
const EMPTY_CANVAS_REVISIONS: ReadonlyMap<number, number> = new Map();

export class PdfSaveConflictError extends Error {}
export class PdfDiskChangedBeforeWriteError extends Error {}
class PdfPrewarmCancelled extends Error {}
class PdfSessionMoved extends Error {}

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
	private readonly suspended = new Map<string, SuspendedSession<File>>();
	private readonly pendingMutations = new Set<Promise<unknown>>();
	private readonly opening = new Map<string, Promise<PdfWorkingSession<File>>>();
	private readonly fingerprints = new WeakMap<SavedPdf, Promise<string>>();
	private readonly adapter: PdfSessionAdapter<File>;
	private readonly debounceMs: number;
	private readonly maxWaitMs: number;
	private readonly maxOpenSessions: number;
	private readonly maxCleanBaseBytes: number;
	private useCounter = 0;
	private disposed = false;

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
		const key = normalizeVaultRelativePath(path);
		return this.sessions.has(key) || this.suspended.has(key);
	}

	hasLoadedSession(path: string): boolean {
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
		const key = normalizeVaultRelativePath(path);
		const session = this.sessions.get(key) ?? this.suspended.get(key);
		if (!session) return [];
		return [...session.pendingAddedRefs.values()].sort(
			(a, b) => a.pageIndex - b.pageIndex || a.revision - b.revision,
		);
	}

	matchesHistoryFingerprint(file: File, fingerprint: string): boolean {
		const key = normalizeVaultRelativePath(file.path);
		const session = this.sessions.get(key) ?? this.suspended.get(key);
		return session?.file === file && session.sessionFingerprint === fingerprint;
	}

	historyStatus(file: File, path: string): { canUndo: boolean; canRedo: boolean } {
		const key = normalizeVaultRelativePath(path);
		const session = this.sessions.get(key) ?? this.suspended.get(key);
		if (!session || session.file !== file) {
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
		if (!session || session.disposed || session.revision > session.flushedRevision) return null;
		return this.enqueueInMemory(session, async () => {
			if (session.disposed || session.revision > session.flushedRevision ||
				await this.fingerprintOf(session, session.disk) !== fingerprint) {
				return null;
			}
			return getStoredQuotesFromDoc(session.pdfDoc, options);
		});
	}

	async warmSession(file: File, canStart?: () => boolean): Promise<boolean> {
		try {
			await this.ensureSession(file, canStart);
			return true;
		} catch (error) {
			if (!(error instanceof PdfPrewarmCancelled)) throw error;
			return false;
		}
	}

	/** Records that the UI successfully painted pages up through revision and
	 * returns the remaining pending overlays (preserving newer edits). */
	confirmVisualRefresh(path: string, pageIndexes: readonly number[], revision: number): PendingOverlayEntry[] {
		const key = normalizeVaultRelativePath(path);
		const session = this.sessions.get(key);
		if (session && !session.disposed) this.markPagesVisuallyRefreshed(session, pageIndexes, revision);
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

	/** The PDF as it stands in memory, unsaved edits included, for read-only scans.
	 * The fingerprint is the one its file has, or will have once those edits are saved. */
	async getScanSnapshot(file: File, options?: StoredQuotesOptions): Promise<PdfScanSnapshot> {
		const key = normalizeVaultRelativePath(file.path);
		const existing = this.sessions.get(key);
		if (existing && this.isCleanSessionStale(existing, file)) this.dropSession(key);
		const session = await this.ensureSession(file);
		return this.enqueueInMemory(session, async () => {
			if (session.conflictError) throw session.conflictError;
			session.lastUsed = ++this.useCounter;
			const storedQuotes = await getStoredQuotesFromDoc(session.pdfDoc, options);
			const unsaved = session.revision > session.flushedRevision ? await this.prepareSave(session) : null;
			const saved = unsaved?.saved ?? session.disk;
			const bytes = unsaved ? unsaved.bytes()
				: saved.tail.byteLength ? joinBytes(session.baseBytes, saved.tail)
				: saved.baseFingerprint === session.baseFingerprint ? session.baseBytes : await this.serialize(session);
			return { bytes, fingerprint: await this.fingerprintOf(session, saved, bytes), storedQuotes };
		});
	}

	private indexPage(session: PdfWorkingSession<File>, pageIndex: number): void {
		if (session.indexedPages.has(pageIndex) || pageIndex < 0 || pageIndex >= session.pdfDoc.getPageCount()) return;
		session.highlightIndex.set(pageIndex, indexHighlightPageFromDoc(session.pdfDoc, pageIndex, session.sessionFingerprint));
		session.indexedPages.add(pageIndex);
	}

	getPageNotes(path: string, pageIndex: number): ReturnType<typeof getSessionPageNotes> | undefined {
		return (this.sessions.get(path) ?? this.suspended.get(path))?.pageNotes.get(pageIndex);
	}

	hasViewProjection(path: string): boolean {
		const session = this.sessions.get(path);
		const state = session ?? this.suspended.get(path);
		return Boolean(state?.canvasDirtyRevision.size || state && (!session || session.flushedRevision > 0 || session.ownWriteStat) &&
			(state.overlayPages.size || state.standaloneRefs.size));
	}

	getCanvasRevisions(path: string): ReadonlyMap<number, number> {
		return (this.sessions.get(path) ?? this.suspended.get(path))?.canvasDirtyRevision ?? EMPTY_CANVAS_REVISIONS;
	}

	/** A newly opened pane can have loaded our persisted overlays into its canvas. */
	async getViewProjection(path: string, seed?: { revision: number; bytes: Uint8Array }): Promise<{
		bytes: Uint8Array; pages: number[]; canvasRevisions: ReadonlyMap<number, number>; isDiskCurrent(): boolean;
	} | null> {
		if (!this.hasViewProjection(path)) return null;
		const suspended = this.suspended.get(path);
		const session = this.sessions.get(path) ?? (suspended && await this.ensureSession(suspended.file));
		if (!session) return null;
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
			const pages = new Set<number>();
			if (session.flushedRevision > 0 || session.ownWriteStat) {
				for (const page of session.overlayPages) pages.add(page);
				for (const page of session.standaloneRefs.values()) pages.add(page);
			}
			const canvasRevisions = new Map(session.canvasDirtyRevision);
			for (const page of canvasRevisions.keys()) pages.add(page);
			if (!pages.size) return null;
			const bytes = seed?.revision === session.revision ? seed.bytes : await this.serializeView(session);
			return { bytes, pages: [...pages], canvasRevisions, isDiskCurrent };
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
		let session = await this.ensureSession(file);
		if (this.isCleanSessionStale(session, file)) {
			this.dropSession(session.path);
			session = await this.ensureSession(file);
		}
		return this.enqueueInMemory(session, async () => {
			const key = session.path;
			if (session.disposed || session.removed || !this.adapter.isFileCurrent(file, key)) {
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

			if (activeOp.kind === 'resize') {
				await this.assertTargetMatchesSession(session, activeOp.target);
				const patches = resizeHighlightInDoc(session.pdfDoc, session.baseSnapshot, activeOp.target, activeOp.edit);
				const key = targetRefKey(activeOp.target);
				const pending = session.pendingAddedRefs.get(key);
				return this.commitInMemoryMutation(session, [activeOp.target.pageIndex], patches,
					pending ? 'overlay-only' : 'memory-canvas-refresh', revision => {
						if (pending) session.pendingAddedRefs.set(key, { ...pending, quadPoints: [...activeOp.edit.quadPoints], revision });
					});
			}

			if (activeOp.kind === 'recolor') {
				await this.assertTargetMatchesSession(session, activeOp.target);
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
				const effectiveTarget = await this.resolveTargetForNote(session, activeOp.target);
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
				await this.assertTargetMatchesSession(session, activeOp.target);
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

	undoOrRedo(file: File, direction: 'undo' | 'redo', expectedFingerprint?: string): Promise<SessionUndoResult> {
		return this.trackMutation(this.applyHistory(file, direction, expectedFingerprint));
	}

	private async applyHistory(file: File, direction: 'undo' | 'redo', expectedFingerprint?: string): Promise<SessionUndoResult> {
		const key = normalizeVaultRelativePath(file.path);
		const suspended = this.suspended.get(key);
		const session = this.sessions.get(key) ?? (suspended?.file === file ? await this.ensureSession(file) : undefined);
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
			if (session.disposed || session.removed || !this.adapter.isFileCurrent(file, session.path)) {
				throw new Error(`PDF is no longer at "${session.path}".`);
			}
			const stepIndex = direction === 'undo' ? session.undoCursor - 1 : session.undoCursor;
			if ((expectedFingerprint !== undefined && session.sessionFingerprint !== expectedFingerprint) ||
				stepIndex < 0 || stepIndex >= session.undoStack.length) {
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

	/** Trim clean models above the budget after the active tab changes or a tab closes. */
	trimCleanSessions(): void {
		this.evictCleanSessionsIfNeeded();
	}

	/** Flush dirty sessions that are no longer open in any PDF view (e.g. tab closed). */
	async flushClosedSessions(openPaths: ReadonlySet<string>): Promise<void> {
		const closedDirty = [...this.sessions.values()]
			.filter((session) => !session.disposed && session.revision > session.flushedRevision && !openPaths.has(session.path))
			.map((session) => session.path);
		await Promise.allSettled(closedDirty.map((path) => this.flushNow(path)));
		this.trimCleanSessions();
	}

	/** Notifies the session manager of an Obsidian vault 'modify' event. Clean
	 * sessions modified externally are evicted; own flush echoes and delayed
	 * iCloud coordination callbacks are checked safely without losing Undo/Redo. */
	onExternalModify(path: string, currentStatSize?: number): boolean {
		const key = normalizeVaultRelativePath(path);
		const session = this.sessions.get(key);
		const suspended = this.suspended.get(key);
		if (!session && suspended) {
			suspended.externalModifyEpoch++;
			void this.verifySuspendedSession(suspended);
			return false;
		}
		if (!session || session.disposed) return false;
		const mtime = session.file.stat.mtime;
		const size = currentStatSize ?? session.file.stat.size;
		if (session.ownWriteStat?.mtime === mtime && session.ownWriteStat.size === size) return false;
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
			if (currentStatSize === savedPdfLength(session.disk)) {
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

	private async verifySuspendedSession(session: SuspendedSession<File>): Promise<void> {
		const { file } = session;
		if (session.externalVerifyInFlight) return;
		session.externalVerifyInFlight = true;
		try {
			while (this.suspended.get(session.path) === session) {
				const path = session.path;
				const { size, mtime } = file.stat;
				const epoch = session.externalModifyEpoch;
				const matches = await matchesSavedPdf(session.disk, await this.adapter.readBinary(file));
				if (this.suspended.get(session.path) !== session) return;
				if (session.path !== path || file.stat.size !== size || file.stat.mtime !== mtime || session.externalModifyEpoch !== epoch) continue;
				if (matches) session.openedStat = { size, mtime };
				else this.dropSession(path);
				return;
			}
		} catch { /* Retain the visual state until the file can be verified again. */ }
		finally { session.externalVerifyInFlight = false; }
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
				const path = session.path;
				const { mtime, size } = session.file.stat;
				let matches: boolean;
				try {
					matches = await matchesSavedPdf(session.disk, await this.adapter.readBinary(session.file));
				} catch {
					if (session.path !== path || session.externalModifyEpoch !== epoch) continue;
					return; // A temporary read failure is not evidence that the PDF changed.
				}
				if (session.disposed || session.isFlushing || session.revision > session.flushedRevision) return;
				if (session.externalModifyEpoch !== epoch || session.file.stat.mtime !== mtime || session.file.stat.size !== size) continue;
				if (matches) {
					session.openedStat = { mtime, size: savedPdfLength(session.disk) };
					session.diskCheckRequired = false;
					this.adapter.onDiskVerified?.(session.file);
				} else this.dropSession(session.path);
				return;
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

	onFileRemoved(path: string): void {
		const prefix = normalizeVaultRelativePath(path);
		for (const key of new Set([...this.sessions.keys(), ...this.suspended.keys()])) {
			if (key !== prefix && !key.startsWith(prefix + '/')) continue;
			const session = this.sessions.get(key);
			if (session && this.isDirty(key)) {
				session.removed = true;
				void this.flushNow(key).catch(() => {});
			} else this.dropSession(key);
		}
	}

	onPathRenamed(oldPath: string): void {
		const prefix = normalizeVaultRelativePath(oldPath);
		for (const sessions of [this.sessions, this.suspended] as const) {
			for (const [path, session] of [...sessions]) {
				if (path !== prefix && !path.startsWith(prefix + '/')) continue;
				const next = normalizeVaultRelativePath(session.file.path);
				if (path === next || !this.adapter.isFileCurrent(session.file, next)) continue;
				if (this.hasSession(next)) {
					// A simultaneously replaced destination has its own edits.
					// Recover the source independently rather than replacing it.
					if (this.isDirty(path)) void this.flushNow(path).catch(() => {});
					else this.dropSession(path);
					continue;
				}
				this.moveSession(sessions, path, next);
				session.externalModifyEpoch++;
				if ('pdfDoc' in session) {
					session.diskCheckRequired = true;
					if (session.revision > session.flushedRevision) void this.flushNow(next).catch(() => {});
					else void this.verifyCleanSessionAgainstDisk(session);
				} else void this.verifySuspendedSession(session);
			}
		}
	}

	private moveSession<S extends { path: string }>(sessions: Map<string, S>, path: string, next: string): void {
		const session = sessions.get(path);
		if (!session) return;
		sessions.delete(path);
		session.path = next;
		sessions.set(next, session);
	}

	disposeAll(): void {
		this.disposed = true;
		for (const key of [...this.sessions.keys()]) this.dropSession(key);
		for (const key of [...this.suspended.keys()]) this.dropSession(key);
		this.opening.clear();
	}

	private async ensureSession(file: File, canStart?: () => boolean): Promise<PdfWorkingSession<File>> {
		if (this.disposed) throw new Error('The PDF editing session is closed.');
		const key = normalizeVaultRelativePath(file.path);
		const existing = this.sessions.get(key);
		if (existing && !existing.disposed && existing.file === file) {
			return existing;
		}
		if (existing && this.isDirty(key)) {
			existing.removed = true;
			try { await this.flushNow(key); }
			catch (error) { if (!(error instanceof PdfSaveConflictError)) throw error; }
			return this.ensureSession(file, canStart);
		}
		if (existing) this.dropSession(key);

		const pending = this.opening.get(key);
		if (pending) {
			try { return await pending; }
			catch (error) {
				if (!(error instanceof PdfSessionMoved) && (!(error instanceof PdfPrewarmCancelled) || canStart)) throw error;
				if (this.opening.get(key) === pending) this.opening.delete(key);
				return this.ensureSession(file);
			}
		}

		const loadPromise = (async () => {
			const assertCurrentPath = () => {
				if (!this.disposed && this.adapter.isFileCurrent(file, key)) return;
				const current = normalizeVaultRelativePath(file.path);
				if (!this.disposed && current !== key && this.adapter.isFileCurrent(file, current)) throw new PdfSessionMoved();
				throw new Error(`PDF changed while loading "${key}".`);
			};
			assertCurrentPath();
			const openedStat = { ...file.stat };
			const bytes = await this.adapter.readBinary(file);
			if (canStart && !canStart()) throw new PdfPrewarmCancelled();
			// Leave out what an interrupted save left behind. The next save then writes the PDF whole.
			const finished = finishedPdfLength(bytes);
			const baseBytes = finished < bytes.byteLength ? bytes.slice(0, finished) : bytes;
			const baseFingerprint = await fingerprintPdfBytes(baseBytes);
			assertCurrentPath();
			if (canStart && !canStart()) throw new PdfPrewarmCancelled();
			this.evictCleanSessionsIfNeeded({ path: key, bytes: baseBytes.byteLength });
			// The parse cannot be interrupted, so keep its result even if reading resumed meanwhile.
			const loaded = await loadPdfDocForSession(baseBytes);
			const suspended = this.suspended.get(key);
			const isUnchanged = suspended?.file === file && await matchesSavedPdf(suspended.disk, bytes);
			assertCurrentPath();
			const resume = isUnchanged && this.suspended.get(key) === suspended ? suspended : undefined;
			if (this.suspended.has(key) && !resume) this.dropSession(key);
			const updates = noUpdates(loaded.basePrevStartXRef);
			const disk: SavedPdf = {
				baseLength: finished, baseFingerprint, tail: finished < bytes.byteLength ? bytes.slice(finished) : updates.tail,
			};
			const highlightIndex: HighlightIndex = new Map();
			const session: PdfWorkingSession<File> = {
				file,
				path: key,
				baseBytes,
				baseFingerprint,
				contentFingerprint: baseFingerprint,
				basePrevStartXRef: loaded.basePrevStartXRef,
				updates,
				disk,
				writing: null,
				recentOwnWriteByteLengths: new Map(),
				externalVerifyInFlight: false,
				openedStat,
				diskCheckRequired: openedStat.size !== bytes.byteLength,
				externalModifyEpoch: 0,
				pdfDoc: loaded.pdfDoc,
				baseSnapshot: loaded.baseSnapshot,
				incrementalMode: loaded.incrementalMode,
				revision: resume?.revision ?? 0,
				flushedRevision: resume?.revision ?? 0,
				pageVisualRevision: new Map(),
				canvasDirtyRevision: resume?.canvasDirtyRevision ?? new Map<number, number>(),
				standaloneRefs: resume?.standaloneRefs ?? new Map<string, number>(),
				indexedPages: new Set(),
				pageNotes: resume?.pageNotes ?? new Map<number, ReturnType<typeof getSessionPageNotes>>(),
				overlayPages: resume?.overlayPages ?? new Set(),
				pendingAddedRefs: resume?.pendingAddedRefs ?? new Map<string, PendingOverlayEntry>(),
				preparedSave: null,
				highlightIndex,
				sessionFingerprint: resume?.sessionFingerprint ?? baseFingerprint,
				acceptedSave: disk,
				undoStack: resume ? withExplicitSnapshotTracking(loaded.pdfDoc, null, () => ({
					result: resume.undoStack.map((entry) => ({
						...entry, patches: entry.patches.map((patch) => copyUndoPatch(patch, loaded.pdfDoc.context)),
					})),
					dirtyRefs: [],
				})) : [],
				undoCursor: resume?.undoCursor ?? 0,
				debounceTimer: null,
				maxWaitTimer: null,
				inMemoryQueue: Promise.resolve(),
				inMemoryJobs: 0,
				flushQueue: Promise.resolve(),
				isFlushing: false,
				removed: false,
				lastFlushError: null,
				lastOwnWriteCompletedAt: -Infinity,
				lastUsed: ++this.useCounter,
				disposed: false,
			};
			this.suspended.delete(key);
			this.evictCleanSessionsIfNeeded({ path: key, bytes: baseBytes.byteLength });
			this.sessions.set(key, session);
			return session;
		})();

		this.opening.set(key, loadPromise);
		try {
			return await loadPromise;
		} catch (error) {
			if (!(error instanceof PdfSessionMoved)) throw error;
			if (this.opening.get(key) === loadPromise) this.opening.delete(key);
			return this.ensureSession(file, canStart);
		} finally {
			if (this.opening.get(key) === loadPromise) this.opening.delete(key);
		}
	}

	private isCleanSessionStale(session: PdfWorkingSession<File>, file: File): boolean {
		if (session.revision > session.flushedRevision || session.isFlushing) return false;
		if (Date.now() - session.lastOwnWriteCompletedAt <= OWN_WRITE_EVENT_GRACE_MS) return false;
		this.pruneRecentOwnWriteSizes(session);
		if (file.stat.size !== savedPdfLength(session.disk) && !session.recentOwnWriteByteLengths.has(file.stat.size)) {
			return true;
		}
		// Never treat an updated mtime alone as stale after our own flush when
		// file size still matches the bytes we wrote.
		if (session.lastOwnWriteCompletedAt > -Infinity && file.stat.size === savedPdfLength(session.disk)) {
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
		if (op.kind === 'resize' || op.kind === 'recolor' || op.kind === 'remove') {
			await this.assertTargetMatchesSession(session, op.target);
			validatedTarget = op.target;
		} else if (op.kind === 'set-note') {
			validatedTarget = await this.resolveTargetForNote(session, op.target);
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
			session.contentFingerprint = await fingerprintPdfBytes(decryptedBase);
			session.basePrevStartXRef = upgraded.basePrevStartXRef;
			session.updates = noUpdates(upgraded.basePrevStartXRef);
			session.preparedSave = null;
			session.pdfDoc = upgraded.pdfDoc;
			session.baseSnapshot = upgraded.baseSnapshot;
			session.incrementalMode = upgraded.incrementalMode;
			session.highlightIndex = new Map();
			session.indexedPages.clear();
			if (mappedTargetOrder && (op.kind === 'resize' || op.kind === 'recolor' || op.kind === 'set-note' || op.kind === 'remove')) {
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

	/** A target counts when it was read from the session itself or from the file as last saved. */
	private async acceptsTarget(session: PdfWorkingSession<File>, { sourceFingerprint }: HighlightTarget): Promise<boolean> {
		return sourceFingerprint === session.sessionFingerprint ||
			session.acceptedSave !== null && sourceFingerprint === await this.fingerprintOf(session, session.acceptedSave);
	}

	private async assertTargetMatchesSession(session: PdfWorkingSession<File>, target: HighlightTarget): Promise<void> {
		if (await this.acceptsTarget(session, target)) return;
		throw new Error('Inscribe PDF: highlight target belongs to an earlier PDF state. Click the highlight again before changing it.');
	}

	private async resolveTargetForNote(session: PdfWorkingSession<File>, target: HighlightTarget): Promise<HighlightTarget> {
		if (await this.acceptsTarget(session, target)) return target;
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
			session.indexedPages.add(pageIndex);
			if (visualMode === 'memory-canvas-refresh') session.canvasDirtyRevision.set(pageIndex, nextRevision);
		}
		onUpdateOverlays(nextRevision);

		const nextFingerprint = await syntheticRevisionFingerprint(session.baseFingerprint, nextRevision);
		session.sessionFingerprint = nextFingerprint;
		session.acceptedSave = null;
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
		session.preparedSave = null;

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

	/** Prepares unsaved edits once; saving the same revision reuses the result. */
	private async prepareSave(session: PdfWorkingSession<File>): Promise<PreparedSave> {
		const { revision, baseBytes, baseSnapshot, incrementalMode, preparedSave } = session;
		// During a write, continue from what the file will hold once it is done.
		const previous = session.writing?.update?.updates ?? session.updates;
		if (preparedSave?.revision === revision && preparedSave.previous === previous) return preparedSave;
		if (incrementalMode === 'full-rewrite' || !baseSnapshot) {
			const bytes = await this.serialize(session);
			const saved = wholePdf(bytes.byteLength, await fingerprintPdfBytes(bytes));
			return session.preparedSave = { revision, previous, saved, bytes: () => bytes };
		}
		const update = await createPdfUpdate(session.pdfDoc, baseSnapshot, baseBytes.byteLength, previous, incrementalMode);
		const { tail } = update.updates;
		return session.preparedSave = {
			revision,
			previous,
			update,
			saved: { baseLength: baseBytes.byteLength, baseFingerprint: session.contentFingerprint, tail },
			bytes: () => joinBytes(baseBytes, tail),
		};
	}

	/** The fingerprint of a saved PDF as one file. Hashing needs a full copy, so only do it on request. */
	private fingerprintOf(session: PdfWorkingSession<File>, saved: SavedPdf, bytes?: Uint8Array): Promise<string> {
		if (!saved.tail.byteLength) return Promise.resolve(saved.baseFingerprint);
		let fingerprint = this.fingerprints.get(saved);
		if (!fingerprint) {
			fingerprint = fingerprintPdfBytes(bytes ?? joinBytes(session.baseBytes, saved.tail));
			this.fingerprints.set(saved, fingerprint);
		}
		return fingerprint;
	}

	private serialize(session: PdfWorkingSession<File>): Promise<Uint8Array> {
		return serializeSessionBytes(session.pdfDoc, session.baseBytes, session.baseSnapshot,
			session.incrementalMode, session.basePrevStartXRef);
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
			withExplicitSnapshotTracking(session.pdfDoc, session.baseSnapshot, () => {
				const dirtyRefs: PDFRef[] = [];
				for (const [pageIndex, refs] of excluded) {
					const page = session.pdfDoc.getPage(pageIndex);
					const original = page.node.get(annotsKey);
					const annots = page.node.lookupMaybe(annotsKey, PDFArray);
					if (!original || !annots) continue;
					const unchanged = annots.asArray();
					const filtered = unchanged.filter((ref) => !(ref instanceof PDFRef) || !refs.has(refKeyOf(ref)));
					if (unchanged.length === filtered.length) continue;
					page.node.set(annotsKey, session.pdfDoc.context.obj(filtered));
					restore.push(() => page.node.set(annotsKey, original));
					dirtyRefs.push(page.ref);
				}
				return { result: undefined, dirtyRefs };
			});
			return await this.serialize(session);
		} finally {
			withExplicitSnapshotTracking(session.pdfDoc, null, () => {
				for (const putBack of restore) putBack();
				return { result: undefined, dirtyRefs: [] };
			});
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
		if (session.conflictError) throw session.conflictError;
		if (session.disposed || session.revision <= session.flushedRevision) return;

		session.isFlushing = true;
		session.lastFlushError = null;
		let writePath = session.path;
		this.adapter.onSaveStatusChanged?.(session.file, session.path);
		try {
			if (session.writing) await this.settleAppend(session, session.writing);
			// Snapshot + serialize under the fast in-memory queue, then release it
			// before touching disk so user edits never block on slow iCloud I/O.
			const snapshot = await this.enqueueInMemory(session, async () => {
				if (session.disposed || session.revision <= session.flushedRevision) return null;
				const save = await this.prepareSave(session);
				const canvasRevisions = new Map(session.canvasDirtyRevision);
				const pagesToRefresh = [...canvasRevisions].filter(([page, revision]) =>
					(session.pageVisualRevision.get(page) ?? 0) < revision).map(([page]) => page);
				return {
					save,
					flushRevision: save.revision,
					pagesToRefresh,
					canvasRevisions,
					alreadyVisuallyRefreshed: pagesToRefresh.length === 0,
				};
			});

			if (!snapshot || session.disposed) return;

			let visualBytes: Promise<Uint8Array | undefined> | undefined;
			const getVisualBytes = () => visualBytes ??= this.enqueueInMemory(session, async () => {
				if (session.disposed || session.revision !== snapshot.flushRevision) return undefined;
				return session.pendingAddedRefs.size || session.standaloneRefs.size
					? this.serializeView(session) : save.bytes();
			});
			const { save } = snapshot;
			const size = savedPdfLength(save.saved);
			let writtenEpoch: number;
			let checkedStat: string | undefined;
			for (;;) {
				const disk = await this.verifyDiskBeforeSave(session);
				if (!disk) return;
				writePath = disk.path;
				// An update only fits behind the exact bytes it was made for.
				let block = this.adapter.appendBinary && session.disk.baseFingerprint === session.contentFingerprint &&
					session.disk.tail === save.previous.tail ? save.update?.block : undefined;
				if (block && this.adapter.statFile) {
					// Obsidian can be late to notice an outside change, above all after the app was in the background.
					const live = await this.adapter.statFile(session.file);
					const stat = live && `${live.mtime}:${live.size}`;
					if (!live) block = undefined;
					else if (stat !== checkedStat && (live.size !== disk.size || live.mtime !== disk.mtime)) {
						checkedStat = stat ?? undefined;
						session.diskCheckRequired = true;
						continue;
					}
				}
				try {
					const context: PdfSessionWriteContext = {
						saved: save.saved,
						pagesToRefresh: snapshot.pagesToRefresh,
						canvasRevisions: snapshot.canvasRevisions,
						getVisualBytes,
						flushRevision: snapshot.flushRevision,
						alreadyVisuallyRefreshed: snapshot.alreadyVisuallyRefreshed,
						isRevisionCurrent: () => !session.disposed && session.revision === snapshot.flushRevision,
						isDiskStatCurrent: () => !session.disposed && !session.removed && session.path === disk.path &&
							this.adapter.isFileCurrent(session.file, disk.path) && session.externalModifyEpoch === disk.epoch &&
							session.file.stat.mtime === disk.mtime && session.file.stat.size === disk.size,
						markOwnWriteStarted: (mtime) => { session.ownWriteStat = { mtime, size }; },
					};
					session.writing = save;
					if (block) await this.adapter.appendBinary!(session.file, block, context);
					else await this.adapter.writeBinary(session.file, save.bytes(), context);
					writtenEpoch = disk.epoch;
					break;
				} catch (error) {
					const mayHaveArrived = block && !(error instanceof PdfDiskChangedBeforeWriteError);
					if (mayHaveArrived) session.diskCheckRequired = true;
					else session.writing = null;
					if (!(error instanceof PdfDiskChangedBeforeWriteError)) throw error;
				}
			}
			if (session.disposed) return;
			let savedStat = session.ownWriteStat ?? { mtime: session.file.stat.mtime, size };
			if (session.removed || session.path !== writePath || session.externalModifyEpoch !== writtenEpoch ||
				session.file.stat.mtime !== savedStat.mtime || session.file.stat.size !== savedStat.size) {
				const checked = await this.verifyDiskBeforeSave(session, save.saved);
				if (!checked) return;
				savedStat = checked;
				writtenEpoch = checked.epoch;
			}

			const completedAt = Date.now();
			session.lastOwnWriteCompletedAt = completedAt;
			this.recordSave(session, save);
			this.pruneRecentOwnWriteSizes(session, completedAt);
			session.recentOwnWriteByteLengths.set(size, completedAt);
			session.openedStat = savedStat;
			session.diskCheckRequired = session.externalModifyEpoch !== writtenEpoch ||
				session.file.stat.mtime !== session.openedStat.mtime || session.file.stat.size !== session.openedStat.size;
			session.flushedRevision = Math.max(session.flushedRevision, snapshot.flushRevision);
			session.acceptedSave = save.saved;
			if (session.preparedSave === save) session.preparedSave = null;

			if (!session.disposed && session.revision === snapshot.flushRevision) {
				this.markPagesVisuallyRefreshed(session, snapshot.pagesToRefresh, snapshot.flushRevision);
				this.adapter.onVisualSynced?.(session.file, session.path, snapshot.flushRevision, snapshot.pagesToRefresh);
			}

			session.isFlushing = false;
			if (!session.disposed) this.adapter.onSaveStatusChanged?.(session.file, session.path);

			if (!session.disposed && session.revision > session.flushedRevision) {
				this.scheduleFlush(session);
			} else {
				this.trimCleanSessions();
			}
		} catch (error) {
			session.isFlushing = false;
			if (error instanceof PdfSaveConflictError) throw error;
			session.lastFlushError = error instanceof Error ? error.message : String(error);
			if (!session.disposed) this.adapter.onSaveStatusChanged?.(session.file, session.path);
			this.adapter.onFlushError?.(session.file, session.path, error);
			throw error;
		} finally {
			session.ownWriteStat = undefined;
			session.isFlushing = false;
		}
	}

	private recordSave(session: PdfWorkingSession<File>, save: PreparedSave): void {
		session.writing = null;
		session.disk = save.saved;
		if (save.update) session.updates = save.update.updates;
	}

	/** A failed append may still have reached the disk, in part or in full. Find out what
	 * arrived, so that the next save neither repeats it nor adds behind a broken piece. */
	private async settleAppend(session: PdfWorkingSession<File>, save: PreparedSave): Promise<void> {
		const { disk } = session;
		const block = save.update!.block;
		const bytes = await this.adapter.readBinary(session.file);
		const arrived = bytes.slice(savedPdfLength(disk));
		if (sameBytes(arrived, block)) {
			this.recordSave(session, save);
			return;
		}
		session.writing = null;
		// Behind an unfinished piece nothing can be added, so the next save writes the whole PDF.
		// Anything else on disk is not ours and is handled as an outside change.
		if (arrived.byteLength && sameBytes(arrived, block.subarray(0, arrived.byteLength))) {
			session.disk = { ...disk, tail: joinBytes(disk.tail, arrived) };
		}
	}

	/** Compare stable bytes before writing. Delayed iCloud events can change the
	 * metadata without changing the PDF, so retry an invalidated read. */
	private async verifyDiskBeforeSave(
		session: PdfWorkingSession<File>,
		written?: SavedPdf,
	): Promise<{
		path: string; epoch: number; mtime: number; size: number;
	} | null> {
		while (!session.disposed) {
			const { path, file, externalModifyEpoch: epoch } = session;
			if (session.removed || !this.adapter.isFileCurrent(file, path)) {
				await this.recoverConflict(session, `The PDF moved or was replaced ("${path}").`);
			}
			const { mtime, size } = file.stat;
			let matches = !written && !session.diskCheckRequired && Number.isFinite(mtime) &&
				mtime === session.openedStat.mtime && size === savedPdfLength(session.disk) && size === session.openedStat.size;
			if (!matches) {
				try {
					matches = await matchesSavedPdf(written ?? session.disk, await this.adapter.readBinary(file));
				} catch (error) {
					if (session.removed || session.path !== path || session.externalModifyEpoch !== epoch ||
						!this.adapter.isFileCurrent(file, path)) continue;
					throw error;
				}
			}
			if (session.disposed) return null;
			if (session.removed || session.path !== path || session.externalModifyEpoch !== epoch ||
				file.stat.mtime !== mtime || file.stat.size !== size || !this.adapter.isFileCurrent(file, path)) continue;
			if (!matches) await this.recoverConflict(session, `The PDF changed on disk ("${path}").`);
			return { path, epoch, mtime, size };
		}
		return null;
	}

	private recoverConflict(session: PdfWorkingSession<File>, reason: string): Promise<never> {
		return this.enqueueInMemory(session, async () => {
			if (!session.disposed && this.adapter.writeConflictCopy) {
				let recovery: string;
				try {
					recovery = await this.adapter.writeConflictCopy(session.file, (await this.prepareSave(session)).bytes());
				} catch (error) {
					throw new Error(`${reason} The recovery copy could not be saved. Local edits are still queued. ${String(error)}`);
				}
				const message = `${reason} Local edits were saved in "${recovery}".`;
				const conflict = new PdfSaveConflictError(message);
				session.conflictError = conflict;
				if (!session.disposed) {
					this.dropSession(session.path);
					await this.adapter.onExternalConflict(session.file, session.path, message);
				}
				throw conflict;
			}
			throw new Error(`${reason} Local edits could not be saved to the original PDF.`);
		});
	}

	private enqueueInMemory<T>(session: PdfWorkingSession<File>, task: () => Promise<T>): Promise<T> {
		session.inMemoryJobs++;
		const next = session.inMemoryQueue.then(task).finally(() => { session.inMemoryJobs--; });
		session.inMemoryQueue = next.then(() => undefined, () => undefined);
		return next;
	}

	private dropSession(path: string): void {
		const session = this.sessions.get(path);
		const state = session ?? this.suspended.get(path);
		if (!state) return;
		if (session) {
			session.disposed = true;
			this.clearSessionTimers(session);
			session.pendingAddedRefs.clear();
			session.preparedSave = null;
			this.sessions.delete(path);
		}
		this.suspended.delete(path);
		this.adapter.onHistoryChanged?.(state.file, path);
		this.adapter.onSaveStatusChanged?.(state.file, path);
		this.adapter.onSessionDropped?.(state.file, path);
	}

	private suspendSession(session: PdfWorkingSession<File>): void {
		const context = PDFContext.create();
		this.suspended.set(session.path, {
			file: session.file, path: session.path, disk: session.disk,
			openedStat: session.openedStat, revision: session.revision, sessionFingerprint: session.sessionFingerprint,
			externalModifyEpoch: session.externalModifyEpoch, externalVerifyInFlight: false,
			pendingAddedRefs: session.pendingAddedRefs, overlayPages: session.overlayPages, standaloneRefs: session.standaloneRefs,
			canvasDirtyRevision: session.canvasDirtyRevision,
			pageNotes: session.pageNotes, undoCursor: session.undoCursor,
			undoStack: session.undoStack.map((entry) => ({
				...entry, patches: entry.patches.map((patch) => copyUndoPatch(patch, context)),
			})),
		});
		session.disposed = true;
		this.clearSessionTimers(session);
		this.sessions.delete(session.path);
	}

	private evictCleanSessionsIfNeeded(incoming?: { path: string; bytes: number }): void {
		try {
			for (const [path, session] of this.suspended) {
				if (path !== incoming?.path && !this.adapter.isOpen?.(session.file)) this.dropSession(path);
			}
			let cleanBytes = incoming?.bytes ?? 0;
			const candidates: { session: PdfWorkingSession<File>; open: boolean }[] = [];
			for (const session of this.sessions.values()) {
				if (session.path === incoming?.path || session.revision > session.flushedRevision || session.isFlushing) continue;
				cleanBytes += session.baseBytes.byteLength;
				if (session.inMemoryJobs) continue;
				const open = this.adapter.isOpen?.(session.file) ?? false;
				if (open && (this.adapter.isActive?.(session.file) ??
					Boolean(session.overlayPages.size || session.standaloneRefs.size))) continue;
				candidates.push({ session, open });
			}
			candidates.sort((a, b) => Number(a.open) - Number(b.open) || a.session.lastUsed - b.session.lastUsed);
			for (const { session, open } of candidates) {
				if (this.sessions.size + (incoming ? 1 : 0) <= this.maxOpenSessions && cleanBytes <= this.maxCleanBaseBytes) break;
				if (open && this.adapter.isActive && session.revision) this.suspendSession(session);
				else this.dropSession(session.path);
				cleanBytes -= session.baseBytes.byteLength;
			}
		} catch {
			// Layout queries can fail during a workspace transition. Retain the
			// sessions until the next trim instead of interrupting a save.
		}
	}
}

import {
	caretPointInTextLayer,
	firstPencilTextContact,
	findRenderedTextLayer,
	pencilContactInTextLayer,
	pencilFocusPointInTextLayer,
	pencilGlyphPointInTextLayer,
} from './pencil-caret';
import type { PencilCaretPoint, PencilContact } from './pencil-caret';
export { caretPointInTextLayer, findRenderedTextLayer };
export type { PencilCaretPoint };

/** State for one Pencil drag. DOM selection is only changed after the drag
 * crosses the movement threshold, so a tap remains an annotation tap. */
export interface PencilTextSelection {
	textLayer: HTMLElement;
	pageIndex: number;
	startX: number;
	startY: number;
	anchor: PencilCaretPoint | null;
	/** Most recent blank contact until the anchor is found, then its position. */
	anchorContact: PencilContact;
	appliedAnchor: PencilCaretPoint | null;
	appliedFocus?: PencilCaretPoint;
	moved: boolean;
	hasRange: boolean;
}

interface WordBoundary {
	start: number;
	end: number;
}

interface WordSegment {
	segment: string;
	index: number;
	isWordLike?: boolean;
}

interface WordSegmenter {
	segment(input: string): Iterable<WordSegment>;
}

const UNICODE_WORD_CHARACTER = /[\p{L}\p{M}\p{N}\p{Pc}]/u;
let sharedWordSegmenter: WordSegmenter | null | undefined;

export const PENCIL_DRAG_THRESHOLD_PX = 4;

/** Select the word hit by a context click, using the same word boundaries as Pencil. */
export function selectPdfWordAtPoint(textLayer: HTMLElement, clientX: number, clientY: number): string {
	const doc = textLayer.ownerDocument;
	const selection = doc.defaultView?.getSelection();
	if (!selection) return '';
	const point = pencilGlyphPointInTextLayer(doc, textLayer, { x: clientX, y: clientY });
	if (!point || point.node.nodeType !== 3) return '';
	const node = point.node as Text;
	const word = findWordRanges(node.data, getWordSegmenter()).find(({ start, end }) =>
		start <= point.offset && point.offset <= end && contactInsideWord(node, { start, end }, clientX, clientY),
	);
	if (!word) return '';
	selection.setBaseAndExtent(node, word.start, node, word.end);
	return node.data.slice(word.start, word.end);
}

export function beginPencilTextSelection(
	document: Document,
	textLayer: HTMLElement,
	pageIndex: number,
	clientX: number,
	clientY: number,
): PencilTextSelection | null {
	const contact = { x: clientX, y: clientY };
	if (!pencilContactInTextLayer(textLayer, contact)) return null;
	const selectionState: PencilTextSelection = {
		textLayer,
		pageIndex,
		startX: clientX,
		startY: clientY,
		anchor: null,
		anchorContact: contact,
		appliedAnchor: null,
		moved: false,
		hasRange: false,
	};
	selectionState.anchor = pencilGlyphPointInTextLayer(document, textLayer, contact, true, 7);
	return selectionState;
}

export function hasPencilDragDistance(state: PencilTextSelection, clientX: number, clientY: number): boolean {
	return Math.hypot(clientX - state.startX, clientY - state.startY) >= PENCIL_DRAG_THRESHOLD_PX;
}

/** Extends to the exact character on a rendered text layer in the same PDF. */
export function extendPencilTextSelection(
	state: PencilTextSelection,
	clientX: number,
	clientY: number,
	focusLayer: HTMLElement | null = state.textLayer,
): boolean {
	const hadRange = state.hasRange;
	if (!state.textLayer.isConnected || !hasPencilDragDistance(state, clientX, clientY)) {
		clearPencilTextSelection(state);
		state.hasRange = false;
		return hadRange;
	}
	state.moved = true;
	const doc = state.textLayer.ownerDocument;
	const selection = doc.defaultView?.getSelection();
	if (!selection) {
		state.hasRange = false;
		return hadRange;
	}
	// While crossing an inter-page gap, keep the last confirmed range.
	if (!focusLayer) return false;
	if (focusLayer.ownerDocument !== doc || !focusLayer.isConnected) return false;
	let anchor = state.anchor;
	const contact = { x: clientX, y: clientY };
	let focus: PencilCaretPoint | null;
	if (anchor) {
		focus = pencilFocusPointInTextLayer(doc, focusLayer, clientX, clientY, state.anchorContact.y);
	} else if (focusLayer === state.textLayer) {
		focus = pencilGlyphPointInTextLayer(doc, focusLayer, contact);
		if (focus) {
			const entry = firstPencilTextContact(doc, focusLayer, state.anchorContact, contact, focus);
			anchor = state.anchor = entry.point;
			state.anchorContact = entry.contact;
		} else {
			state.anchorContact = contact;
		}
	} else {
		return false;
	}
	if (!anchor?.node.isConnected || !focus?.node.isConnected) {
		clearPencilTextSelection(state);
		state.hasRange = false;
		return hadRange;
	}
	const unchanged = selection.anchorNode === anchor.node && selection.anchorOffset === anchor.offset &&
		selection.focusNode === focus.node && selection.focusOffset === focus.offset;
	try {
		if (!unchanged) {
			if (selection.anchorNode === anchor.node && selection.anchorOffset === anchor.offset) selection.extend(focus.node, focus.offset);
			else if (typeof selection.setBaseAndExtent === 'function') selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
			else {
				selection.removeAllRanges();
				selection.collapse(anchor.node, anchor.offset);
				selection.extend(focus.node, focus.offset);
			}
		}
		const ownsRange = selection.anchorNode === anchor.node && selection.anchorOffset === anchor.offset &&
			selection.focusNode === focus.node && selection.focusOffset === focus.offset;
		state.hasRange = ownsRange && !selection.isCollapsed && selection.rangeCount > 0;
		if (!ownsRange) return hadRange;
		state.appliedAnchor = anchor;
		state.appliedFocus = focus;
		return !unchanged || state.hasRange !== hadRange;
	} catch {
		state.hasRange = false;
		return hadRange;
	}
}

export function clearPencilTextSelection(state: PencilTextSelection): void {
	const selection = state.textLayer.ownerDocument.defaultView?.getSelection();
	const { appliedAnchor, appliedFocus } = state;
	if (appliedAnchor && appliedFocus && selection && !selection.isCollapsed &&
		selection.anchorNode === appliedAnchor.node && selection.anchorOffset === appliedAnchor.offset &&
		selection.focusNode === appliedFocus.node && selection.focusOffset === appliedFocus.offset) selection.removeAllRanges();
}

/** A caret at a word's end is ambiguous. Snap it only when the stylus contact
 * still lies over that word's glyphs, rather than over following whitespace. */
function contactInsideWord(textNode: Text, word: WordBoundary, clientX: number, clientY: number): boolean {
	try {
		const range = textNode.ownerDocument.createRange();
		range.setStart(textNode, word.start);
		range.setEnd(textNode, word.end);
		return Array.from(range.getClientRects()).some((rect) =>
			clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom,
		);
	} catch {
		return false;
	}
}

function findWordRanges(text: string, segmenter: WordSegmenter | null): WordBoundary[] {
	if (segmenter) {
		try {
			return Array.from(segmenter.segment(text))
				.filter((segment) => segment.isWordLike === true)
				.map((segment) => ({ start: segment.index, end: segment.index + segment.segment.length }));
		} catch {
			// Some WebViews expose Intl.Segmenter but do not implement word granularity.
		}
	}
	return findUnicodeWordRanges(text);
}

function getWordSegmenter(): WordSegmenter | null {
	if (sharedWordSegmenter === undefined) {
		sharedWordSegmenter = createWordSegmenter();
	}
	return sharedWordSegmenter;
}

function createWordSegmenter(): WordSegmenter | null {
	const Segmenter = (Intl as typeof Intl & {
		Segmenter?: new (locales?: string | string[], options?: { granularity: 'word' }) => WordSegmenter;
	}).Segmenter;
	if (!Segmenter) return null;
	try {
		return new Segmenter(undefined, { granularity: 'word' });
	} catch {
		return null;
	}
}

/** Fallback for WebViews without word segmentation. Iterating code points keeps
 * supplementary characters and combining marks intact while returning UTF-16
 * offsets for the DOM APIs. */
function findUnicodeWordRanges(text: string): WordBoundary[] {
	const ranges: WordBoundary[] = [];
	let offset = 0;
	let start: number | null = null;
	for (const character of text) {
		const nextOffset = offset + character.length;
		if (UNICODE_WORD_CHARACTER.test(character)) {
			start ??= offset;
		} else if (start !== null) {
			ranges.push({ start, end: offset });
			start = null;
		}
		offset = nextOffset;
	}
	if (start !== null) ranges.push({ start, end: offset });
	return ranges;
}


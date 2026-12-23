import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => {
	class Base {}
	return {
		Plugin: Base, Component: Base, Modal: Base, FileView: Base, PluginSettingTab: Base, Setting: Base,
		Scope: Base, TFile: Base, Notice: vi.fn(), Platform: { isIosApp: true }, setIcon: vi.fn(), setTooltip: vi.fn(),
	};
});
vi.mock('../src/obsidian-pdf-internals', async (importOriginal) => ({
	...await importOriginal<typeof import('../src/obsidian-pdf-internals')>(), getAllPdfViews: vi.fn(),
}));

import { getAllPdfViews } from '../src/obsidian-pdf-internals';
import StudyPdf from '../src/main';
import { beginPencilTextSelection, clearPencilTextSelection, extendPencilTextSelection, finishPencilTextSelection, selectPdfWordAtPoint } from '../src/pencil-gesture';

afterEach(() => vi.restoreAllMocks());

function fixture(initialX = 1, initialOffset = 1, initialY = 0, detachedPreview = false) {
	const containedNodes = new Set<unknown>();
	type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number };
	const textRects = new Map<Node, Rect[]>();
	const rangeRectReads = new Map<Node, number>();
	const wordRectReads = new Map<Node, number>();
	const textLayer = {
		nodeType: 1,
		childNodes: [],
		className: 'textLayer',
		isConnected: true,
		ownerDocument: null as unknown as Document,
		contains: (node: unknown) => node === textLayer || containedNodes.has(node),
		closest: (selector: string) => selector === '.textLayer' ? textLayer : null,
		getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }),
	};
	const rectForText = { left: 0, right: 16, top: 0, bottom: 10, width: 16, height: 10 };
	let text: Text;
	const caretPoints = new Map<string, { node: Node; offset: number }>();
	let selection: any;
	let customCaret: ((x: number, y: number) => { node: Node; offset: number }) | null = null;
	let contactInsideWord = true;
	let caretReads = 0;
	const caretOffsets = new Map<number, number>([[1, 1], [5, 2], [6, 3], [10, 7], [11, 6], [initialX, initialOffset]]);
	const view = { innerWidth: 100, innerHeight: 100, getSelection: () => selection, getComputedStyle: () => ({ transform: 'none' }) };
	const document = {
		defaultView: view,
		caretPositionFromPoint: (x: number, y: number) => {
			caretReads++;
			const point = customCaret?.(x, y) ?? caretPoints.get(`${x},${y}`) ?? caretPoints.get(`${x},*`);
			return point ? { offsetNode: point.node, offset: point.offset } : { offsetNode: text, offset: caretOffsets.get(x) ?? Math.floor(x) };
		},
		createRange: () => {
			let startContainer: Node | null = null;
			let endContainer: Node | null = null;
			let startOffset = 0;
			let endOffset = 0;
			return {
				get startContainer() { return startContainer; },
				get endContainer() { return endContainer; },
				get startOffset() { return startOffset; },
				get endOffset() { return endOffset; },
				get collapsed() { return startContainer === endContainer && startOffset === endOffset; },
				toString: () => startContainer === endContainer ? (startContainer?.textContent ?? '').slice(startOffset, endOffset) : '',
				setStart: vi.fn((node: Node, offset: number) => { startContainer = node; endContainer ??= node; startOffset = offset; endOffset = offset; }),
				setEnd: vi.fn((node: Node, offset: number) => { endContainer = node; endOffset = offset; }),
				collapse: vi.fn((toStart: boolean) => {
					if (toStart) { endContainer = startContainer; endOffset = startOffset; }
					else { startContainer = endContainer; startOffset = endOffset; }
				}),
				compareBoundaryPoints: vi.fn(() => 0),
				getClientRects: vi.fn(() => {
					if (!startContainer || startContainer !== endContainer) return [];
					const node = startContainer as Text;
					const nodeRects = textRects.get(node) ?? [];
					const selectedText = (node.data ?? '').slice(startOffset, endOffset);
					if (!selectedText.trim()) return [];
					rangeRectReads.set(node, (rangeRectReads.get(node) ?? 0) + 1);
					const isWordRange = selectedText.trim() === selectedText && !/\s/.test(selectedText);
					if (isWordRange) {
						if (selectedText.length > 2) wordRectReads.set(node, (wordRectReads.get(node) ?? 0) + 1);
						if (node === text && startOffset === 0 && endOffset === 4 && !contactInsideWord) return [];
						const whole = nodeRects[0];
						if (!whole || node.data.length === 0) return [];
						const unit = whole.width / node.data.length;
						return [{
							left: whole.left + startOffset * unit,
							right: whole.left + endOffset * unit,
							top: whole.top,
							bottom: whole.bottom,
							width: (endOffset - startOffset) * unit,
							height: whole.height,
						}];
					}
					return nodeRects;
				}),
			};
		},
	} as unknown as Document;
	text = makeTextNode('word next', rectForText);
	function makeParent(className = '', role = '') {
		const parent = {
			nodeType: 1,
			childNodes: [],
			className,
			role,
			isConnected: true,
			parentElement: textLayer as unknown as Element,
			closest: (selector: string) => {
				if (selector === '.endOfContent' && className.split(/\s+/).includes('endOfContent')) return parent;
				if (selector === '[role="img"]' && role === 'img') return parent;
				return selector === '.textLayer' ? textLayer : null;
			},
		};
		containedNodes.add(parent);
		return parent;
	}
	function makeTextNode(data: string, rects: { left: number; right: number; top: number; bottom: number; width: number; height: number }, className = '', role = '', nested = false) {
		const parent = makeParent(className, role);
		if (nested) parent.parentElement = makeParent() as unknown as Element;
		const node = {
			nodeType: 3,
			DOCUMENT_POSITION_PRECEDING: 2,
			compareDocumentPosition(other: Node) {
				const nodes = [...textRects.keys()];
				return nodes.indexOf(other) < nodes.indexOf(this as unknown as Node) ? 2 : 4;
			},
			data,
			textContent: data,
			parentElement: parent as unknown as Element,
			ownerDocument: document as Document,
			isConnected: true,
		};
		containedNodes.add(node);
		textRects.set(node as unknown as Node, [rects]);
		return node as unknown as Text;
	}
	text.ownerDocument = document;
	textLayer.ownerDocument = document;
	containedNodes.add(text);
	containedNodes.add(text.parentElement);
	selection = {
		anchorNode: null as Node | null,
		anchorOffset: 0,
		focusNode: null as Node | null,
		focusOffset: 0,
		isCollapsed: true,
		rangeCount: 0,
		removeAllRanges: vi.fn(function (this: any) {
			this.anchorNode = null;
			this.focusNode = null;
			this.anchorOffset = 0;
			this.focusOffset = 0;
			this.isCollapsed = true;
			this.rangeCount = 0;
		}),
		setBaseAndExtent: vi.fn(function (this: any, anchorNode: Node, anchorOffset: number, focusNode: Node, focusOffset: number) {
			this.anchorNode = anchorNode;
			this.anchorOffset = anchorOffset;
			this.focusNode = focusNode;
			this.focusOffset = focusOffset;
			this.isCollapsed = anchorNode === focusNode && anchorOffset === focusOffset;
			this.rangeCount = 1;
		}),
		collapse: vi.fn(function (this: any, node: Node, offset: number) {
			this.anchorNode = node;
			this.focusNode = node;
			this.anchorOffset = offset;
			this.focusOffset = offset;
			this.isCollapsed = true;
			this.rangeCount = 1;
		}),
		extend: vi.fn(function (this: any, node: Node, offset: number) {
			this.focusNode = node;
			this.focusOffset = offset;
			this.isCollapsed = this.anchorNode === node && this.anchorOffset === offset;
			this.rangeCount = 1;
		}),
	};
	const state = beginPencilTextSelection(document, textLayer as unknown as HTMLElement, 0, initialX, initialY, detachedPreview)!;
	const plugin = new StudyPdf() as any;
	plugin.applyPencilSelectionColor = vi.fn();
	plugin.refreshSelectionOverlay = vi.fn();
	const gesture = { selection: state, textLayer, pdfView: { getPageIndexAtPoint: () => null } };
	return {
		text, textLayer, document, selection, state, plugin, gesture,
		setContactInsideWord: (value: boolean) => { contactInsideWord = value; },
		setCaretResolver: (resolve: typeof customCaret) => { customCaret = resolve; },
		setCaretOffset: (x: number, offset: number) => caretOffsets.set(x, offset),
		setCaretPoint: (x: number, node: Node, offset: number, y?: number) => caretPoints.set(y === undefined ? `${x},*` : `${x},${y}`, { node, offset }),
		addTextNode: makeTextNode,
		createBoundaryElement: makeParent,
		getRangeRectReads: (node: Node) => rangeRectReads.get(node) ?? 0,
		getWordRectReads: (node: Node) => wordRectReads.get(node) ?? 0,
		getCaretReads: () => caretReads,
	};
}

describe('PDF word selection on right-click', () => {
	it('selects the whole word when the browser caret lands at its trailing edge', () => {
		const { text, textLayer, selection } = fixture(7, 4, 4);
		expect(selectPdfWordAtPoint(textLayer as unknown as HTMLElement, 7, 4)).toBe('word');
		expect(selection.setBaseAndExtent).toHaveBeenCalledExactlyOnceWith(text, 0, text, 4);
	});

	it('does not select a nearby word when right-clicking the space between words', () => {
		const { textLayer, selection } = fixture(8, 4, 4);
		expect(selectPdfWordAtPoint(textLayer as unknown as HTMLElement, 8, 4)).toBe('');
		expect(selection.setBaseAndExtent).not.toHaveBeenCalled();
	});
});

describe('Pencil text-selection updates', () => {
	it.each([['Select', false], ['Highlight', true]])('previews an iPad %s drag without writing the native selection until lift', (_mode, highlighting) => {
		const f = fixture(1, 1, 5);
		const page = {};
		Object.assign(f.textLayer, {
			matches: () => true,
			closest: (selector: string) => selector === '.textLayer' ? f.textLayer : selector.startsWith('div.page') ? page : null,
			classList: { contains: () => false },
			style: { getPropertyValue: () => '', getPropertyPriority: () => '' },
		});
		const right = {};
		vi.mocked(getAllPdfViews).mockReturnValue([{
			file: { path: 'paper.pdf' }, containerEl: { ownerDocument: f.document, contains: () => true },
			getToolbarRightElement: () => right, getPageElement: () => f.textLayer, findPageIndexForNode: () => 0, getPageIndexAtPoint: () => null,
		} as never]);
		f.plugin.annotationToolbars.set(right, { highlighting, colorId: f.plugin.settings.colors[0].id });
		Object.assign(f.plugin, { selectionOverlay: {}, selectionOverlayDocument: f.document, isInsideActivePopup: () => false, cancelPendingSelectionUpdate: vi.fn() });
		// Left over from an earlier drag.
		Object.assign(f.selection, { anchorNode: f.text, anchorOffset: 6, focusNode: f.text, focusOffset: 8, isCollapsed: false, rangeCount: 1 });

		expect(f.plugin.startPencilGesture(f.textLayer, 1, 5, { kind: 'touch', id: 7 })).toBe(true);
		const { selection } = f.plugin.pencilGesture;
		expect(f.selection.removeAllRanges).not.toHaveBeenCalled();
		for (const x of [11, 10, 11]) f.plugin.applyPencilGesturePoint(f.plugin.pencilGesture, x, 5);

		expect(selection.previewRange?.toString()).toBe('ord n');
		expect(f.selection.setBaseAndExtent).not.toHaveBeenCalled();
		expect(f.selection.extend).not.toHaveBeenCalled();
		// In Select mode the new selection replaces the old one, whose handles must not linger.
		expect(f.selection.removeAllRanges).toHaveBeenCalledTimes(highlighting ? 0 : 1);
		expect(finishPencilTextSelection(selection)).toBe(f.selection);
		expect(f.selection.setBaseAndExtent).toHaveBeenCalledExactlyOnceWith(f.text, 1, f.text, 6);
	});

	it('tracks a highlight across the anchor in either direction without reading or changing the native selection', () => {
		const f = fixture(7, 4, 5, true);
		const selectionRead = vi.spyOn(f.document.defaultView!, 'getSelection');
		const range = f.state.previewRange;
		expect(range?.collapsed).toBe(true);
		expect(extendPencilTextSelection(f.state, 11, 5)).toBe(true);
		expect(range?.toString()).toBe(' n');
		expect(extendPencilTextSelection(f.state, 11, 5)).toBe(false);
		expect(extendPencilTextSelection(f.state, 1, 5)).toBe(true);
		expect(range?.toString()).toBe('ord');
		f.setCaretOffset(2, 4);
		expect(extendPencilTextSelection(f.state, 2, 5)).toBe(true);
		expect(range?.collapsed).toBe(true);
		expect(f.state.hasRange).toBe(false);
		expect(selectionRead).not.toHaveBeenCalled();
		expect(f.selection.rangeCount).toBe(0);
	});

	it('orders a backward cross-node highlight, keeps it across a page gap, and clears it if its endpoint disappears', () => {
		const f = fixture();
		const second = f.addTextNode('later text', { left: 22, right: 42, top: 0, bottom: 10, width: 20, height: 10 });
		f.setCaretPoint(25, second, 2);
		const state = beginPencilTextSelection(f.document, f.textLayer as unknown as HTMLElement, 0, 25, 5, true)!;
		expect(extendPencilTextSelection(state, 5, 5)).toBe(true);
		const range = state.previewRange;
		expect(range?.startContainer).toBe(f.text);
		expect(range?.startOffset).toBe(2);
		expect(range?.endContainer).toBe(second);
		expect(range?.endOffset).toBe(2);
		expect(extendPencilTextSelection(state, 105, 5, null)).toBe(false);
		expect(state.hasRange).toBe(true);
		Object.assign(f.text, { isConnected: false });
		expect(extendPencilTextSelection(state, 105, 5, null)).toBe(true);
		expect(state.hasRange).toBe(false);
		expect(range?.collapsed).toBe(true);
	});

	it('keeps a detached preview in blank space and clears it on cancellation while preserving a native selection', () => {
		const f = fixture(1, 1, 5, true);
		Object.assign(f.selection, { anchorNode: f.text, anchorOffset: 1, focusNode: f.text, focusOffset: 6, isCollapsed: false, rangeCount: 1 });
		expect(extendPencilTextSelection(f.state, 11, 5)).toBe(true);
		expect(extendPencilTextSelection(f.state, 98, 5)).toBe(false);
		expect(f.state.previewRange?.toString()).toBe('ord n');
		clearPencilTextSelection(f.state);
		expect(f.state.hasRange).toBe(false);
		expect(f.state.previewRange?.collapsed).toBe(true);
		expect(f.selection.removeAllRanges).not.toHaveBeenCalled();
		expect(f.selection.rangeCount).toBe(1);
	});

	// Safari reports the text layer itself, not the line, one pixel past the last letter.
	it.each([['an iPad preview', true], ['a native selection', false]])('ends %s at the last letter crossed when the Pencil lifts past the line', (_kind, detached) => {
		const f = fixture(1, 1, 5, detached);
		const layer = f.textLayer as unknown as Node;
		f.setCaretResolver((x) => x <= 16 ? { node: f.text, offset: Math.round(x * 9 / 16) } : { node: layer, offset: 0 });
		extendPencilTextSelection(f.state, 9, 5);
		expect(f.state.appliedFocus?.offset).toBe(5);

		expect(extendPencilTextSelection(f.state, 24, 5)).toBe(true);
		expect(extendPencilTextSelection(f.state, 60, 5)).toBe(false);

		expect(finishPencilTextSelection(f.state)).toBe(f.selection);
		expect(f.selection.anchorOffset).toBe(1);
		expect(f.selection.focusNode).toBe(f.text);
		expect(f.selection.focusOffset).toBe(9);
	});

	it('keeps the words crossed so far while the Pencil is between two words', () => {
		const f = fixture(1, 1, 5, true);
		const layer = f.textLayer as unknown as Node;
		const next = f.addTextNode('again', { left: 22, right: 32, top: 0, bottom: 10, width: 10, height: 10 });
		f.setCaretResolver((x) => x <= 16 ? { node: f.text, offset: Math.round(x * 9 / 16) }
			: x >= 22 && x <= 32 ? { node: next, offset: Math.round((x - 22) / 2) } : { node: layer, offset: 0 });
		extendPencilTextSelection(f.state, 12, 5);
		extendPencilTextSelection(f.state, 19, 5);
		expect(f.state.hasRange).toBe(true);
		expect(f.state.appliedFocus).toEqual({ node: f.text, offset: 9 });

		extendPencilTextSelection(f.state, 30, 5);
		expect(f.state.appliedFocus).toEqual({ node: next, offset: 4 });
		// Going back, the word it just left is no longer part of it.
		extendPencilTextSelection(f.state, 19, 5);
		expect(f.state.appliedFocus).toEqual({ node: next, offset: 0 });
	});

	it.each([[5, 32, 0, 6], [40, 21, 9, 1]])('starts at the first word crossed from margin x=%i and stops at the lifted character', (startX, endX, anchorOffset, focusOffset) => {
		const f = fixture();
		const layer = f.textLayer as unknown as HTMLElement;
		const body = f.addTextNode('word next', { left: 20, right: 38, top: 0, bottom: 10, width: 18, height: 10 });
		f.setCaretResolver((x) => x < 20 || x > 38
			? { node: layer, offset: 0 }
			: { node: body, offset: Math.round((x - 20) / 2) });
		const state = beginPencilTextSelection(f.document, layer, 0, startX, 5);
		expect(state).not.toBeNull();
		expect(f.selection.rangeCount).toBe(0);

		extendPencilTextSelection(state!, endX, 5);

		expect(state?.hasRange).toBe(true);
		expect(f.selection.anchorNode).toBe(body);
		expect(f.selection.anchorOffset).toBe(anchorOffset);
		expect(f.selection.focusOffset).toBe(focusOffset);
	});

	it('keeps a margin tap and a drag that stays blank from creating a selection', () => {
		const f = fixture();
		const layer = f.textLayer as unknown as HTMLElement;
		const remote = f.addTextNode('running header', { left: 0, right: 35, top: 0, bottom: 10, width: 35, height: 10 });
		f.setCaretResolver(() => ({ node: remote, offset: 0 }));
		const state = beginPencilTextSelection(f.document, layer, 0, 85, 5);
		expect(state).not.toBeNull();
		extendPencilTextSelection(state!, 87, 5);
		expect(state?.moved).toBe(false);

		extendPencilTextSelection(state!, 96, 5);
		expect(state?.moved).toBe(true);
		expect(state?.hasRange).toBe(false);
		expect(f.selection.rangeCount).toBe(0);
	});

	it.each(['drag', 'cancel', 'select', 'tap', 'hold', 'native-hold', 'link', 'finger'] as const)('routes a page-background Pencil %s through the touch handlers', async (mode) => {
		const f = fixture();
		const requestFrame = vi.fn((_callback: FrameRequestCallback) => 1);
		Object.assign(f.document.defaultView!, { requestAnimationFrame: requestFrame, cancelAnimationFrame: vi.fn() });
		f.plugin.selectionOverlay = { update: vi.fn() };
		f.plugin.selectionOverlayDocument = f.document;
		const pageSelector = 'div.page[data-page-number]';
		const holding = mode === 'hold' || mode === 'native-hold';
		const page = { nodeType: 1, getAttribute: () => '1R', closest: (selector: string) => selector === pageSelector ? page : null };
		const target = { nodeType: 1, closest: (selector: string) => selector === pageSelector || ((mode === 'link' || mode === 'native-hold') && selector.startsWith('a, button')) || (mode === 'native-hold' && selector.startsWith('.highlightAnnotation')) ? page : null };
		const layer = Object.assign(f.textLayer, {
			matches: (selector: string) => selector === '.textLayer',
			closest: (selector: string) => selector === pageSelector ? page : selector === '.textLayer' ? f.textLayer : null,
			classList: { contains: () => false },
			style: { getPropertyValue: () => '', getPropertyPriority: () => '' },
		});
		const right = {};
		const pdfView = {
			file: { path: 'example.pdf' },
			containerEl: { ownerDocument: f.document, contains: (node: unknown) => node === target || node === layer || layer.contains(node) },
			getToolbarRightElement: () => right,
			getPageElement: () => layer,
			getPageViewport: () => ({ convertToPdfPoint: (x: number, y: number) => [x, y] }),
			findPageIndexForNode: () => 0,
		};
		vi.mocked(getAllPdfViews).mockReturnValue([pdfView as never]);
		f.plugin.annotationToolbars.set(right, { highlighting: mode !== 'select', colorId: f.plugin.settings.colors[0].id, toolbar: { el: { contains: () => false } } });
		f.plugin.cancelPendingSelectionUpdate = vi.fn();
		f.plugin.scheduleSelectionUpdate = vi.fn();
		f.plugin.isCapturedPdfCurrent = () => true;
		f.plugin.performHighlight = vi.fn();
		f.plugin.showSelectionActions = vi.fn();
		const context = { capture: { file: pdfView.file }, pdfView, segments: [{ pageIndex: 0 }] };
		f.plugin.trySelectionContext = vi.fn(() => context);
		f.selection.toString = () => 'word next';
		const body = f.addTextNode('word next', { left: 20, right: 38, top: 0, bottom: 10, width: 18, height: 10 });
		f.setCaretResolver((x) => x < 20 || x > 38
			? { node: layer as unknown as Node, offset: 0 }
			: { node: body, offset: Math.round((x - 20) / 2) });
		const touch = { target, identifier: 1, touchType: mode === 'finger' ? 'direct' : 'stylus', clientX: 5, clientY: 5 };
		const start = { touches: [touch], changedTouches: [touch], cancelable: true, preventDefault: vi.fn() };

		const ring = { remove: vi.fn(), setAttribute: vi.fn(), classList: { add: vi.fn() }, style: {}, append: vi.fn() };
		if (holding) {
			f.plugin.settings.pencilHoldUndo = true;
			f.plugin.latestPencilHighlights.set(pdfView.file, {
				fingerprint: 'current', pages: new Map([[0, [{ left: -100, right: 100, bottom: -100, top: 100 }]]]),
			});
			f.plugin.pdfSessions = { matchesHistoryFingerprint: () => true };
			f.plugin.applyPdfHistory = vi.fn();
			Object.assign(f.document, { createElementNS: () => ring, body: { append: vi.fn() } });
		}
		f.plugin.handleStylusTouchStart(f.document, start);
		if (holding) {
			expect(f.plugin.pencilHold).toBeTruthy();
			f.plugin.pencilHold.started -= 751;
			expect(f.plugin.applyPdfHistory).not.toHaveBeenCalled();
		}
		expect(start.preventDefault).toHaveBeenCalledTimes(holding ? 1 : 0);
		const dragging = mode === 'drag' || mode === 'cancel' || mode === 'select';
		expect(Boolean(f.plugin.pencilGesture)).toBe(dragging || mode === 'tap' || mode === 'hold');
		const preview: Range | undefined = f.plugin.pencilGesture?.selection.previewRange;
		if (dragging) {
			const move = { ...touch, clientX: 28 };
			f.plugin.handleStylusTouchMove(f.document, { touches: [move], changedTouches: [move], cancelable: true, preventDefault: vi.fn() });
			expect(requestFrame).toHaveBeenCalledOnce();
			requestFrame.mock.calls[0]![0](0);

			expect(f.plugin.refreshSelectionOverlay).toHaveBeenCalledOnce();
			expect(f.plugin.trySelectionContext).not.toHaveBeenCalled();
			expect(f.plugin.performHighlight).not.toHaveBeenCalled();
			expect(preview?.toString()).toBe('word');
			expect(f.selection.rangeCount).toBe(0);
			expect(f.selection.setBaseAndExtent).not.toHaveBeenCalled();
			expect(f.selection.extend).not.toHaveBeenCalled();
		}
		const lift = { ...touch, clientX: dragging ? 32 : 5 };
		if (mode === 'cancel') {
			f.plugin.handleStylusTouchCancel(f.document, { touches: [], changedTouches: [lift] });
			expect(preview?.collapsed).toBe(true);
		}
		await f.plugin.handleStylusTouchEnd(f.document, { touches: [], changedTouches: [lift] });

		expect(f.plugin.performHighlight).toHaveBeenCalledTimes(mode === 'drag' ? 1 : 0);
		if (holding) {
			expect(ring.remove).toHaveBeenCalledOnce();
			expect(f.plugin.applyPdfHistory).toHaveBeenCalledExactlyOnceWith(pdfView, 'undo', 'current');
		}
		if (mode === 'tap') {
			expect(f.plugin.scheduleSelectionUpdate).toHaveBeenCalledWith(0);
			f.plugin.showCandidatesForClick = vi.fn();
			f.plugin.handleStylusTouchStart(f.document, start);
			await f.plugin.handleStylusTouchEnd(f.document, { touches: [], changedTouches: [lift] });
			expect(f.plugin.showCandidatesForClick).toHaveBeenCalledExactlyOnceWith(f.plugin.lastPdfClick, false, undefined, true);
		}
		if (mode === 'drag') {
			expect(f.plugin.trySelectionContext).toHaveBeenCalledExactlyOnceWith(pdfView);
			expect(preview?.toString()).toBe('word n');
			expect(f.selection.setBaseAndExtent).toHaveBeenCalledExactlyOnceWith(body, 0, body, 6);
			expect(f.plugin.performHighlight).toHaveBeenCalledWith(context, expect.anything(), true);
		}
		if (mode === 'cancel') expect(f.selection.setBaseAndExtent).not.toHaveBeenCalled();
		if (mode === 'select') {
			// The text stays selected after lift, for copying and choosing a color.
			expect(f.selection.setBaseAndExtent).toHaveBeenCalledExactlyOnceWith(body, 0, body, 6);
			expect(f.selection.isCollapsed).toBe(false);
			expect(f.plugin.showSelectionActions).toHaveBeenCalledWith(context, expect.anything());
		}
	});

	it('writes the selection once per changed character rather than once per move event', () => {
		const f = fixture();
		f.setCaretOffset(12, 6);
		f.plugin.applyPencilGesturePoint(f.gesture, 11, 5);
		for (let index = 0; index < 100; index++) {
			f.plugin.applyPencilGesturePoint(f.gesture, index % 2 === 0 ? 11 : 12, 5);
		}
		expect(f.selection.focusOffset).toBe(6);
		expect(f.selection.setBaseAndExtent).toHaveBeenCalledOnce();
		expect(f.selection.removeAllRanges).not.toHaveBeenCalled();
		expect(f.selection.extend).not.toHaveBeenCalled();
		expect(f.plugin.refreshSelectionOverlay).toHaveBeenCalledOnce();

		f.plugin.applyPencilGesturePoint(f.gesture, 5, 5);
		expect(f.selection.focusOffset).toBe(2);
		expect(f.selection.extend).toHaveBeenCalledOnce();
		expect(f.plugin.refreshSelectionOverlay).toHaveBeenCalledTimes(2);
	});

	it('anchors on the first character near a glyph and extends to a second rendered page', () => {
		const f = fixture();
		const first = f.addTextNode('First', { left: 12, right: 22, top: 0, bottom: 10, width: 10, height: 10 });
		const next = f.addTextNode('Second', { left: 12, right: 24, top: 30, bottom: 40, width: 12, height: 10 });
		const firstLayer = f.textLayer as unknown as HTMLElement;
		const secondLayer = {
			...f.textLayer, contains: (node: unknown) => node === next || node === next.parentElement,
			getBoundingClientRect: () => ({ left: 0, right: 100, top: 30, bottom: 50, width: 100, height: 20 }),
		} as unknown as HTMLElement;
		Object.assign(next, { parentElement: { closest: (selector: string) => selector === '.textLayer' ? secondLayer : null } });
		f.setCaretResolver((x, y) => {
			if (y >= 30) return { node: next, offset: 2 };
			return x >= 12 && x <= 22 ? { node: first, offset: 0 } : { node: firstLayer, offset: 0 };
		});
		const state = beginPencilTextSelection(f.document, firstLayer, 0, 6, 5)!;
		expect(state.anchor).toEqual({ node: first, offset: 0 });
		expect(extendPencilTextSelection(state, 16, 35, secondLayer)).toBe(true);
		expect(f.selection.setBaseAndExtent).toHaveBeenCalledExactlyOnceWith(first, 0, next, 2);
		expect(extendPencilTextSelection(state, 16, 25, null)).toBe(false);
		expect(state.hasRange).toBe(true);
	});

	it('rejects layer-element and endOfContent-element caret boundaries when beginning', () => {
		const f = fixture();
		f.setCaretResolver(() => ({ node: f.textLayer as unknown as Node, offset: 0 }));
		expect(beginPencilTextSelection(f.document, f.textLayer as unknown as HTMLElement, 0, 1, 0)?.anchor).toBeNull();
	});

	it('rejects endOfContent-element caret boundaries when beginning', () => {
		const f = fixture();
		const sentinel = f.createBoundaryElement('endOfContent') as unknown as Node;
		f.setCaretResolver(() => ({ node: sentinel, offset: 0 }));
		expect(beginPencilTextSelection(f.document, f.textLayer as unknown as HTMLElement, 0, 1, 0)?.anchor).toBeNull();
	});

	it('rejects whitespace-only Text caret candidates', () => {
		const f = fixture();
		const whitespace = f.addTextNode(' \t', { left: 0, right: 10, top: 0, bottom: 10, width: 10, height: 10 });
		f.setCaretPoint(1, whitespace, 0);
		expect(beginPencilTextSelection(f.document, f.textLayer as unknown as HTMLElement, 0, 1, 0)?.anchor).toBeNull();
	});

	it('rejects Text descendants of the endOfContent sentinel', () => {
		const f = fixture();
		const sentinelText = f.addTextNode('sentinel', { left: 0, right: 50, top: 0, bottom: 10, width: 50, height: 10 }, 'endOfContent');
		f.setCaretPoint(1, sentinelText, 0);
		expect(beginPencilTextSelection(f.document, f.textLayer as unknown as HTMLElement, 0, 1, 0)?.anchor).toBeNull();
	});

	it('rejects disconnected, foreign, and nonselectable Text candidates', () => {
		const disconnected = fixture();
		const detachedText = disconnected.addTextNode('detached', {
			left: 0, right: 50, top: 0, bottom: 10, width: 50, height: 10,
		});
		(detachedText as unknown as { isConnected: boolean }).isConnected = false;
		disconnected.setCaretPoint(1, detachedText, 0);
		expect(beginPencilTextSelection(disconnected.document, disconnected.textLayer as unknown as HTMLElement, 0, 1, 0)?.anchor).toBeNull();

		const foreign = fixture();
		const foreignLayer = { isConnected: true } as unknown as HTMLElement;
		const foreignParent = {
			nodeType: 1,
			isConnected: true,
			closest: (selector: string) => selector === '.textLayer' ? foreignLayer : null,
		};
		const foreignText = {
			nodeType: 3,
			data: 'foreign',
			textContent: 'foreign',
			isConnected: true,
			parentElement: foreignParent as unknown as Element,
			ownerDocument: foreign.document,
		} as unknown as Text;
		foreign.setCaretPoint(1, foreignText, 0);
		expect(beginPencilTextSelection(foreign.document, foreign.textLayer as unknown as HTMLElement, 0, 1, 0)?.anchor).toBeNull();

		const decorative = fixture();
		const imageText = decorative.addTextNode('image label', {
			left: 0, right: 50, top: 0, bottom: 10, width: 50, height: 10,
		}, '', 'img');
		decorative.setCaretPoint(1, imageText, 0);
		expect(beginPencilTextSelection(decorative.document, decorative.textLayer as unknown as HTMLElement, 0, 1, 0)?.anchor).toBeNull();
	});

	it('keeps a Unicode caret offset inside nested text spans', () => {
		const f = fixture();
		const unicodeText = f.addTextNode('Café 😀 archive', {
			left: 0, right: 50, top: 0, bottom: 10, width: 50, height: 10,
		}, '', '', true);
		f.setCaretPoint(20, unicodeText, 6);
		const state = beginPencilTextSelection(f.document, f.textLayer as unknown as HTMLElement, 0, 20, 0);

		expect(state?.anchor?.node).toBe(unicodeText);
		expect(state?.anchor?.offset).toBe(6);
	});

	it('rejects a valid Text offset whose glyphs are far from the Pencil contact', () => {
		const f = fixture();
		const remoteText = f.addTextNode('Header10 first line body text', {
			left: 12, right: 45, top: 0, bottom: 10, width: 33, height: 10,
		});
		f.setCaretResolver((x) => x <= 16 ? { node: f.text, offset: Math.round(x * 9 / 16) } : { node: remoteText, offset: 0 });
		f.plugin.applyPencilGesturePoint(f.gesture, 95, 0);

		// Only the line the Pencil crossed on its way there.
		expect(f.selection.anchorNode).toBe(f.text);
		expect(f.selection.focusNode).toBe(f.text);
		expect(f.selection.focusOffset).toBe(9);
		expect(f.getCaretReads()).toBeLessThanOrEqual(36);
	});

	it('recovers nearby same-row Text when the direct native caret maps to remote glyphs', () => {
		const f = fixture();
		const remoteText = f.addTextNode('remote line text', {
			left: 12, right: 45, top: 0, bottom: 10, width: 33, height: 10,
		});
		f.setCaretPoint(5, remoteText, 0);
		f.setCaretPoint(5, f.text as unknown as Node, 2, 4);
		f.setCaretPoint(5, f.text as unknown as Node, 2, 8);
		f.setCaretPoint(5, f.text as unknown as Node, 2, 12);
		f.plugin.applyPencilGesturePoint(f.gesture, 5, 0);

		expect(f.state.hasRange).toBe(true);
		expect(f.selection.focusNode).toBe(f.text);
		expect(f.getRangeRectReads(remoteText)).toBe(1);
		expect(f.getRangeRectReads(f.text)).toBe(2);
		expect(f.getCaretReads()).toBeLessThanOrEqual(8);
	});

	it('keeps a word preview when movement enters a same-page margin, never taking the remote text it maps to', () => {
		const f = fixture();
		const headerAndNextLine = f.addTextNode('Header10 first line body text second line', {
			left: 12, right: 45, top: 0, bottom: 10, width: 33, height: 10,
		});
		f.plugin.applyPencilGesturePoint(f.gesture, 5, 0);
		expect(f.state.hasRange).toBe(true);

		f.setCaretPoint(95, headerAndNextLine, 21);
		f.plugin.applyPencilGesturePoint(f.gesture, 95, 0);

		expect(f.state.hasRange).toBe(true);
		expect(f.selection.isCollapsed).toBe(false);
		expect(f.plugin.refreshSelectionOverlay).toHaveBeenCalledTimes(1);
		expect(f.selection.focusNode).toBe(f.text);
		expect(f.getRangeRectReads(headerAndNextLine)).toBe(1);
	});

	it('keeps the current text range through a natural interline caret gap', () => {
		const f = fixture(1, 1, 5);
		f.plugin.applyPencilGesturePoint(f.gesture, 5, 8);
		expect(f.state.hasRange).toBe(true);

		f.setCaretPoint(5, f.textLayer as unknown as Node, 0, 15);
		f.setCaretPoint(5, f.text as unknown as Node, 6, 11);
		f.plugin.applyPencilGesturePoint(f.gesture, 5, 15);

		expect(f.state.hasRange).toBe(true);
		expect(f.selection.isCollapsed).toBe(false);
		expect(f.plugin.refreshSelectionOverlay).toHaveBeenCalledTimes(2);
		expect(f.selection.focusNode).toBe(f.text);
	});

	it('uses an endOfContent element only as the source for nearby line-gap Text probes', () => {
		const f = fixture(1, 1, 5);
		f.plugin.applyPencilGesturePoint(f.gesture, 5, 8);
		const sentinel = f.createBoundaryElement('endOfContent') as unknown as Node;
		f.setCaretPoint(5, sentinel, 0, 15);
		f.setCaretPoint(5, f.text as unknown as Node, 6, 11);
		f.plugin.applyPencilGesturePoint(f.gesture, 5, 15);

		expect(f.state.hasRange).toBe(true);
		expect(f.selection.focusNode).toBe(f.text);
		expect(f.plugin.refreshSelectionOverlay).toHaveBeenCalledTimes(2);
		expect(f.getCaretReads()).toBeLessThanOrEqual(9);
	});

	it('retains selection across a page gap and resumes when the Pencil returns to text', () => {
		const f = fixture();
		f.plugin.applyPencilGesturePoint(f.gesture, 5, 0);
		f.plugin.applyPencilGesturePoint(f.gesture, 101, 0);
		expect(f.state.hasRange).toBe(true);
		expect(f.selection.isCollapsed).toBe(false);
		expect(f.plugin.refreshSelectionOverlay).toHaveBeenCalledTimes(1);

		f.plugin.applyPencilGesturePoint(f.gesture, 101, 0);
		expect(f.plugin.refreshSelectionOverlay).toHaveBeenCalledTimes(1);
		f.plugin.applyPencilGesturePoint(f.gesture, 11, 0);
		expect(f.state.hasRange).toBe(true);
		expect(f.plugin.refreshSelectionOverlay).toHaveBeenCalledTimes(2);
	});

	it('preserves the precise caret offset when dragging backwards near word edges', () => {
		const glyphContact = fixture();
		glyphContact.plugin.applyPencilGesturePoint(glyphContact.gesture, 5, 0);
		glyphContact.setCaretOffset(6, 4);
		glyphContact.plugin.applyPencilGesturePoint(glyphContact.gesture, 6, 0);
		expect(glyphContact.state.hasRange).toBe(true);

		const reversedGlyph = fixture(10, 6);
		reversedGlyph.setCaretOffset(6, 4);
		reversedGlyph.plugin.applyPencilGesturePoint(reversedGlyph.gesture, 6, 0);
		expect(reversedGlyph.selection.focusOffset).toBe(4);

		const whitespaceContact = fixture(10, 6);
		whitespaceContact.setCaretOffset(6, 4);
		whitespaceContact.setContactInsideWord(false);
		whitespaceContact.plugin.applyPencilGesturePoint(whitespaceContact.gesture, 6, 0);
		expect(whitespaceContact.selection.focusOffset).toBe(4);
	});
});

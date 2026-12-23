import { describe, expect, it, vi } from 'vitest';

// One line, 100 px long with ten letters. As in Safari, there is no caret past its last letter.
vi.mock('../src/pencil-caret', () => ({
	caretPointInTextLayer: (_doc: unknown, layer: { text: unknown }, x: number) =>
		x >= 0 && x <= 100 ? { node: layer.text, offset: Math.round(x / 10) } : null,
}));

import { showHighlightEndpoints } from '../src/ui/highlight-endpoints';

class FakeElement {
	readonly listeners = new Map<string, (event: unknown) => void>();
	readonly isConnected = true;
	hidden = false;
	constructor(readonly cls = '', readonly ownerDocument?: unknown, readonly children: FakeElement[] = []) {}
	createDiv({ cls }: { cls: string }) {
		const child = new FakeElement(cls);
		this.children.push(child);
		return child;
	}
	setAttribute() {}
	setCssStyles() {}
	setPointerCapture() {}
	remove() {}
	addEventListener(type: string, listener: (event: unknown) => void) { this.listeners.set(type, listener); }
	fire(type: string, clientX: number) {
		this.listeners.get(type)!({ pointerId: 1, isPrimary: true, button: 0, clientX, clientY: 5, stopPropagation() {}, preventDefault() {} });
	}
}

function endHandle(save: (range: Range) => void) {
	let frame: (() => void) | null = null;
	const document = {
		defaultView: { requestAnimationFrame: (run: () => void) => { frame = run; return 1; }, cancelAnimationFrame: () => { frame = null; }, addEventListener() {} },
		addEventListener() {},
		elementsFromPoint: () => [],
		createTreeWalker: () => ({ nextNode: () => null }),
		createRange: () => {
			const range = {
				startOffset: 0, endOffset: 0,
				setStart: (_node: unknown, offset: number) => { range.startOffset = offset; },
				setEnd: (_node: unknown, offset: number) => { range.endOffset = offset; },
				collapse() {},
				comparePoint: (_node: unknown, offset: number) => Math.sign(offset - range.startOffset),
				get collapsed() { return range.startOffset === range.endOffset; },
				getClientRects: () => [],
			};
			return range;
		},
	};
	const layer = { text: {}, isConnected: true, ownerDocument: document, contains: () => true, getBoundingClientRect: () => ({ left: 0, top: 0 }) };
	const popup = new FakeElement('', document);
	showHighlightEndpoints(popup as never, {
		getPageElement: () => layer, getPageViewport: () => ({ convertToViewportPoint: (x: number, y: number) => [x, y] }),
	} as never, 0, [{ left: 20, right: 50, top: 0, bottom: 10 }], save);
	const handle = popup.children.filter((child) => child.cls === 'study-pdf-highlight-endpoint')[1]!;
	handle.fire('pointerdown', 50);
	return {
		move: (x: number) => { handle.fire('pointermove', x); frame?.(); },
		lift: (x: number) => handle.fire('pointerup', x),
	};
}

describe('dragging the end of a saved highlight', () => {
	it('saves what the preview shows when it is let go past the last letter', () => {
		const save = vi.fn();
		const end = endHandle(save);
		end.move(80);
		end.move(130);
		end.lift(130);
		expect(save).toHaveBeenCalledOnce();
		expect(save.mock.calls[0]![0]).toMatchObject({ startOffset: 2, endOffset: 8 });
	});

	it('changes nothing when it is dragged back onto the start', () => {
		const save = vi.fn();
		const end = endHandle(save);
		end.move(40);
		end.lift(20);
		expect(save).not.toHaveBeenCalled();
	});
});

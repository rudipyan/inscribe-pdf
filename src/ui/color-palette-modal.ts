import { setIcon, setTooltip } from 'obsidian';
import type { HighlightInfo, HighlightTarget, RgbColor } from '../annotate';
import type { HighlightColorOption } from '../color-palette';
import { candidateAccessibleLabel, defaultFirstColors } from '../palette-editor';
import { positionPopup, trackPopupPosition, type IconPopup, type PopupAnchor } from './icon-popup';
import { ANNOTATION_ACTIONS_OPEN_EVENT } from './note-hover-preview';
import { canCopyHighlight } from '../pdf-highlight-copy';

export interface CandidateChoice extends HighlightInfo {
	pageIndex: number;
}

export interface CandidateChoiceActions {
	onRecolor(target: HighlightTarget, color: RgbColor): void;
	onEditNote(candidate: CandidateChoice): void;
	onCopy(candidate: CandidateChoice, withSource?: boolean): void;
	onRemove(candidate: CandidateChoice): void;
	onDismiss?(): void;
}

export function showColorPaletteModal(
	doc: Document,
	position: PopupAnchor,
	candidates: readonly CandidateChoice[],
	colors: readonly HighlightColorOption[],
	defaultColorId: string,
	actions: CandidateChoiceActions,
): IconPopup {
	const el = doc.body.createDiv({ cls: 'study-pdf-popup study-pdf-candidate-modal' });
	doc.dispatchEvent(new Event(ANNOTATION_ACTIONS_OPEN_EVENT));
	el.setAttribute('role', 'dialog');
	el.setAttribute('aria-label', 'Annotation actions');
	el.tabIndex = -1;
	el.addEventListener('mousedown', (event) => event.preventDefault());
	const list = el.createDiv({ cls: 'study-pdf-candidate-list' });
	const palette = defaultFirstColors({ colors: [...colors], defaultColorId });
	for (const [candidateIndex, candidate] of candidates.entries()) {
		const candidateLabel = candidateAccessibleLabel(candidate, candidateIndex, candidates.length);
		const item = list.createDiv({ cls: 'study-pdf-candidate' });
		item.setAttribute('role', 'group');
		item.setAttribute('aria-label', candidateLabel);
		if (candidates.length > 1) {
			item.createDiv({ cls: 'study-pdf-candidate-label', text: `Annotation ${candidateIndex + 1}` });
		}
		if (candidate.unsupportedReason) {
			item.createDiv({ cls: 'study-pdf-candidate-unsupported', text: `Color cannot be changed: ${candidate.unsupportedReason}` });
		}
		if (!candidate.target) {
			item.createDiv({
				cls: 'study-pdf-candidate-unsupported',
				text: 'This annotation cannot be edited because it has no stable reference in the PDF.',
			});
		}

		const actionRow = item.createDiv({ cls: 'study-pdf-candidate-actions' });
		const canAddressTarget = candidate.target !== null;
		const noteLabel = candidate.note?.trim() ? 'Edit note' : 'Add note';
		const textActions = actionRow.createDiv({ cls: 'study-pdf-candidate-text-actions' });
		textActions.setAttribute('role', 'group');
		textActions.setAttribute('aria-label', `Text actions for ${candidateLabel}`);
		const note = textActions.createEl('button', { cls: 'study-pdf-comment-tool' });
		note.type = 'button';
		note.disabled = !canAddressTarget;
		note.setAttribute('aria-label', `${noteLabel} for ${candidateLabel}`);
		setTooltip(note, `${noteLabel} for ${candidateLabel}`);
		setIcon(note, 'message-square');
		note.addEventListener('click', () => {
			if (candidate.target) actions.onEditNote(candidate);
		});
		const copy = textActions.createEl('button');
		copy.type = 'button';
		const canCopy = canCopyHighlight(candidate);
		copy.disabled = !canCopy;
		copy.setAttribute('aria-label', candidate.regionBox ? `Copy selected area for ${candidateLabel}` : canCopy
			? `Copy highlighted text for ${candidateLabel}`
			: `Copy unavailable for ${candidateLabel}: no highlighted text`);
		const canCopySource = canCopy && !candidate.regionBox && !!candidate.target;
		if (canCopySource) copy.setAttribute('aria-description', 'Hold to include the page link.');
		setTooltip(copy, canCopySource ? 'Copy highlighted text (hold for page link)' : candidate.regionBox ? 'Copy selected area' : canCopy ? 'Copy highlighted text' : 'No highlighted text to copy');
		setIcon(copy, 'copy');
		if (canCopySource) {
			bindHighlightCopyPress(copy, (withSource) => actions.onCopy(candidate, withSource));
			// Holding is easy to miss with a mouse. Touch screens keep only the hold, so the menu stays small.
			const link = textActions.createEl('button', { cls: 'study-pdf-candidate-link' });
			link.type = 'button';
			link.setAttribute('aria-label', `Copy with page link for ${candidateLabel}`);
			setTooltip(link, 'Copy with page link');
			setIcon(link, 'link');
			link.addEventListener('click', () => actions.onCopy(candidate, true));
		} else {
			copy.addEventListener('click', () => { if (canCopy) actions.onCopy(candidate); });
		}

		const colorRow = actionRow.createDiv({ cls: 'study-pdf-candidate-color-options' });
		colorRow.setAttribute('role', 'group');
		colorRow.setAttribute('aria-label', `Change color for ${candidateLabel}`);
		for (const color of palette) {
			const colorButton = colorRow.createEl('button', { cls: 'study-pdf-annotation-color' });
			colorButton.type = 'button';
			colorButton.disabled = !candidate.target || Boolean(candidate.unsupportedReason);
			const isCurrent = candidate.currentColor !== null && sameRgbColor(candidate.currentColor, colorToRgb(color.hex));
			colorButton.setAttribute('aria-pressed', String(isCurrent));
			colorButton.setAttribute('aria-label', `Change ${candidateLabel} to ${color.name}${isCurrent ? ', current color' : ''}${color.id === defaultColorId ? ', default color' : ''}`);
			setTooltip(colorButton, `${color.name}${isCurrent ? ' (current)' : ''}`);
			const dot = colorButton.createSpan({ cls: 'study-pdf-color-dot' });
			dot.setCssStyles({ backgroundColor: color.hex });
			colorButton.addEventListener('click', () => {
				if (candidate.target && !colorButton.disabled) {
					actions.onRecolor(candidate.target, colorToRgb(color.hex));
				}
			});
		}

		const remove = colorRow.createEl('button', { cls: 'study-pdf-annotation-color study-pdf-annotation-remove' });
		remove.type = 'button';
		remove.disabled = !canAddressTarget;
		remove.setAttribute('aria-label', `Remove annotation (${candidateLabel})`);
		setTooltip(remove, 'Remove annotation');
		const removeDot = remove.createSpan({ cls: 'study-pdf-color-dot study-pdf-remove-dot' });
		removeDot.setAttribute('aria-hidden', 'true');
		remove.addEventListener('click', () => {
			if (candidate.target) actions.onRemove(candidate);
		});

	}
	positionPopup(doc, el, position);
	const positioning = trackPopupPosition(doc, el, position);
	let closed = false;
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key !== 'Escape') return;
		event.preventDefault();
		hide();
	};
	const hide = () => {
		if (closed) return;
		closed = true;
		positioning.dispose();
		doc.removeEventListener('keydown', onKeyDown);
		el.remove();
		actions.onDismiss?.();
	};
	doc.addEventListener('keydown', onKeyDown);
	return { el, preserveOnScroll: true, reposition: () => positioning.schedule(), hide };
}

function colorToRgb(hex: string): RgbColor {
	const value = hex.slice(1);
	return {
		r: parseInt(value.slice(0, 2), 16) / 255,
		g: parseInt(value.slice(2, 4), 16) / 255,
		b: parseInt(value.slice(4, 6), 16) / 255,
	};
}

function sameRgbColor(a: RgbColor, b: RgbColor): boolean {
	return Math.abs(a.r - b.r) < 1e-6 && Math.abs(a.g - b.g) < 1e-6 && Math.abs(a.b - b.b) < 1e-6;
}


// Decide on release so WebKit receives the clipboard request during user activation.
export function bindHighlightCopyPress(button: HTMLButtonElement, copy: (withSource: boolean) => void) {
	let press: { id: number; start: number; x: number; y: number } | null = null;
	let ignoreClick = false;
	button.addEventListener('pointerdown', (event) => {
		if (!event.isPrimary || event.button !== 0) return;
		ignoreClick = false;
		press = { id: event.pointerId, start: event.timeStamp, x: event.clientX, y: event.clientY };
	});
	button.addEventListener('pointermove', (event) => {
		if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) {
			press = null;
			ignoreClick = true;
		}
	});
	const cancel = (event: PointerEvent) => {
		if (press?.id === event.pointerId) { press = null; ignoreClick = true; }
	};
	button.addEventListener('pointercancel', cancel);
	button.addEventListener('pointerleave', cancel);
	button.addEventListener('contextmenu', (event) => { if (press) event.preventDefault(); });
	button.addEventListener('pointerup', (event) => {
		if (press?.id !== event.pointerId) return;
		const held = event.timeStamp - press.start >= 500;
		press = null;
		if (held) { ignoreClick = true; copy(true); }
	});
	button.addEventListener('click', (event) => {
		if (!ignoreClick || event.detail === 0) copy(false);
		ignoreClick = false;
	});
}

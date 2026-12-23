import { Platform } from 'obsidian';

type MacWindow = Window & {
	electron?: { remote?: { Menu: { sendActionToFirstResponder(action: string): void } } };
};

/**
 * macOS Dictation for the text field that has the focus, as in Edit > Start Dictation.
 * Null where the app cannot start it (Windows, Linux, phones, iPad).
 *
 * macOS offers apps one switch, not two: "stopDictation:" does the same as
 * "startDictation:" and turns the microphone on if Dictation has already ended. So only
 * a press on the button sends it. On Escape, macOS ends Dictation by itself.
 *
 * The page's own speech recognition is no alternative: it needs a Google service that
 * Electron apps have no access to, so in Obsidian it always ended in a "network" error.
 */
export function createMacDictation(win: MacWindow | null) {
	// Obsidian reports iPads as macOS, too; only the desktop app has Electron.
	const remote = Platform.isMacOS ? win?.electron?.remote : undefined;
	if (!win || !remote) return null;
	let timer = 0;
	let active = false;
	return {
		/** From a press on the button to the next Escape: macOS does not tell when Dictation ends. */
		get active() { return active; },
		toggle() {
			active = true;
			// macOS hears of a changed focus only after the next frame, and types where the focus is.
			win.clearTimeout(timer);
			timer = win.setTimeout(() => remote.Menu.sendActionToFirstResponder('startDictation:'), 100);
		},
		/** Escape was pressed, or the note is closing. */
		release() {
			active = false;
			win.clearTimeout(timer);
		},
	};
}

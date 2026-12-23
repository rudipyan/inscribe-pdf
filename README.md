# Inscribe PDF

Inscribe PDF is an Obsidian PDF reader and in-file annotator by **Rudi Sayat Pulatyan**.
Originally forked from [Study PDF](https://github.com/gris/study-pdf) `0.4.4` (commit
`b646a401c18624434f770b7a6d78ae725a91d437`) by João Gris, MIT License; see
[`LICENSE`](LICENSE).

Inscribe PDF retains standard in-file PDF highlights and notes while adding an editable
highlight palette, exact single-highlight color changes, exact-hex color export, an
in-memory editing session with incremental PDF saves, zoom/rotation-aware pending
highlight overlays, and debounced background disk flushes.

Highlight text and take notes in PDFs from inside Obsidian. Everything is written as
standard PDF annotations directly into the `.pdf` file, so it's portable — highlights
and notes show up in Obsidian's built-in PDF viewer (including inline
`![[file.pdf#page=3]]` embeds) as well as in Adobe Acrobat, Apple Preview, and any
other PDF reader. The file itself is the source of truth; nothing is stored on the
side.

## Screenshots

| Click a highlight | Add a note | Browse everything |
| --- | --- | --- |
| ![Click a highlight to copy or remove it](screenshots/click-popup.png) | ![Note editor popup](screenshots/note-editor.png) | ![Highlights & notes overview modal](screenshots/highlights-modal.png) |

## Features

- **Highlight**: choose a color from the persistent toolbar above the PDF, then
  select text. Each completed selection is highlighted automatically in that color.
  Choose *Select* to read without annotating; selections remain available for copying.
  You can also select text first and click a toolbar color (or use the
  *Highlight selection* command).
  The toolbar stays visible while reading. In Select mode a finished selection opens
  a small bar with the colors, *Add note* and *Copy*. A newly opened PDF starts with
  the color you used last; after a restart, with the default color.
  On iPad, choose a toolbar color and drag Apple Pencil across selectable PDF text.
  The highlight runs from the first to the last letter the Pencil crosses, so a stroke
  can start or end in the margin. Fingers remain available for scrolling, and
  Select mode keeps normal text selection. Pencil highlighting works on rendered text;
  it does not add freehand ink.
  New highlights replace existing highlights whose painted text overlaps the selection.
  Separate highlights and other annotation types are preserved. Replacement stops
  if an overlapping highlight has a note or cannot be safely edited; the existing
  annotation stays intact and an explanation is shown. Undo restores replaced highlights.
  Selections spanning rendered pages are saved together as one undo step.
  Full quotation text is stored; only list previews are shortened. Older truncated
  quotes can be recovered from the text layer when the recovered prefix matches,
  but recovery cannot guarantee the original wording or reading order.
  One quad per line, standard
  `/Highlight` annotations with a real appearance stream, so every reader renders
  them. Size and colors are calibrated to match desktop marker tools. Choose from
  the editable palette; changes to palette colors apply to future highlights.
- **Undo and redo**: use the toolbar buttons or the *Undo PDF annotation* and
  *Redo PDF annotation* commands. History is kept in memory, up to 50 steps per PDF.
  It clears when Inscribe PDF unloads, the PDF is deleted, or another program changes
  the file.
- **macOS shortcuts**: with a PDF pane focused, press `H` to toggle Select and
  Highlight, `1`–`9` to choose a palette color in settings order, `Esc` to return
  to Select, `⌘Z` to undo, and `⌘⇧Z` to redo. Shortcuts stay inactive in editors,
  search fields, and modals. An open annotation popup handles its first `Esc`;
  press `Esc` again to return to Select.
- **Change highlight color**: click an annotation and choose a color dot directly
  in its compact popup. The palette is immediately visible, with the current color
  marked. No dropdown or quoted-text preview. The popup opens below or above the
  highlighted lines, not over them. The small gaps between lines count as part of the
  highlight. Where annotations overlap, a click opens the one on top.
- **Reader toolbar**: one icon-only row with the sidebar button first, a separator, grouped Select/Highlight/Area modes, Undo/Redo, the full custom color palette, page number, zoom and display options, and reading appearance. At the right are the study timer, Full screen, a separator, and Highlights & notes. When a pane is too narrow, the least used tools move behind a *More tools* (`…`) button that opens a second row: first zoom, then appearance, sidebar, an idle timer, the page number, Undo/Redo, and last Highlight and Select area. Select, the colors, a timer in use, Full screen and the list always stay visible; in very narrow panes the colors get a row of their own. Targets are 32px with a fine pointer and 44px whenever touch is available. The secondary native toolbar stays hidden, and its original controls are restored on unload.

- **Study timer**: a compact toolbar countdown shared across PDF tabs and visible in full screen. Its small popup has two minute fields (Study 1–180, Break 1–60), Start/Pause, Reset, Skip break, an optional Repeat toggle, mute/volume, and a gong preview. Repeat is off by default: one study session runs into its break, then stops ready for the next study round. Enabling Repeat cycles continuously. Existing timer state without a Repeat preference also defaults to off. The notification sound is a quiet, locally synthesized gong-style strike. No preset buttons or explanatory paragraph appear in the popup. Running duration changes apply to the next phase; changing the current phase duration while paused resets that phase. A small `pomodoro.json` sidecar preserves preferences/progress/deadline. The clock updates its own subscribers once per second only while running, without PDF work or per-tick disk writes. Background catch-up does not replay old alarms; mobile background chimes remain subject to system restrictions.

- **Return after an internal link**: after a citation or figure link jumps within the PDF, a small arrow appears in the reader's top-left corner. Click it to return to the prior reading position and zoom. Consecutive jumps can be retraced up to 20 steps per open pane; this temporary history clears when the pane is replaced or the plugin reloads. It does not scan the PDF or track normal scrolling/text selection.
- **Reading appearance**: use the appearance icon to choose *Original*, *Dark*, or *Sepia*. Dark displays white page text on a black background. The choice applies to the current reader pane, including full screen, and resets when the reader is closed or the plugin restarts. It changes the displayed page only; saved PDFs and stored annotation colors are unchanged. Highlights painted into the page may look different under a display filter.
- **Copy**: click a highlight and use the Copy icon beside the Note icon to copy its full saved highlighted text. The link icon next to it copies the text with a link to its page; on touch screens, hold Copy instead. Copy is unavailable for imported highlights without saved text.
- **Note markers**: highlights with saved notes show a small message icon in the right page margin. Click it to open the exact note directly. Markers use the viewer's already-rendered annotation data; selection and scrolling do not scan files or rebuild the markers. Drag the closed comment icon with a mouse, or hold it for 350 ms then drag with touch/pen; a short tap opens the note. Custom positions are stored as PDF-space points in the plugin's small `note-marker-positions.json` UI sidecar and reapplied through the native viewport on zoom/rotation. Moving an icon does not move the underlying highlight or rewrite the PDF. The store is bounded to 2,000 placements and 1 MiB and writes only after a drop. Clearing a note or removing a highlight removes its marker; Undo and Redo restore the corresponding state.
- **Notes**: click a highlight and use the Note icon in the popup. The note is
  stored in the annotation's `/Contents` — the standard field — so it appears as the
  highlight's comment in Adobe/Preview too. Unicode-safe. Editing or clearing a note
  also clears imported rich text so an older comment cannot reappear. The editor
  shows pending/saved/failed status, prevents duplicate submission, and retains
  your draft after a failed save so you can retry. Enter/Escape respect IME
  composition. The compact note card has an icon-only grip above the text area:
  drag it with a mouse, touch, or pen to move the open editor over the PDF. The
  text area remains dedicated to typing and selecting. Position is retained while
  the editor is open and clamped to the visible viewport when the keyboard or
  window changes. Focus the grip and use arrow keys to move it with a keyboard.
  The editor automatically fits its content: short notes start at 340 px, longer
  notes at 460/600 px, capped to the visible screen. Height grows with the text,
  then scrolls internally at the screen limit. New notes have a 500-word save
  limit with a visible counter; existing longer notes are never truncated and
  may be edited without exceeding their original word count. Moving the card
  does not move the annotation or write to the PDF. A note with unsaved text
  stays open until you save or cancel it, also when you click beside it, open
  another file or switch to another app. On a Mac, the microphone starts macOS
  Dictation at the caret; Escape stops it and keeps the note open.
- **Backspace**: click a text or area annotation, then press unmodified Backspace to remove that exact annotation while its actions popup is open. Typing in a note, editor, page input, search field, or modal retains normal Backspace behavior. Ambiguous overlapping-annotation choosers do not pick a deletion target automatically. Removal uses the usual Undo history.
- **Remove**: click an annotation and choose the white circle with a red slash
  beside its colors. This deletes that exact annotation, including its comment.
  The *Remove highlight at selection* command also opens these controls.
- **Overview**: *Show all highlights and notes* — from the command palette or the
  list button in the toolbar — lists every highlight and note in the document with
  its color and page. It opens at the page you are reading. Type to search quotes and
  notes, or filter by color and by *With notes*; arrow keys and Enter, or a click, jump
  to an annotation. *Copy annotations* (plain Markdown) and *Export annotations* use
  only what is left after searching and filtering. The list shows scan progress and
  cancels unfinished work when closed.
- **Export to a note**: *Export highlights to note* writes every highlight into
  `<PDF name> (highlights).md` beside the PDF — grouped by page, colour-swatched,
  each quote a deep link back to its annotation, with your note beneath it. It's a
  sync, not a dump: only the block between the `%%study-pdf:begin%%` /
  `%%study-pdf:end%%` markers is rewritten, so anything you add around it survives.
  Custom and off-palette colors retain their exact hex; palette colors also include
  their name. Existing notes are merged atomically against their latest saved text.
- **Flashcards**: *Sync flashcards from notes* writes spaced-repetition cards into
  `<PDF name> (flashcards).md` — your note is the question, the highlighted text and
  a deep link back are the answer. Only highlights that carry a note become cards.
  The sync **converges**: run it again
  and the file only changes if your highlights did. Edit a note in the PDF and its
  card is rewritten in place; delete a highlight and its card moves to an
  `## Orphaned` section rather than disappearing (put the highlight back and the
  card returns to its page). Either way the card's review schedule travels with it
  — [obsidian-spaced-repetition](https://github.com/st3v3nmw/obsidian-spaced-repetition)
  stores that inline, on the line after the card, so nothing you've already studied
  is reset. Anything you wrote in the file yourself is left where it is. Existing
  notes are merged atomically to preserve concurrent edits and review updates.
  Empty paragraphs inside generated cards become single line breaks; exact old
  card blocks are migrated while ambiguous surrounding text is preserved.
- **Settings**: edit color names and hex values, add or remove colors, and choose
  which color is the default. At least one color remains in the palette.
- **Mobile UI**: touch selection and visual-viewport popup handling are implemented.
  The toolbar, highlight popup, recoloring, notes, list and Pencil highlighting have been
  checked in Obsidian on macOS and with Obsidian's mobile interface in the iPad and iPhone
  simulators. They have not yet been verified on a physical iPad or iPhone.
- **Encrypted PDFs**: permission-restricted files (owner password, no open password —
  the common "protected" textbook/scan) are decrypted transparently. Note the saved
  file comes out decrypted. Files that genuinely require a password to open are
  rejected with a clear message.
- **Annotation updates without a full reload**: on supported Obsidian viewers,
  plugin saves redraw changed pages in the background and refresh their annotation
  layers while preserving the page elements and reading position. Previously
  edited pages are not rebuilt again unless changed; workers remain alive while
  visible layers still reference them. Exact saved-byte checks still allow outside
  edits to reload normally. Unsupported viewers use the reload curtain fallback.

- **Scan and save scheduling**: completed highlight scans reuse an exact-source
  cache limited to four documents, 2,048 entries, and approximately 1 MiB of
  retained entry data. The list is read from the PDF already in memory, unsaved edits
  included. One PDF.js worker is shared by page refreshes and scans and stops after the
  last PDF closes; on iPad and iPhone, PDFs over 25 MB get a separate worker, so their
  memory is freed at once. Large files use cooperative parsing/saving; output
  verification remains enabled. These changes have not been timed on physical devices.
- **Smooth scrolling and zooming on iPad and iPhone**: PDF.js gives every highlight over
  several lines a clip shape that Safari's engine draws very slowly, so annotated pages
  stuttered while scrolling, zooming and selecting. The plugin replaces it on screen with
  one that draws fast; the PDF is not changed. An iPad keeps more page images than an
  iPhone, so scrolling back rarely redraws a page, and a tab in the background keeps only
  the pages around the reading position. PDFs embedded in notes are not covered.
- **Earlier color feedback**: new highlights receive an immediate, temporary visual
  preview. Recolors render the updated PDF while the save finishes; parsing and
  rendering still take time. Previews are removed after save completion or failure.
- **Uninterrupted selection**: colors stay in the top toolbar. Highlight mode
  applies after release; intermediate selection changes remain editable. Select mode
  keeps normal text selection available. Reading/highlighting mode and the selected
  color are separate for each PDF pane, including detached windows.
- **Reading layout**: use *Fit width* for PDF.js's native page-width scale. Later
  manual zoom and pinch zoom remain available. Horizontal scrolling is held at the
  page edge only while the visible pages fit the pane, and returns when a page is
  wider or pinch zoom begins.
- **Full-screen reading**: the toolbar stays visible while the selected PDF pane
  expands and its header is hidden. Page, thumbnail, zoom, and annotation controls share the same row; the pinned full-screen button always exits.
  Controls use icons with accessible labels and tooltips. On macOS, Escape first
  leaves Highlight mode, then exits reading mode; editors, popups, and modals keep
  their usual Escape priority.

## Safety

Saves append your changes to the end of the PDF and leave the original bytes as they
are. The appended part is checked before it touches your file, and the write is aborted
loudly if anything looks wrong. A PDF that cannot be extended this way, such as a
decrypted one, is rewritten in full, then re-parsed and its page count checked.
Non-highlight annotations — links, form fields, XFA — are covered by
round-trip tests against real-world PDFs.

The plugin modifies PDF files in place and does not create automatic PDF backups.

To keep its popup UI from colliding with Obsidian's built-in annotation popup, the
plugin patches one internal viewer method (restored on unload) and reads the viewer's
internal PDF.js objects. An Obsidian update can break these integration points; the
plugin fails loudly with a clear message rather than misbehaving silently.

## Installation

Disable the original **Study PDF** plugin before enabling **Inscribe PDF** under Community
Plugins so both plugins do not install PDF viewer hooks at the same time.

### Via BRAT (automatic updates)

1. Install the **BRAT** community plugin in Obsidian and enable it.
2. Open **Settings → BRAT → Add Beta plugin**.
3. Enter `https://github.com/rudipyan/inscribe-pdf` and add the plugin.
4. Enable **Inscribe PDF** under **Settings → Community Plugins**.

### Manual installation

Download `main.js`, `manifest.json`, and `styles.css` from the
[latest GitHub Release](https://github.com/rudipyan/inscribe-pdf/releases/latest), copy
them into `<vault>/.obsidian/plugins/inscribe-pdf/`, reload Obsidian, and enable **Inscribe PDF**.

## Development

Inscribe PDF is distributed via GitHub Releases and BRAT rather than the Obsidian Community
Plugins directory.

```bash
npm ci
npm test
npm run build
npm run lint
npm run dev     # esbuild watch mode
```

To install locally, build the plugin, then copy the generated `main.js`,
`manifest.json`, and `styles.css` into
`<vault>/.obsidian/plugins/inscribe-pdf/`. Reload Obsidian, then disable the
original **Study PDF** plugin before enabling **Inscribe PDF** under Community
Plugins, so both plugins do not install PDF viewer hooks at the same time. Copying
the actual build files allows them to sync with the vault; separately verify that both the
plugin files and enabled-plugin setting reach each device, then check the plugin
there. Do not use a machine-specific symlink.

Tests cover the pure modules and the PDF viewer adapter with controlled fixtures;
visual behavior, popups, and selection still need to be checked in a running Obsidian. To update a local install, build
and copy the actual artifacts into the target vault before reloading. Replace
`<vault>` with the vault's absolute path:

```bash
npm run build
mkdir -p "<vault>/.obsidian/plugins/inscribe-pdf"
cp main.js manifest.json styles.css "<vault>/.obsidian/plugins/inscribe-pdf/"
obsidian plugin:reload id=inscribe-pdf
```

then `obsidian dev:errors`, `obsidian dev:console`, `obsidian dev:dom selector=...`,
and `obsidian dev:screenshot path=...` to inspect the result.

`npm run lint` should exit clean. The two intentional exceptions (a version-gated
settings-tab call the linter can't statically verify as safe) are downgraded to
warnings in `eslint.config.mjs`, with the reasoning next to each call site in
`src/settings.ts`.

### Code map

- `src/annotate.ts` — PDF mutation (add/remove/note/recolor/inspect), pure, no
  Obsidian imports. Uses `@cantoo/pdf-lib` (pdf-lib fork with decryption support).
- `src/pdf-annotation-history.ts` — bounded, RAM-only whole-PDF undo history with
  exact-byte validation and per-step page indexes.
- `src/pdf-keyboard-shortcuts.ts` — pure classification for the guarded macOS
  PDF-pane shortcuts.
- `src/palette-editor.ts` — palette model, serialized persistence, and focus-safe
  editor session, with no runtime Obsidian import.
- `src/geometry.ts` — pure coordinate mapping: selection rects → PDF `QuadPoints`,
  calibrated against reference marker software.
- `src/pdf-text-extraction.ts` — pure text recovery: maps a highlight's quads back
  onto a page's text items to reconstruct the quoted text when a highlight has no
  quote stored (highlights made in other readers, or by older plugin versions).
- `src/pdf-working-session.ts` — the open PDF in memory: edits, undo, and background
  saves that check the file on disk before touching it.
- `src/pdf-update.ts` — builds and checks the part a save adds to the end of a PDF.
- `src/saved-pdf.ts` — recognizes a saved file by the bytes it was opened with plus
  the parts added since, without keeping a second copy in memory.
- `src/annotation-clip.ts` — replaces the clip shape PDF.js gives a highlight over
  several lines with one that Safari's engine can scroll and zoom smoothly.
- `src/pdf-canvas-budget.ts` — how much page imagery an iPad or iPhone keeps.
- `src/frame-pace.ts` — the frame rate of each scroll and pinch, for the
  diagnostics log.
- `src/shared-pdf-worker.ts` — the one PDF.js worker behind page refreshes and scans.
- `src/work-yield.ts` — pauses long loops only when they have actually run long.
- `src/pdf-highlights.ts` — collects highlights from a PDF.js document, recovering
  page text only where stored quotation metadata is missing or legacy-truncated.
- `src/pdf-highlight-snapshot.ts` — serializes collection with PDF mutations, pairs
  stable annotation references with a same-byte PDF.js snapshot, and rechecks the
  source before derived-note writes.
- `src/highlight-export.ts` — pure Markdown formatting for the exported note and
  the modal's copy buttons, including the managed-block merge.
- `src/flashcards.ts` — pure card formatting and the converging merge (update in
  place, orphan rather than delete) that keeps spaced-repetition schedules intact.
- `src/obsidian-pdf-internals.ts` — the ONLY module touching undocumented
  Obsidian/PDF.js internals (viewer access, native popup suppression).
- `src/pencil-gesture.ts` — Pencil-only text-layer hit testing and DOM selection
  helpers for drag-to-highlight.
- `src/ui/` — icon popup, note editor, reload curtain, highlights list modal. Pure
  rules live beside them: `toolbar-fit.ts` (which tools fit a pane),
  `highlight-menu-anchor.ts` (where the popup opens), `highlight-search.ts`.
- `src/settings.ts`, `src/main.ts` — settings tab and plugin wiring.

## Known limitations

- Password-protected PDFs (real open password) can't be modified.
- Scanned PDFs without a text layer can't be text-highlighted.
- iPad and iPhone behavior has been checked in simulators only, not on a physical device.
- Annotation deep links (and the flashcard cards keyed on them) depend on the
  annotation's object number. This plugin's own writes preserve them — measured
  across adding, removing, and note-editing highlights on a real document — but
  another tool re-saving the file may renumber, and then only the page part of
  the link keeps working.
- On iOS, pinch-zooming a PDF flickers each page and occasionally lands on a
  different page. This happens with the plugin disabled too. Highlights over several
  lines made it much worse; the plugin now removes that part (see *Smooth scrolling and
  zooming*), but the flicker while Obsidian redraws a page at the new size remains.
- On iOS, the text you are selecting looks fainter than elsewhere in Obsidian:
  the system draws its own selection tint over the PDF text layer and ignores
  any colour a plugin or theme sets. The saved highlight is unaffected.

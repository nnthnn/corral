import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { openUrl } from "@tauri-apps/plugin-opener";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITerminalOptions, Terminal } from "@xterm/xterm";
import { showError } from "./toasts";

/** xterm.js's font stack when the user hasn't picked a family in settings —
 * Linux-safe generic monospace first, with the usual macOS/macOS-ish names as
 * hints. */
export const DEFAULT_TERMINAL_FONT =
  'ui-monospace, "SF Mono", Menlo, monospace';

/** CSS generic font keywords — xterm hands `fontFamily` straight to CSS, so a
 * stack already ending in one of these needs no help. */
const GENERIC_FAMILIES = new Set([
  "monospace",
  "ui-monospace",
  "sans-serif",
  "ui-sans-serif",
  "serif",
  "ui-serif",
  "system-ui",
  "cursive",
  "fantasy",
  "math",
  "emoji",
  "fangsong",
  "ui-rounded",
]);

/** Whether `name` is a CSS generic font keyword rather than a concrete family
 * (see [`GENERIC_FAMILIES`]). Used both when resolving a stack's fallback and
 * when checking a configured family against the installed-font list. */
export function isGenericFontFamily(name: string): boolean {
  return GENERIC_FAMILIES.has(name.trim().toLowerCase());
}

/** Resolve the `terminal_font_family` setting to what xterm should be handed:
 * blank (the default) means [`DEFAULT_TERMINAL_FONT`]. A stack that doesn't
 * already end in a generic family gets [`DEFAULT_TERMINAL_FONT`] appended,
 * because a single *unavailable* family (e.g. a typo, or a datalist
 * suggestion that isn't installed) otherwise makes WebKit fall back to its
 * default **proportional** font — which breaks xterm's fixed cell grid rather
 * than just looking different. The full built-in stack (not just `monospace`)
 * keeps that degradation identical to the blank setting, e.g. landing on
 * `SF Mono` on macOS before reaching the generic. */
export function resolveTerminalFontFamily(family: string): string {
  const trimmed = family.trim();
  if (!trimmed) return DEFAULT_TERMINAL_FONT;
  const last = trimmed
    .split(",")
    .pop()
    ?.trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  if (last && GENERIC_FAMILIES.has(last)) return trimmed;
  return `${trimmed}, ${DEFAULT_TERMINAL_FONT}`;
}

/** Apply a font setting change to an already-open terminal. Returns `true`
 * when the options actually changed, `false` when the terminal already had
 * them (e.g. it was just created with the current settings).
 *
 * xterm itself takes care of the hard parts on a `fontFamily`/`fontSize`
 * option change: `CharSizeService` re-measures the cell synchronously, and
 * the render service clears and fully repaints (rebuilt WebGL texture atlas
 * included), so no `refresh()`/`clearTextureAtlas()` call is needed here.
 * What xterm *can't* do is re-fit to the container or tell the PTY the new
 * rows/cols — that stays with each caller, since agent terminals and the
 * Run/Setup log panels resize through different commands. */
export function applyTerminalFont(
  term: Terminal,
  family: string,
  size: number,
): boolean {
  const applied = resolveTerminalFontFamily(family);
  if (term.options.fontFamily === applied && term.options.fontSize === size) {
    return false;
  }
  term.options.fontFamily = applied;
  term.options.fontSize = size;
  return true;
}

/** Every `xterm.js` instance in this app (the interactive agent terminal in
 * `session.ts`, and the read-only log viewers `ProvisionPanel`/`RunPanel`/
 * `RunPanel`) needs the same two non-obvious options, or it either
 * crashes outright or silently breaks link clicks:
 * - `allowProposedApi: true` — `Unicode11Addon`'s `term.unicode.activeVersion`
 *   setter is a proposed API as of xterm v6 and throws without this.
 * - `linkHandler` — without it, real OSC 8 hyperlinks (as opposed to
 *   `WebLinksAddon`'s regex-matched plain-text URLs) fall back to xterm's
 *   built-in `confirm()`+`window.open()` handler, which Tauri's webview
 *   blocks outright ("dialog.confirm not allowed").
 * This one previously had to be fixed independently in three separate
 * files (and was missed in a fourth until it crashed) — centralized here
 * so a future xterm-level fix only needs to land once. */
export function createLinkedTerminal(options: ITerminalOptions): {
  term: Terminal;
  fit: FitAddon;
} {
  const term = new Terminal({
    ...options,
    allowProposedApi: true,
    linkHandler: {
      activate: (_e, uri) => void openUrl(uri),
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((_e, uri) => void openUrl(uri)));
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  return { term, fit };
}

/** How far one horizontal-scroll gesture moves the view, in columns. */
const HORIZONTAL_SCROLL_COLUMNS = 8;

/** Horizontal scrolling for the read-only log viewers (Run and Setup).
 *
 * xterm never stores a line wider than the terminal: it **wraps** anything
 * longer at the current column count, so there is no wide row for a
 * horizontal viewport to pan — and `fit.fit()` forces the PTY's `$COLUMNS` to
 * the pane width, so programs wrap to exactly one pane. The tail of a long
 * line isn't hidden behind the edge; it continues on the next display row.
 *
 * So "scrolling" means changing *how* the retained text is drawn:
 * - **Shift+wheel** (or a trackpad's horizontal swipe) shifts every logical
 *   line by N columns — the wrapped tail lines up in place, and scrolling
 *   back restores it.
 * - **Shift+click** toggles "show all": the `log-wide` class widens the
 *   element past the pane (auto-wrap off) and reveals a horizontal scrollbar,
 *   so long URLs and build errors stop wrapping at all. A click outside, or
 *   Shift+click again, puts the fitted layout back.
 *
 * The terminal's buffer always holds the complete text either way, so
 * `getSelection()` / Ctrl+C copy the whole line regardless of the view.
 *
 * The caller supplies a fresh snapshot of the retained bytes on demand; the
 * shifted view is rebuilt from it, which keeps the state here tiny and means
 * nothing has to replay a 32 MB log into xterm on every wheel notch. */
export type HorizontalScroll = {
  /** Whether the current view can still be built by writing arriving bytes
   * straight to the terminal. `false` after a shift (the terminal now shows a
   * transformed view); the caller then replaces the content wholesale via
   * `rebuild` instead of writing deltas. */
  passthrough: () => boolean;
  /** Whether the log is currently widened (Shift+click). Drives the hint's
   * label; the class itself lives on the container. */
  widened: () => boolean;
  /** Re-render from `snapshot()`'s bytes, applying the current view. */
  rebuild: () => void;
  /** Clear the terminal and every view for a fresh run. The caller's snapshot
   * is responsible for becoming empty (it is the caller's own buffer). */
  reset: () => void;
  dispose: () => void;
};

export function attachHorizontalScroll(
  term: Terminal,
  container: HTMLElement,
  snapshot: () => string,
  vouch: () => void,
  onLayout: () => void,
): HorizontalScroll {
  let offset = 0;
  // `log-wide` widens the element; without auto-wrap off, the extra width
  // would just be filled with wrapped text instead of letting lines run on.
  let wide = false;

  /** Repaint the terminal from the snapshot. `false` (a no-op) when there's
   * nothing retained to draw: the caller's normal incremental append is then
   * already correct, and a reset would only throw away what it holds. */
  function render(): boolean {
    const raw = snapshot();
    if (!raw) return false;
    term.reset();
    term.write(offset > 0 ? shift(raw, offset) : raw);
    // After the reset, which clears modes.
    if (wide) term.write("\x1b[?7l");
    return true;
  }

  function setOffset(next: number) {
    if (next === offset) return;
    offset = next;
    // Back at 0 the caller's normal incremental appends resume.
    render();
  }

  /** Switch between the fitted and the widened layout.
   *
   * The caller owns the DOM class: `log-wide` changes the container's box, so
   * the panel's ResizeObserver sees a size change it didn't ask for. `vouch`
   * is what tells that observer "this one is expected": the panel must not
   * treat leaving the widened layout as a resize of the *pane*, or a
   * Shift+click would be undone by the very reflow it caused. `onLayout`
   * runs once the class is applied and the terminal re-rendered, so the panel
   * can refit the widened terminal to its new box. */
  function setWide(next: boolean, vouch: () => void, onLayout: () => void) {
    if (next === wide) return;
    wide = next;
    // The terminal's columns depend on the box, which is about to change:
    // answer the reflow ourselves rather than leaving a half-fitted frame.
    vouch();
    container.classList.toggle("log-wide", wide);
    offset = 0;
    render();
    if (wide) {
      // A shifted view would re-wrap at the new width and lose the line it
      // was scrolling through; the fitted view is the honest starting point.
      container.scrollLeft = 0;
    }
    onLayout();
  }

  function wheel(e: WheelEvent) {
    // Shift+wheel arrives as deltaY on some platforms and as deltaX on
    // others; a trackpad swipe is deltaX with no shift.
    if (!(e.shiftKey || e.deltaX !== 0)) return;
    const delta = e.deltaX !== 0 ? e.deltaX : e.deltaY;
    if (!delta) return;
    e.preventDefault();
    setOffset(
      Math.max(0, offset + Math.sign(delta) * HORIZONTAL_SCROLL_COLUMNS),
    );
  }

  function click(e: MouseEvent) {
    if (!e.shiftKey) return;
    e.preventDefault();
    setWide(!wide, vouch, onLayout);
  }

  // Clicking anywhere else in the log returns to the fitted layout, the way
  // a transient wide view should behave.
  function outside(e: MouseEvent) {
    if (wide && !container.contains(e.target as Node | null)) {
      setWide(false, vouch, onLayout);
    }
  }

  container.addEventListener("wheel", wheel, { passive: false });
  container.addEventListener("click", click);
  document.addEventListener("click", outside);

  return {
    passthrough: () => offset === 0,
    widened: () => wide,
    rebuild() {
      render();
    },
    reset() {
      offset = 0;
      term.reset();
      if (wide) term.write("\x1b[?7l");
    },
    dispose() {
      container.removeEventListener("wheel", wheel);
      container.removeEventListener("click", click);
      document.removeEventListener("click", outside);
      container.classList.remove("log-wide");
      // `widened()` must not keep claiming a layout whose class is gone.
      wide = false;
      offset = 0;
    },
  };
}

/** Every line of `text`, minus its first `by` columns. */
function shift(text: string, by: number): string {
  return text
    .split("\n")
    .map((line) => [...line].slice(by).join(""))
    .join("\n");
}

/** Attach Ctrl+C / Ctrl+Shift+C copy to a read-only log terminal (the Run and
 * Setup panels). These terminals have no interactive stdin, so Ctrl+C has no
 * SIGINT meaning — it always means "copy the current selection", via the same
 * clipboard plugin the agent terminal uses (whose own Ctrl+C path is a
 * selection-gated SIGINT passthrough that only makes sense on a live agent
 * PTY). Both chords hit the same branch because `e.key` is `"C"` when Shift
 * is held. Returning `false` stops xterm from also treating the key as
 * terminal input (a no-op on these read-only terminals) and suppresses the
 * native `copy` event for consistency with the agent terminal. */
export function attachCopyOnCtrlC(term: Terminal): void {
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown" || !e.ctrlKey || e.altKey || e.metaKey)
      return true;
    if (e.key.toLowerCase() === "c" && term.hasSelection()) {
      e.preventDefault();
      writeText(term.getSelection()).catch((err) =>
        showError(`Wouldn't copy: ${err}`),
      );
      return false;
    }
    return true;
  });
}

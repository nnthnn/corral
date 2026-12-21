import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "./tauri";

/**
 * Which window-chrome arrangement corral is in — answered by the backend
 * (`window_chrome`), because it's a compile-time fact there
 * (`lib.rs::window_chrome_kind`) and only a guess from inside the webview.
 *
 * - `"none"`: the OS drew real decorations (Linux desktops that aren't tiling
 *   WMs, Windows), so it has its own close button.
 * - `"macos"`: an overlay title bar — the system still draws the traffic
 *   lights, floating over the webview's top-left corner, so corral's own
 *   chrome just has to stay out of their way (`styles.css`'s
 *   `has-macos-overlay` rules) and nothing else.
 * - `"close-only"`: no decorations and no traffic lights (known tiling WMs),
 *   so `WindowControls` draws the one button that has to exist.
 */
export type WindowChromeKind = "none" | "macos" | "close-only";

/**
 * Resolves which window chrome arrangement corral is in (see
 * [`WindowChromeKind`]), or `null` when the backend couldn't answer.
 *
 * This used to be inferred from `isDecorated()` plus a `matchMedia` probe for
 * Darwin, and this system's WebKit answers `(-webkit-touch-callout: none)` as
 * `false` — so macOS looked like a decoration-less tiling WM and drew its own
 * X over an (empty) overlay title bar. The backend knows the platform for
 * certain; ask it instead.
 *
 * `null` rather than a guessed kind: an unanswered question leaves both
 * `needsCustomChrome` and `macosOverlayTitleBar` false, so corral draws nothing
 * extra and the layout stays neutral. That's the right trade on macOS, where
 * guessing `"close-only"` puts the X over the traffic lights and drops their
 * insets (the bug this branch fixes). It is a *worse* trade on a Linux tiling
 * WM, where `"close-only"` is the true answer and `null` means no corral-drawn
 * close button at all — the WM's own bindings still close the window, and the
 * failure is logged, so it stays diagnosable rather than silent. This only
 * happens if the backend can't answer, which is the same process hosting the
 * window.
 */
export async function windowChromeKind(): Promise<WindowChromeKind | null> {
  try {
    const kind = await invoke("window_chrome");
    if (kind === "macos" || kind === "none" || kind === "close-only") {
      return kind;
    }
    console.warn(`[corral] unexpected window_chrome answer: ${String(kind)}`);
    return null;
  } catch (err) {
    console.warn("[corral] window_chrome failed", err);
    return null;
  }
}

export async function closeWindow(): Promise<void> {
  await getCurrentWindow().close();
}

/** The backend's compile-time answer to "is this macOS?" (from
 * `platform_defaults.is_macos`), set by `bootstrap()` the moment it lands so
 * `isMacPlatform()` / shortcut rendering can stop guessing from the UA. A
 * plain module variable rather than store state so a non-React, synchronous
 * caller like `SessionManager.handleKeyEvent` can read it. `null` before the
 * answer arrives (or if the backend can't answer) — `isMacPlatform()` then
 * conservatively answers false rather than falling back to a UA guess. */
let backendIsMac: boolean | null = null;

/** Record the backend's macOS answer. Called from `bootstrap()`; tests call
 * it directly to simulate a platform. */
export function setPlatformIsMac(isMac: boolean | null): void {
  backendIsMac = isMac;
}

/** The backend's macOS answer if it has landed, else `null`. */
export function platformIsMac(): boolean | null {
  return backendIsMac;
}

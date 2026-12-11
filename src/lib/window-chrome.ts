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
 * [`WindowChromeKind`]).
 *
 * This used to be inferred from `isDecorated()` plus a `matchMedia` probe for
 * Darwin, and this system's WebKit answers `(-webkit-touch-callout: none)` as
 * `false` — so macOS looked like a decoration-less tiling WM and drew its own
 * X over an (empty) overlay title bar. The backend knows the platform for
 * certain; ask it instead.
 *
 * Failing toward `"close-only"` is deliberate — a redundant button is a much
 * smaller problem than a window with no way to close it at all.
 */
export async function windowChromeKind(): Promise<WindowChromeKind> {
  try {
    const kind = await invoke("window_chrome");
    return kind === "macos" || kind === "none" ? kind : "close-only";
  } catch {
    return "close-only";
  }
}

/**
 * Whether corral should draw its own close button — the `close-only` case
 * above, including the "the check itself failed" fallback.
 */
export async function needsCustomChrome(): Promise<boolean> {
  return (await windowChromeKind()) === "close-only";
}

export async function closeWindow(): Promise<void> {
  await getCurrentWindow().close();
}

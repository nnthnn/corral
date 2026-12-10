import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * Which close affordance corral has to draw itself.
 *
 * - `"none"`: the OS drew real decorations (Linux desktops that aren't tiling
 *   WMs, Windows), so it has its own close button.
 * - `"macos"`: an overlay title bar — the system still draws the traffic
 *   lights, floating over the webview's top-left corner, so corral's own
 *   chrome just has to stay out of their way (`styles.css`'s
 *   `has-macos-overlay` rules) and nothing else.
 * - `"close-only"`: no decorations and no traffic lights (known tiling WMs —
 *   see `lib.rs`'s `should_decorate()`), so `WindowControls` draws the one
 *   button that has to exist.
 */
export type WindowChromeKind = "none" | "macos" | "close-only";

/**
 * Resolves which window chrome arrangement corral is in (see
 * [`WindowChromeKind`]).
 *
 * Failing toward `"close-only"` is deliberate — a redundant button next to
 * real OS decorations is a much smaller problem than a window with no way to
 * close it at all.
 */
export async function windowChromeKind(): Promise<WindowChromeKind> {
  let decorated: boolean;
  try {
    decorated = await getCurrentWindow().isDecorated();
  } catch {
    return "close-only";
  }
  if (decorated) return "none";
  // WebKit's Darwin UA forces *dark* mode at pixel-ratio >= 2, so
  // `prefers-color-scheme` would make this a Retina/display-scaling check,
  // not an OS check. The touch-callout feature is Darwin-only and always on.
  return typeof matchMedia === "function" &&
    matchMedia("(-webkit-touch-callout: none)").matches
    ? "macos"
    : "close-only";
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

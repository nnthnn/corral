import { useStore } from "../store";
import { toggleSetting } from "./settings";

export const MIN_DIFF_FONT_SIZE = 8;
export const MAX_DIFF_FONT_SIZE = 32;
export const DEFAULT_DIFF_FONT_SIZE = 16;

/** Steps the diff/file text size, within bounds. Shared by the global
 * shortcuts and the File tab's size buttons; kept out of the hooks module so
 * a component can use it without importing a hook's dependencies. */
export function zoomDiffFont(delta: number): void {
  const s = useStore.getState();
  const clamped = Math.min(
    MAX_DIFF_FONT_SIZE,
    Math.max(MIN_DIFF_FONT_SIZE, s.settings.diff_font_size + delta),
  );
  if (clamped === s.settings.diff_font_size) return;
  toggleSetting("diff_font_size", clamped);
}

import { DEFAULT_SETTINGS, useStore } from "../store";
import type { Settings } from "../types";
import { invoke } from "./tauri";
import { showError } from "./toasts";

export async function loadSettings(): Promise<void> {
  let settings: Settings;
  try {
    settings = await invoke("get_settings");
  } catch {
    settings = { ...DEFAULT_SETTINGS };
  }
  useStore.setState({
    settings,
    collapsedGroups: new Set(settings.collapsed_groups),
  });
}

export async function saveSettings(): Promise<void> {
  const settings = useStore.getState().settings;
  // `sidebar_width`/`changes_width` are `u32` in Rust, and serde rejects the
  // *entire* payload for one fractional value — so a stray float from a drag
  // failed every Settings save, not just the width (DEV-107). `clampWidth`
  // rounds at the source; this is the belt to that braces, so nothing else
  // that ever writes a width (a test, a future handle, a restored old value)
  // can take the whole form down with it. The `isFinite` guard covers NaN,
  // which `Math.round` passes through and JSON would send as `null`.
  const round = (w: number, fallback: number) =>
    Number.isFinite(w) ? Math.round(w) : fallback;
  await invoke("save_settings", {
    settings: {
      ...settings,
      sidebar_width: round(
        settings.sidebar_width,
        DEFAULT_SETTINGS.sidebar_width,
      ),
      changes_width: round(
        settings.changes_width,
        DEFAULT_SETTINGS.changes_width,
      ),
    },
  });
}

let settingsSaveTimer: number | null = null;

export function scheduleSettingsSave(): void {
  if (settingsSaveTimer) clearTimeout(settingsSaveTimer);
  settingsSaveTimer = window.setTimeout(() => {
    settingsSaveTimer = null;
    saveSettings().catch((err) => showError(`Settings wouldn't save: ${err}`));
  }, 500);
}

/** Cancel a pending debounced save — called after a manual Save in the
 * settings form completes, so it doesn't also fire a redundant duplicate
 * save shortly after. */
export function cancelScheduledSettingsSave(): void {
  if (settingsSaveTimer) {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
  }
}

/** Patch a single settings field and debounce-persist it — the shared
 * implementation behind every quick UI toggle (sidebar/changes-pane
 * collapse, group collapse, etc.), so they share one persistence
 * strategy instead of each hand-rolling its own. */
export function toggleSetting<K extends keyof Settings>(
  key: K,
  value: Settings[K],
): void {
  const s = useStore.getState();
  useStore.setState({ settings: { ...s.settings, [key]: value } });
  scheduleSettingsSave();
}

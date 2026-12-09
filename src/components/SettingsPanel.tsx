import { useStore } from "../store";
import {
  SettingsForm,
  setSettingsSearch,
  settingsSearchValue,
} from "./SettingsForm";

export function SettingsPanel() {
  const settingsOpen = useStore((s) => s.settingsOpen);
  // The search box isn't a setting — it's a way to find them — so a reopened
  // Settings starts from the whole form rather than the last query's filter.
  if (!settingsOpen && settingsSearchValue() !== "") setSettingsSearch("");

  return (
    <div
      id="settings-pane"
      className="tab-pane absolute inset-0"
      hidden={!settingsOpen}
    >
      {settingsOpen && <SettingsForm />}
    </div>
  );
}

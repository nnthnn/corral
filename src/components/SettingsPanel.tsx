import { useState } from "react";
import { setSettingsSearch, settingsSearchValue } from "../lib/settings-search";
import { useStore } from "../store";
import { SettingsForm } from "./SettingsForm";

export function SettingsPanel() {
  const settingsOpen = useStore((s) => s.settingsOpen);
  // A new key per open, so the form unmounts when Settings closes: every field
  // keeps its draft in local state, and the only thing that discards that
  // draft is a remount. Without it, Cancel closes the panel but the edit comes
  // back next time it opens — which reads as having saved.
  const [openCount, setOpenCount] = useState(0);
  const [wasOpen, setWasOpen] = useState(settingsOpen);
  if (settingsOpen !== wasOpen) {
    setWasOpen(settingsOpen);
    if (settingsOpen) setOpenCount((n) => n + 1);
  }
  // The search box isn't a setting — it's a way to find them — so a reopened
  // Settings starts from the whole form rather than the last query's filter.
  if (!settingsOpen && settingsSearchValue() !== "") setSettingsSearch("");

  return (
    <div
      id="settings-pane"
      className="tab-pane absolute inset-0"
      hidden={!settingsOpen}
    >
      {settingsOpen && <SettingsForm key={openCount} />}
    </div>
  );
}

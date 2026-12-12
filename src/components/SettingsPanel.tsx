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

  // The whole window is replaced while Settings is up (the three panes are
  // hidden), so this is announced as a modal dialog rather than as one more
  // region of the worktree view. Its name comes from the form's own
  // "Settings" heading, mounted inside it.
  //
  // Placement comes from `#settings-pane` in styles.css (fixed, window-sized —
  // it is a sibling of the panes in App.tsx, deliberately outside `.app`'s
  // grid), not from utilities here.
  return (
    <div
      id="settings-pane"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-heading"
      hidden={!settingsOpen}
    >
      {settingsOpen && <SettingsForm key={openCount} />}
    </div>
  );
}

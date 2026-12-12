import { useEffect, useState } from "react";

/** The Settings search box's text, shared between the header input and every
 * field on the form.
 *
 * It lives here rather than in `SettingsForm.tsx` because of Fast Refresh:
 * a file that exports a component *must* export nothing else that isn't a
 * component (Vite's react plugin gives up and does a full reload otherwise,
 * warning `"matchSetting" export is incompatible`). Module-level state and its
 * helpers are exactly the kind of export that trips it, so they moved to this
 * non-component module. */
let searchQuery = "";

const subscribers = new Set<() => void>();

/** Set or clear the query; every subscriber re-renders on the change. */
export function setSettingsSearch(next: string): void {
  searchQuery = next;
  for (const notify of subscribers) notify();
}

/** The current query, for callers that reset it on open (see
 * `SettingsPanel`). */
export function settingsSearchValue(): string {
  return searchQuery;
}

/** Subscribe a component to the query. The input and every field call this,
 * so a keystroke reaches them without ploughing through the whole form's
 * state. */
export function useSearchQuery(): string {
  const [value, setValue] = useState(searchQuery);
  useEffect(() => {
    const notify = () => setValue(searchQuery);
    subscribers.add(notify);
    return () => {
      subscribers.delete(notify);
    };
  }, []);
  return value;
}

/** Whether `haystack` matches `query`, and (when it does) the text that
 * matched, so a label can highlight it. Nothing is filtered or highlighted
 * while the query is blank. */
export function matchSetting(
  haystack: string,
  query: string,
): { shown: boolean; matched: string | null } {
  const needle = query.trim().toLowerCase();
  if (!needle) return { shown: true, matched: null };
  const at = haystack.toLowerCase().indexOf(needle);
  if (at === -1) return { shown: false, matched: null };
  return { shown: true, matched: haystack.slice(at, at + needle.length) };
}

/** One group of settings — the unit the sidebar lists and the body renders as
 * a titled card.
 *
 * This replaced two pages ("General"/"Advanced") with a tab strip. The pages
 * split the same subject across two screens by *frequency of use*, which is
 * not a property of the setting: "Power" was on the far page from "Agent" even
 * though it governs the agent, and a user looking for the GitHub row had no
 * way to guess it had been filed under Advanced. Sections group by subject, so
 * everything about the agent is in one place, and the sidebar makes the whole
 * set visible at once. */
export type SettingsSection =
  | "editor-terminal"
  | "agent"
  | "notifications"
  | "workflow"
  | "power"
  | "integrations"
  | "diagnostics";

/** The sections, in sidebar order. Paired with their labels so the nav and
 * the body can't disagree about what exists. */
export const SETTINGS_SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: "editor-terminal", label: "Editor & Terminal" },
  { id: "agent", label: "Agent" },
  { id: "notifications", label: "Notifications" },
  { id: "workflow", label: "Workflow" },
  { id: "power", label: "Power" },
  { id: "integrations", label: "Integrations" },
  { id: "diagnostics", label: "Diagnostics" },
];

/** Where each deep-link target (`AppState.settingsSection`) lives.
 * `openGithubSettings` (the header warning, the PR pane's notice) asks for
 * "github", which is the first row of Integrations.
 *
 * A lookup rather than a conditional, so there is no fallback branch: adding
 * a target to the store's `settingsSection` type without an entry here is a
 * type error at the call site, not a silent jump to the top of the page. */
const SECTION_FOR_TARGET: Record<"github", SettingsSection> = {
  github: "integrations",
};

export function settingsSectionFor(
  target: keyof typeof SECTION_FOR_TARGET,
): SettingsSection {
  return SECTION_FOR_TARGET[target];
}

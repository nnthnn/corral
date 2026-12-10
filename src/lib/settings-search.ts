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

/** The two Settings pages. "General" is what a new user adjusts in the first
 * week; "Advanced" holds the once-ever (or never) controls. */
export type SettingsPage = "general" | "advanced";

/** The page a store-addressable section lives on (`openGithubSettings` opens
 * Advanced for its GitHub section). */
export function settingsPageForSection(section: "github"): SettingsPage {
  return section === "github" ? "advanced" : "general";
}

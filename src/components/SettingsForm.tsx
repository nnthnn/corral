import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import clsx from "clsx";
import { Check, Copy, Loader2, Search, Volume2 } from "lucide-react";
import React, { type FormEvent, useEffect, useRef, useState } from "react";
import {
  FALLBACK_MONOSPACE_FONTS,
  firstUninstalledFamily,
  type MonospaceFonts,
  monospaceFonts,
} from "../lib/fonts";
import { announceLinearKeySaved } from "../lib/linear";
import { playSoundChoice, SOUND_OPTIONS } from "../lib/notifications";
import { cancelScheduledSettingsSave, saveSettings } from "../lib/settings";
import { invoke } from "../lib/tauri";
import { showError, showSuccess } from "../lib/toasts";
import { useStore } from "../store";
import type { PlatformDefaults, Settings, SoundChoice } from "../types";
import { Button } from "./Button";
import { GithubSection } from "./GithubSection";
import styles from "./SettingsForm.module.css";
import { Tooltip } from "./Tooltip";

/** The Save button's own state. There is no "saved" value: a successful save
 * is confirmed by the error line staying empty, and by closing the panel — the
 * button flashing "Saved" for a second and then flipping back added motion
 * without adding information. */
type SaveState = "idle" | "saving";

/** Settings' two pages. "General" is everything a new user adjusts in the
 * first week; "Advanced" holds the once-ever (or never) controls — integrations
 * keys, power/sleep behaviour, and the diagnostics report — so the common
 * surface stays scannable instead of ending in a pile of stragglers. */
export type SettingsPage = "general" | "advanced";

/** Which page owns a store-addressable section, so `settingsSection` requests
 * (see `openGithubSettings`) can open Settings *on the right page*. Kept here,
 * next to the two `<fieldset>`s, so adding a section to a page can't leave the
 * deep link pointing at the other one. */
export function settingsPageForSection(
  section: NonNullable<ReturnType<typeof useStore.getState>["settingsSection"]>,
): SettingsPage {
  return section === "github" ? "advanced" : "general";
}

/** The pages' tab labels, in order. */
const SETTINGS_PAGES: { id: SettingsPage; label: string }[] = [
  { id: "general", label: "General" },
  { id: "advanced", label: "Advanced" },
];

/** The Diagnostics group: an action plus its explanation, not a setting, so
 * it isn't a `SettingsField` — but search still has to be able to hide it
 * with its heading, which means it carries the same `data-field` marker every
 * field does. */
function DiagnosticsGroup({ children }: { children: React.ReactNode }) {
  const query = useSearchQuery();
  const visible = matchSetting(DIAGNOSTICS_KEYWORDS, query).shown;
  return (
    <div
      className={styles.diagnostics}
      data-field="diagnostics"
      hidden={!visible}
    >
      {children}
    </div>
  );
}

/** What the diagnostics group answers to in search. */
const DIAGNOSTICS_KEYWORDS = "diagnostics copy doctor log report bug";

/** Section headings that group the fields inside a column.
 *
 * Search hides a heading along with its group, so typing "harness" doesn't
 * leave "Power" / "Linear" / "Diagnostics" stacked over empty columns. The
 * measurement is done by the form after the fields have re-filtered (their
 * visibility depends on the shared query) and passed down, rather than each
 * heading guessing from its own neighbours — it's the form that knows when a
 * render has settled. */
function GroupHeading({
  heading,
  hidden,
  children,
}: {
  heading: string;
  hidden: boolean;
  children: React.ReactNode;
}) {
  return (
    <h3
      className={styles.columnHeading}
      data-group-heading={heading}
      hidden={hidden}
    >
      {children}
    </h3>
  );
}

/** `draft` restricted to the keys `keys` lists, in their order. The settings
 * blob is written whole, so a form draft that carried extra keys would persist
 * fields the stored blob never had — which is both a diff on open and a silent
 * change to what's written. */
function pickKnown(draft: Settings, keys: (keyof Settings)[]): Settings {
  return Object.fromEntries(
    keys.map((key) => [key, draft[key]]),
  ) as unknown as Settings;
}

/** The terminal command as the field shows it. The backend stores macOS's
 * `open` as a bare command, but "open" reads as a verb, so the field says
 * "Terminal". Paired with `storedTerminal`, so the two can't drift — a one-way
 * rename here makes every open of Settings look like an unsaved edit. */
const SHOWN_OPEN = "Terminal";

function shownTerminal(command: string): string {
  return command === "open" ? SHOWN_OPEN : command;
}

function storedTerminal(shown: string): string {
  return shown === SHOWN_OPEN ? "open" : shown;
}

/** One setting and everything that belongs to it: label, control, hints.
 *
 * Search is why this is a component. A hit must show the *whole* group (the
 * label and the hint copy that explains the control), and showing it must
 * leave the control editable — so the group is a `<fieldset>` whose
 * `<legend>` is the label. That also gives each control a real accessible
 * name from a heading, which a bare `<label>` around an input wrapped in
 * another `<label>` (the checkbox rows) never did.
 *
 * `keywords` are the words a user is likely to search for that the label
 * doesn't contain ("sleep" for the caffeinate toggle, "token" for the Linear
 * key). Matching is case-insensitive substring; an empty query shows
 * everything. */
function SettingsField({
  label,
  keywords,
  hidden,
  group,
  children,
}: {
  label: string;
  keywords?: string;
  /** The section heading this field sits under, so the form can hide a
   * heading whose fields all filtered out. */
  group: string;
  /** The page this field belongs to is not showing. Search can force it
   * visible, which is why it isn't simply the caller's `hidden`. */
  hidden?: boolean;
  children: React.ReactNode;
}) {
  const query = useSearchQuery();
  const searching = query.trim() !== "";
  // While searching, the page choice is ignored: a hit on the other page must
  // be visible, so `hidden` only applies when there is no query.
  const visible =
    (!hidden || searching) &&
    matchSetting(`${label} ${keywords ?? ""}`, query).shown;
  // A `<fieldset>` whose legend is the searchable group; the controls inside
  // take their accessible name from a hidden text node, so `getByLabelText`
  // keeps working the way it did with the plain rows.
  return (
    <fieldset className={styles.field} data-field={group} hidden={!visible}>
      <legend className={styles.fieldLabel}>{renderMatch(label, query)}</legend>
      {/* Named the way the plain rows were (`getByLabelText("Harness")`): a
          `<label>` own-visibility container mixing the real inputs with a
          `<select>`/`textarea`. The visible legend above is the searchable
          group name; this is the control's accessible name. */}
      {wrapControl(label, children)}
    </fieldset>
  );
}

/** Whether `haystack` matches `query`, and (when it does) the range of the
 * query inside `haystack`, so the legend can highlight it. `null` while there
 * is no query: nothing is highlighted and everything shows. */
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

/** Search text shared between the header input and every `SettingsField`.
 * Kept outside React state so a keystroke doesn't have to plough through the
 * whole form's state to reach the fields; the input and the fields each
 * subscribe with `useSearchQuery`. */
let searchQuery = "";
const searchSubscribers = new Set<() => void>();

export function setSettingsSearch(next: string): void {
  setSearchQuery(next);
}

/** The current query, for callers that reset it on open (see
 * `SettingsPanel`). */
export function settingsSearchValue(): string {
  return searchQuery;
}

function setSearchQuery(next: string) {
  searchQuery = next;
  for (const notify of searchSubscribers) notify();
}

/** The hidden text that names the control. A `<span>` rather than a `<label>`:
 * a label's text content would become the fieldset legend's too (label text
 * composes up through a fieldset's own label), so `getByLabelText("Harness")`
 * would see "Harness Harness" and a click on the visible legend would focus
 * the first inner input instead of meaning "this group". */
/** The label's control gets its accessible name from a hidden `<span>` plus
 * `aria-labelledby` on the element itself. Not a surrounding `<label>` with
 * the name inside it: a fieldset contributes its legend to the accessible
 * name of *every* labelled control it contains, so the composed name would be
 * "Harness Harness" (the plain rows had no legend and this didn't show). */
function wrapControl(
  label: string,
  children: React.ReactNode,
): React.ReactNode {
  const name = `settings-field-${label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
  // The children are a range (a control, then a datalist or hint paragraphs),
  // so pick the first *focusable* one and name that — cloning the fragment
  // would drop the attribute entirely.
  const kids = React.Children.toArray(children);
  const first = kids.findIndex(
    (child) =>
      React.isValidElement(child) &&
      typeof (child as React.ReactElement<{ type?: string }>).type ===
        "string" &&
      ["input", "select", "textarea"].includes(
        (child as React.ReactElement<{ type?: string }>).type as string,
      ),
  );
  return (
    <>
      <span id={name} className={styles.visuallyHidden}>
        {label}
      </span>
      {kids.map((child, index) =>
        index === first
          ? React.cloneElement(
              child as React.ReactElement<Record<string, unknown>>,
              { "aria-labelledby": name },
            )
          : child,
      )}
    </>
  );
}

/** `label` with the query's first hit wrapped in `<mark>`. */
function renderMatch(label: string, query: string): React.ReactNode {
  const { matched } = matchSetting(label, query);
  if (!matched) return label;
  const at = label.toLowerCase().indexOf(matched.toLowerCase());
  return (
    <>
      {label.slice(0, at)}
      <mark>{label.slice(at, at + matched.length)}</mark>
      {label.slice(at + matched.length)}
    </>
  );
}

/** Whether any rendered setting field survived the current query — the field
 * components' own filter, answered once for the whole form (the "no matches"
 * note lives outside any single field). */
function hasMatchingField(): boolean {
  return [...document.querySelectorAll<HTMLElement>("[data-field]")].some(
    (el) => !el.hidden,
  );
}

/** Groups whose every field is currently hidden. */
function emptyGroups(): string[] {
  const fields = [...document.querySelectorAll<HTMLElement>("[data-field]")];
  const visible = new Set(
    fields.filter((el) => !el.hidden).map((el) => el.dataset.field),
  );
  const groups = new Set(fields.map((el) => el.dataset.field ?? ""));
  return [...groups].filter((group) => !visible.has(group));
}

export function useSearchQuery(): string {
  const [value, setValue] = useState(searchQuery);
  useEffect(() => {
    const notify = () => setValue(searchQuery);
    searchSubscribers.add(notify);
    return () => {
      searchSubscribers.delete(notify);
    };
  }, []);
  return value;
}

export function SettingsForm() {
  const initial = useStore.getState().settings;
  // `openGithubSettings` (and anything else that deep-links a section) asks
  // for a page through `settingsSection`; the first render honours it, so the
  // requested page is the one that paints. The section's own component clears
  // the store entry once it has scrolled.
  const [page, setPage] = useState<SettingsPage>(() => {
    const section = useStore.getState().settingsSection;
    return section ? settingsPageForSection(section) : "general";
  });
  const [editorCommand, setEditorCommand] = useState(initial.editor_command);
  const [notificationsEnabled, setNotificationsEnabled] = useState(
    initial.notifications_enabled,
  );
  const [fontSize, setFontSize] = useState(String(initial.terminal_font_size));
  const [fontFamily, setFontFamily] = useState(initial.terminal_font_family);
  // Installed monospaced families, fetched once per mount (the backend caches
  // the actual scan). Starts as the fallback list so the picker is usable
  // immediately and in tests.
  const [terminalFonts, setTerminalFonts] = useState<MonospaceFonts>({
    families: FALLBACK_MONOSPACE_FONTS,
    enumerated: false,
  });
  // The backend's platform defaults for the two command fields. A blank field
  // must persist *these* (macOS: `zed`/`open`), not a hardcoded Linux value —
  // the backend's `Settings::default()` seeds the same pair, so saving the
  // default verbatim round-trips instead of silently pinning `ghostty` on a
  // Mac. Starts `null` and falls back to the loaded settings' own values, so a
  // slow/mocked backend can't make the field look empty.
  const [platformDefaults, setPlatformDefaults] =
    useState<PlatformDefaults | null>(null);
  const [diffFontSize, setDiffFontSize] = useState(
    String(initial.diff_font_size),
  );
  const [worktreesRoot, setWorktreesRoot] = useState(initial.worktrees_root);
  // The field shows the app's name ("Terminal"); the store holds the command
  // (`open`). Holding the *shown* form in state and mapping back on save is
  // what keeps opening Settings with `open` selected from looking edited.
  const [terminalCommand, setTerminalCommand] = useState(
    shownTerminal(initial.terminal_command),
  );
  const [claudeExecutablePath, setClaudeExecutablePath] = useState(
    initial.claude_executable_path,
  );
  const [harness, setHarness] = useState<Settings["harness"]>(initial.harness);
  const [opencodeExecutablePath, setOpencodeExecutablePath] = useState(
    initial.opencode_executable_path,
  );
  const [opencode2ExecutablePath, setOpencode2ExecutablePath] = useState(
    initial.opencode2_executable_path,
  );
  const [piExecutablePath, setPiExecutablePath] = useState(
    initial.pi_executable_path,
  );
  // The webview never receives the stored key (`Settings.linear_api_key` is
  // always blank here), so this starts empty regardless; `hasStoredLinearKey`
  // is the gating signal. A typed value only overwrites the stored key on
  // Save — blanking the field means "keep it", and removal is its own button.
  const [linearApiKey, setLinearApiKey] = useState("");
  const [hasStoredLinearKey, setHasStoredLinearKey] = useState(
    initial.linear_api_key_set ?? false,
  );
  // Where the key actually lives ("owner-only file in corral's config
  // directory"). Asked of the backend rather than hard-coded, so the hint
  // can't drift from storage.
  const [linearKeyStorage, setLinearKeyStorage] = useState<string | null>(null);
  // A key left in the pre-upgrade OS keychain, which this build can't read.
  // Dismissal is per open (the panel unmounts the form), not persisted: a
  // user who still can't search Linear sees the hint again. That's the point —
  // it's the only explanation for Linear quietly 401-ing.
  const [keychainWarning, setKeychainWarning] = useState(false);
  const [extraInstructions, setExtraInstructions] = useState(
    initial.extra_instructions,
  );
  const [skipPermissions, setSkipPermissions] = useState(
    initial.skip_permissions,
  );
  // `!== false`: an older backend that doesn't send this field should read as
  // enabled (the pre-setting behavior), matching `auto_setup`'s handling.
  const [browserEnabled, setBrowserEnabled] = useState(
    initial.browser_enabled !== false,
  );
  const [coAuthorTrailer, setCoAuthorTrailer] = useState(
    initial.co_author_trailer,
  );
  const [soundEnabled, setSoundEnabled] = useState(initial.sound_enabled);
  const [soundChoice, setSoundChoice] = useState<SoundChoice>(
    initial.sound_choice,
  );
  const [scrollbackKb, setScrollbackKb] = useState(
    String(initial.scrollback_kb),
  );
  const [deleteBranchDefault, setDeleteBranchDefault] = useState(
    initial.delete_branch_default,
  );
  const [caffeinateEnabled, setCaffeinateEnabled] = useState(
    initial.caffeinate_enabled,
  );
  const [idleTimeoutEnabled, setIdleTimeoutEnabled] = useState(
    initial.idle_timeout_enabled,
  );
  const [idleTimeoutMinutes, setIdleTimeoutMinutes] = useState(
    String(initial.idle_timeout_minutes),
  );
  // Re-render on every search keystroke: each field subscribes to the shared
  // query itself, but the "no matches" note and the panels' visibility are
  // decisions for the form as a whole.
  const searchNow = useSearchQuery();
  /** While searching, the current page is ignored and matching fields from
   * both pages show, so a hit on Advanced isn't silently invisible. */
  const searching = searchNow.trim() !== "";
  const [error, setError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  /** Guards a double-save: the button disables itself, but the shortcut and a
   * fast second Enter don't. A ref, not `saveState`, because the guard has to
   * be true the instant a save starts, not one render later. */
  /** What's persisted, for the unsaved-changes indicator. Seeded from the store
   * on mount and advanced after each successful save — not read live from the
   * store, or a save's own optimistic `setState` would clear the marker before
   * the write had a chance to fail. */
  const [savedSettings, setSavedSettings] = useState(initial);
  const savingRef = useRef(false);
  // `noMatches` reads the DOM, so it must be measured *after* the fields have
  // re-filtered — a value computed during render is one keystroke behind.
  // `noMatches` and `hiddenGroups` read the DOM, so they are measured after
  // the fields have re-filtered. Every query change runs the fields' effect
  // first (they're mounted deeper), so the measurement here sees the new
  // visibility.
  const [noMatches, setNoMatches] = useState(false);
  const [hiddenGroups, setHiddenGroups] = useState<string[]>([]);
  useEffect(() => {
    if (searchNow.trim() === "") {
      setNoMatches(false);
      setHiddenGroups([]);
      return;
    }
    setNoMatches(hasMatchingField() === false);
    setHiddenGroups(emptyGroups());
  }, [searchNow]);
  const [diagState, setDiagState] = useState<"idle" | "copying" | "copied">(
    "idle",
  );

  useEffect(() => {
    // The migration off the OS keychain left nothing to read, so a key stored
    // there by an older build can't be recovered by reading it back. Say so
    // rather than leaving the user with a Linear button that stops working and
    // no explanation. Best-effort: a failed probe just omits the hint.
    invoke("linear_key_storage")
      .then(setLinearKeyStorage)
      .catch(() => setLinearKeyStorage(null));
    invoke<"linear_key_in_system_keychain">("linear_key_in_system_keychain")
      .then(setKeychainWarning)
      .catch(() => setKeychainWarning(false));
  }, []);

  /** Leave Settings without saving. The form is a draft (nothing writes to
   * the store until Save), so closing must throw the draft away — otherwise
   * the edit sits in this component's state and reappears the next time the
   * panel opens, which reads as a silent save. Unmounting the form on close
   * (`SettingsPanel`) is what actually drops the state; this only *also*
   * handles Cancel, which closes from inside the form and doesn't remount
   * anything itself. */
  function closeWithoutSaving() {
    useStore.setState({ settingsOpen: false });
  }

  /** Hide the "re-enter your key" hint for this open of Settings. Not
   * persisted: a user who still can't search Linear should see the reason
   * again next time, since it's the only explanation for Linear 401-ing. */
  function dismissKeychainWarning() {
    setKeychainWarning(false);
  }

  /** Delete the stored Linear API key. Separate from Save because a blank key
   * field has to mean "unchanged" (the field is blank whenever a key is
   * merely stored), so removal can't be inferred from the form. */
  async function removeLinearKey() {
    try {
      await invoke("linear_clear_api_key");
      setHasStoredLinearKey(false);
      setLinearApiKey("");
      useStore.setState((s) => ({
        settings: { ...s.settings, linear_api_key_set: false },
      }));
      announceLinearKeySaved();
      showSuccess("Linear API key removed.");
    } catch (err) {
      showError(`Couldn't remove the Linear API key: ${err}`);
    }
  }

  /** Gather the diagnostics blob (same snapshot as `corral doctor`, plus the
   * app's log tail) and put it on the clipboard, ready to paste into an
   * issue. Deliberately not part of the settings form: it's an action, not a
   * preference, and it doesn't need saving. */
  async function copyDiagnostics() {
    setDiagState("copying");
    try {
      const text = await invoke("copy_diagnostics");
      await writeText(text);
      setDiagState("copied");
    } catch (err) {
      setError(String(err));
      setDiagState("idle");
    }
    setTimeout(() => setDiagState("idle"), 2000);
  }

  // A reopen must not inherit the previous open's filter.
  useEffect(() => () => setSearchQuery(""), []);

  useEffect(() => {
    let cancelled = false;
    monospaceFonts().then((fonts) => {
      if (!cancelled) setTerminalFonts(fonts);
    });
    // Advisory only: if the backend can't answer, the save path falls back to
    // whatever is already in the field, so nothing is lost.
    invoke("platform_defaults")
      .then((defaults) => {
        if (!cancelled) setPlatformDefaults(defaults);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Only warn when the list really came from this machine's scan — with the
  // fallback list we have no idea what's installed, so claiming anything is
  // missing would be wrong.
  const missingFont = terminalFonts.enumerated
    ? firstUninstalledFamily(fontFamily, terminalFonts.families)
    : null;
  const defaultTerminal = platformDefaults?.terminal_command ?? "ghostty";

  /** The command the app would run if this field were left blank: the stored
   * value, else the platform default, else the built-in one. A blank field
   * keeps this instead of writing `""` into settings, which would make the
   * "Zed"/"Shell" buttons spawn nothing. */
  function usedEditorCommand(): string {
    return (
      savedSettings.editor_command ||
      platformDefaults?.editor_command ||
      "zeditor"
    );
  }

  /** The terminal's, in the field's spelling. */
  function usedTerminalCommand(): string {
    return (
      storedTerminal(savedSettings.terminal_command) ||
      platformDefaults?.terminal_command ||
      "ghostty"
    );
  }

  /** The settings blob this form would save right now, built from the live
   * field state. The one definition of "what would be saved", shared by the
   * write and by the unsaved-changes check below — so "changed" can never
   * disagree with what Save actually stores. */
  function draftSettings(): Settings {
    // `settings` travels whole, so the draft is the stored blob with the form's
    // edits applied — never a superset of it. Missing keys stay missing (an
    // older backend's blob gains nothing just by opening Settings).
    const keys = Object.keys(
      useStore.getState().settings,
    ) as (keyof Settings)[];
    return pickKnown(draftFields(), keys);
  }

  /** Unfiltered draft: what the form would write for every field it owns. */
  function draftFields(): Settings {
    // The stored value, not the live store: the draft is compared against it
    // to decide "unsaved".
    const current = useStore.getState().settings;
    const parsedScrollbackKb = Number(scrollbackKb);
    const parsedDiffFontSize = Number(diffFontSize);
    const parsedIdleTimeoutMinutes = Number(idleTimeoutMinutes);
    return {
      ...current,
      // Saved as typed. A blank command falls back to the stored value (then
      // the platform default, then the built-in), so a `settings.json` edited
      // to `""` is repaired on Save without a stored blank reading as an edit.
      // Trimming here would make a stored value with padding look unsaved.
      editor_command: editorCommand || usedEditorCommand(),
      notifications_enabled: notificationsEnabled,
      extra_instructions: extraInstructions,
      skip_permissions: skipPermissions,
      browser_enabled: browserEnabled,
      co_author_trailer: coAuthorTrailer,
      sound_enabled: soundEnabled,
      sound_choice: soundChoice,
      scrollback_kb:
        Number.isFinite(parsedScrollbackKb) && parsedScrollbackKb >= 64
          ? Math.round(parsedScrollbackKb)
          : current.scrollback_kb,
      diff_font_size:
        Number.isFinite(parsedDiffFontSize) &&
        parsedDiffFontSize >= 8 &&
        parsedDiffFontSize <= 32
          ? Math.round(parsedDiffFontSize)
          : current.diff_font_size,
      delete_branch_default: deleteBranchDefault,
      caffeinate_enabled: caffeinateEnabled,
      worktrees_root: worktreesRoot,
      terminal_command: storedTerminal(
        terminalCommand || usedTerminalCommand(),
      ),
      idle_timeout_enabled: idleTimeoutEnabled,
      idle_timeout_minutes:
        Number.isFinite(parsedIdleTimeoutMinutes) &&
        parsedIdleTimeoutMinutes >= 1
          ? Math.round(parsedIdleTimeoutMinutes)
          : current.idle_timeout_minutes,
      claude_executable_path: claudeExecutablePath,
      harness,
      opencode_executable_path: opencodeExecutablePath,
      opencode2_executable_path: opencode2ExecutablePath,
      pi_executable_path: piExecutablePath,
      // Never set here: the credential doesn't travel with the settings blob
      // (`#[serde(skip)]` on both sides). A typed key goes through its own
      // `linear_set_api_key` call in `save`; removal is
      // `linear_clear_api_key`.
      linear_api_key: "",
      linear_api_key_set: hasStoredLinearKey || linearApiKey.trim() !== "",
    };
  }

  /** Save the form. Called from the submit button, Enter in a field, and
   * Ctrl/Cmd+S — so it takes the event optionally rather than requiring one. */
  async function save(e?: FormEvent | KeyboardEvent) {
    // Fields can be required and not on screen (the other page, or filtered
    // out by search), and a native validation bubble would then focus an
    // invisible control instead of saving. The values are validated below and
    // clamped on the way in anyway, so opt out and report in place.
    e?.preventDefault();
    if (savingRef.current) return;
    savingRef.current = true;
    setSaveState("saving");
    const trimmedWorktreesRoot = worktreesRoot.trim();
    if (
      trimmedWorktreesRoot !== "" &&
      !(
        trimmedWorktreesRoot.startsWith("/") ||
        trimmedWorktreesRoot.startsWith("~")
      )
    ) {
      setError("Worktrees root must be an absolute path or start with ~");
      savingRef.current = false;
      setSaveState("idle");
      return;
    }
    const s = useStore.getState();
    const parsedFontSize = Number(fontSize);

    // Routed through SessionManager (not written into `settings` directly)
    // so it clamps/applies consistently with Ctrl/Cmd +/-/0 (font size) and
    // takes effect on already-open terminals immediately.
    if (Number.isFinite(parsedFontSize) && parsedFontSize > 0) {
      s.sessionMgr?.setFontSize(parsedFontSize);
    }
    s.sessionMgr?.setFontFamily(fontFamily);

    // Re-read after the sessionMgr calls above: setFontSize/setFontFamily
    // synchronously update the store (via onFontSizeChange/onFontFamilyChange
    // in TerminalHost.tsx) when they detect a change, so `s.settings` captured
    // before those calls is stale. Spreading from a fresh read here ensures
    // we don't clobber the font values they just applied.
    // Fall back to the loaded value (not a hardcoded string) so a failed
    // `platform_defaults` fetch can never blank out a real setting. If the
    // stored value is *also* blank, save the platform default so a
    // hand-edited `settings.json` with "" gets repaired on the next Save
    // instead of persisting an empty command.
    const typedLinearKey = linearApiKey.trim();
    const updated = draftSettings();
    try {
      // The key first, so a failed write reports before the (unrelated)
      // settings blob is persisted — and so `linear_api_key_set` only claims
      // true once the secret really landed.
      if (typedLinearKey) {
        await invoke("linear_set_api_key", { key: typedLinearKey });
        setHasStoredLinearKey(true);
      }
      useStore.setState({ settings: updated });
      await saveSettings();
      // The indicator compares against what's persisted; adopt it only once
      // the write landed, so a failed save stays marked as unsaved.
      setSavedSettings(updated);
      cancelScheduledSettingsSave();
      // A replaced key invalidates any ticket list already on screen.
      if (typedLinearKey) announceLinearKeySaved();
      // The typed key is in the backend's own file; don't keep it in component
      // state any longer than necessary.
      setLinearApiKey("");
      setError(null);
      setSaveState("idle");
      savingRef.current = false;
    } catch (err) {
      setError(String(err));
      setSaveState("idle");
      savingRef.current = false;
    }
  }

  // "Unsaved changes" is derived, not a flag set by every onChange: the form
  // already knows the exact blob it would write (`draftSettings`), so a change
  // is anything that differs from what is stored — including one made and then
  // undone. Compared field-by-field rather than by JSON.stringify so key order
  // in the store can't fake a diff.
  // A blank command is not an edit: it means "keep running what's stored", so
  // its save-time fallback must not count. Every other field is compared as
  // written.
  const draft = draftSettings();
  const keepsStoredWhenBlank = ["editor_command", "terminal_command"];
  const dirty = Object.keys(draft).some(
    (key) =>
      draft[key as keyof Settings] !== savedSettings[key as keyof Settings] &&
      !(
        keepsStoredWhenBlank.includes(key) &&
        (key === "editor_command"
          ? editorCommand === ""
          : terminalCommand === "")
      ),
  );

  // Ctrl/Cmd+S saves from anywhere in Settings, including while a field has
  // focus — which is the shortcut's whole point. Capture phase on `window` so
  // it beats the webview's own save-page handling.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      void save();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // `save` closes over every field's state, so this re-binds on each render
    // rather than capturing a stale draft.
  });

  // The window can be refocused straight into Settings (a WM keybind, or the
  // app relaunching with it open), and `useSuspendHoverOnBlur` leaves the
  // whole document `pointer-events: none` until the mouse moves — which
  // would make the header's search field unclickable. The header is exempted
  // in styles.css; focusing the field on mount is the keyboard half of the
  // same fix, so `Ctrl/Cmd+F` and typing work without a mouse.
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  return (
    <form
      onSubmit={(e) => {
        void save(e);
      }}
      className={styles.form}
      noValidate
    >
      <div className="settings-header">
        <div
          className={clsx(
            "settings-title-row flex items-center gap-3",
            styles.titleRow,
          )}
        >
          <h2>Settings</h2>
          <div
            className={styles.pageTabs}
            role="tablist"
            aria-label="Settings pages"
          >
            {SETTINGS_PAGES.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={page === id}
                aria-controls="settings-page-panel"
                className={clsx("tab", styles.pageTab, page === id && "active")}
                onClick={() => setPage(id)}
              >
                {label}
              </button>
            ))}
          </div>
          {/* A `<search>` landmark, not a `<label>`: `#settings-pane label`
              is a flex-column stack with a muted caption above the control,
              which is right for form rows and wrong for a one-line search —
              it wrapped the magnifier above a full-width input. The input
              gets its name from `aria-label` instead. */}
          <search className={styles.search}>
            <Search size={14} className={styles.searchIcon} aria-hidden />
            <input
              ref={searchRef}
              type="search"
              className="settings-search-input"
              placeholder="Search settings"
              value={searchNow}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search settings"
            />
          </search>
          {/* An ordinary flex item in the right-hand group, before Cancel and
              Save: the marker is inside the same `ml-auto` group as the
              buttons, so growing it never moves them — the group grows
              leftwards. (A separately positioned overlay measured against the
              header would land on top of them.) */}
          {dirty && saveState !== "saving" && (
            <span className={styles.unsaved}>Unsaved changes</span>
          )}
          <Button variant="ghost" onClick={closeWithoutSaving}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            className={styles.saveBtn}
            disabled={saveState === "saving"}
          >
            {saveState === "saving" && (
              <Loader2 size={14} className="animate-spin" />
            )}
            {saveState === "saving" ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
      <div className={styles.body}>
        <fieldset
          id="settings-page-panel"
          className={styles.page}
          role="tabpanel"
          aria-label="General settings"
          hidden={!searching && page !== "general"}
        >
          <div className={styles.columns}>
            <div className={styles.column}>
              <GroupHeading
                heading="editor-terminal"
                hidden={hiddenGroups.includes("editor-terminal")}
              >
                Editor &amp; Terminal
              </GroupHeading>
              <SettingsField
                label="Editor command"
                group="editor-terminal"
                hidden={page !== "general"}
              >
                <input
                  list="editor-command-list"
                  placeholder={platformDefaults?.editor_command ?? "zeditor"}
                  required
                  value={editorCommand}
                  onChange={(e) => setEditorCommand(e.target.value)}
                />
                <datalist id="editor-command-list">
                  <option value="zed" />
                  <option value="zeditor" />
                </datalist>
                <p className="hint">
                  Run by the "Zed" button (<code>zed</code> vs{" "}
                  <code>zeditor</code>, depending on your install).
                </p>
              </SettingsField>
              <SettingsField
                label="Terminal command"
                group="editor-terminal"
                hidden={page !== "general"}
              >
                <input
                  list="terminal-command-list"
                  placeholder={
                    defaultTerminal === "open" ? "Terminal" : defaultTerminal
                  }
                  required
                  value={terminalCommand}
                  onChange={(e) => setTerminalCommand(e.target.value)}
                />
                <datalist id="terminal-command-list">
                  {platformDefaults?.terminal_presets.map((preset) => (
                    <option key={preset} value={preset} />
                  ))}
                </datalist>
                <p className="hint">
                  The Shell button opens the worktree in this terminal. Choose
                  an installed app or enter a custom executable path.
                </p>
              </SettingsField>
              <SettingsField
                label="Worktrees root"
                group="editor-terminal"
                hidden={page !== "general"}
              >
                <input
                  placeholder="~/corral"
                  value={worktreesRoot}
                  onChange={(e) => setWorktreesRoot(e.target.value)}
                />
                <p className="hint">
                  Where new worktrees are created (blank = ~/corral). Existing
                  worktrees elsewhere won't move — point this at them to keep
                  using them.
                </p>
              </SettingsField>
              <SettingsField
                label="Terminal font size"
                group="editor-terminal"
                hidden={page !== "general"}
              >
                <input
                  type="number"
                  min={8}
                  max={32}
                  step={1}
                  required
                  value={fontSize}
                  onChange={(e) => setFontSize(e.target.value)}
                />
                <p className="hint">
                  Also adjustable per-session with <code>Ctrl/Cmd +</code>,{" "}
                  <code>Ctrl/Cmd -</code>, and <code>Ctrl/Cmd 0</code>.
                </p>
              </SettingsField>
              <SettingsField
                label="Diff font size"
                group="editor-terminal"
                hidden={page !== "general"}
              >
                <input
                  type="number"
                  min={8}
                  max={32}
                  step={1}
                  required
                  value={diffFontSize}
                  onChange={(e) => setDiffFontSize(e.target.value)}
                />
                <p className="hint">
                  Changes pane diff text size. <code>Ctrl/Cmd +</code>,{" "}
                  <code>Ctrl/Cmd -</code>, and <code>Ctrl/Cmd 0</code> while a
                  diff is open.
                </p>
              </SettingsField>

              {/* The column is balanced by height, not by topic: "Agent" held
                every leftover toggle at the bottom and ran twice as long as
                the other two, which is what made the lower half read as a
                pile rather than three columns. Harness/session settings stay
                in "Agent"; the workflow toggles live here, where their shorter
                rows balance the long hints above them. */}
              <GroupHeading
                heading="workflow"
                hidden={hiddenGroups.includes("workflow")}
              >
                Workflow
              </GroupHeading>
              <SettingsField
                group="workflow"
                label="Commit trailer"
                keywords="coauthor co-authored by commits"
              >
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={coAuthorTrailer}
                    onChange={(e) => setCoAuthorTrailer(e.target.checked)}
                  />
                  <span className="min-w-0">
                    Add "Co-Authored-By: Corral" to commits the agent creates
                  </span>
                </label>
                <p className="hint">
                  Instructs fresh sessions to include the trailer. Doesn't apply
                  retroactively.
                </p>
              </SettingsField>
              <SettingsField
                group="workflow"
                label="Permission prompts"
                keywords="skip permissions trusted bypass auto"
              >
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={skipPermissions}
                    disabled={harness !== "claude" && harness !== "opencode2"}
                    onChange={(e) => setSkipPermissions(e.target.checked)}
                  />
                  <span className="min-w-0">Skip permission prompts</span>
                </label>
                <p className="warn">
                  Bypasses permission prompts — Claude Code{" "}
                  <code>--dangerously-skip-permissions</code>, OpenCode v2{" "}
                  <code>--auto</code>. Trusted worktrees only, new sessions
                  only.
                  {harness === "opencode" && (
                    <>
                      {" "}
                      OpenCode v1 (legacy) has no equivalent flag, so this has
                      no effect while that harness is selected.
                    </>
                  )}
                  {harness === "pi" && (
                    <>
                      {" "}
                      Pi has no built-in permission prompts, so this has no
                      effect while that harness is selected.
                    </>
                  )}
                </p>
              </SettingsField>
              <SettingsField
                group="workflow"
                label="Branch deletion"
                keywords="remove delete branch cleanup worktree"
              >
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={deleteBranchDefault}
                    onChange={(e) => setDeleteBranchDefault(e.target.checked)}
                  />
                  <span className="min-w-0">
                    Tick "Also delete branch" by default when removing a
                    worktree
                  </span>
                </label>
              </SettingsField>
            </div>
            <div className={styles.column}>
              <GroupHeading
                heading="agent"
                hidden={hiddenGroups.includes("agent")}
              >
                Agent
              </GroupHeading>
              <SettingsField
                label="Harness"
                group="agent"
                hidden={page !== "general"}
              >
                <select
                  value={harness}
                  onChange={(e) =>
                    setHarness(e.target.value as Settings["harness"])
                  }
                >
                  <option value="claude">Claude Code</option>
                  <option value="opencode2">OpenCode v2</option>
                  {/* OpenCode v1 is retired — no longer offered for new
                        selections. It stays in the list only while it's the
                        current value, so an existing selection renders instead of
                        the <select> falling back to blank; the backend still
                        spawns it (Harness::Opencode) for those settings. */}
                  {harness === "opencode" && (
                    <option value="opencode">OpenCode v1 (legacy)</option>
                  )}
                  <option value="pi">Pi</option>
                </select>
                <p className="hint">
                  Which harness new sessions launch with. Applies to new
                  sessions only.
                </p>
              </SettingsField>
              {harness === "claude" && (
                <SettingsField
                  group="agent"
                  label="Claude Code executable"
                  keywords="claude path binary"
                  hidden={page !== "general"}
                >
                  <input
                    placeholder="claude"
                    value={claudeExecutablePath}
                    onChange={(e) => setClaudeExecutablePath(e.target.value)}
                  />
                  <p className="hint">
                    Path or command; blank uses <code>claude</code> from{" "}
                    <code>PATH</code>. Point at a custom build if needed. New
                    sessions only.
                  </p>
                </SettingsField>
              )}
              {harness === "opencode2" && (
                <SettingsField
                  group="agent"
                  label="OpenCode v2 executable"
                  keywords="opencode path binary"
                  hidden={page !== "general"}
                >
                  <input
                    placeholder="opencode"
                    value={opencode2ExecutablePath}
                    onChange={(e) => setOpencode2ExecutablePath(e.target.value)}
                  />
                  <p className="hint">
                    Path or command; blank uses <code>opencode</code> from{" "}
                    <code>PATH</code>. New sessions only.
                  </p>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={browserEnabled}
                      onChange={(e) => setBrowserEnabled(e.target.checked)}
                    />
                    <span className="min-w-0">
                      Attach corral's embedded browser (OpenCode browser tools)
                    </span>
                  </label>
                  <p className="hint">
                    Lets the agent drive a corral-owned browser window via
                    OpenCode's <code>browser.*</code> tools. Turning this off
                    leaves those tools unavailable and starts nothing extra. New
                    sessions only.
                  </p>
                </SettingsField>
              )}
              {harness === "opencode" && (
                <SettingsField
                  group="agent"
                  label="OpenCode v1 executable"
                  keywords="opencode legacy path binary"
                  hidden={page !== "general"}
                >
                  <input
                    placeholder="opencode"
                    value={opencodeExecutablePath}
                    onChange={(e) => setOpencodeExecutablePath(e.target.value)}
                  />
                  <p className="hint">
                    Path or command; blank uses <code>opencode</code> from{" "}
                    <code>PATH</code>. OpenCode v1 (legacy) is no longer shipped
                    — current <code>opencode</code> is v2, so point this at a v1
                    binary. New sessions only.
                  </p>
                </SettingsField>
              )}
              {harness === "pi" && (
                <SettingsField
                  group="agent"
                  label="Pi executable"
                  keywords="pi path binary"
                  hidden={page !== "general"}
                >
                  <input
                    placeholder="pi"
                    value={piExecutablePath}
                    onChange={(e) => setPiExecutablePath(e.target.value)}
                  />
                  <p className="hint">
                    Path or command; blank uses <code>pi</code> from{" "}
                    <code>PATH</code>. Install with{" "}
                    <code>curl -fsSL https://pi.dev/install.sh | sh</code>. New
                    sessions only.
                  </p>
                </SettingsField>
              )}
              <SettingsField
                label="Scrollback buffer (KB)"
                hidden={page !== "general"}
                group="agent"
              >
                <input
                  type="number"
                  min={64}
                  max={2048}
                  step={64}
                  required
                  value={scrollbackKb}
                  onChange={(e) => setScrollbackKb(e.target.value)}
                />
                <p className="hint">
                  Recent terminal output kept per session for re-attach. Applies
                  to sessions started after saving.
                </p>
              </SettingsField>
            </div>
            <div className={styles.column}>
              <GroupHeading
                heading="notifications"
                hidden={hiddenGroups.includes("notifications")}
              >
                Notifications
              </GroupHeading>
              <SettingsField
                label="Notify me when an agent starts waiting"
                hidden={page !== "general"}
                keywords="notification popup desktop alert"
                group="notifications"
              >
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={notificationsEnabled}
                    onChange={(e) => setNotificationsEnabled(e.target.checked)}
                  />
                  <span>Show a desktop notification</span>
                </label>
              </SettingsField>
              <SettingsField
                label="Play a sound when an agent starts waiting"
                hidden={page !== "general"}
                keywords="audio chime alert sound"
                group="notifications"
              >
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={soundEnabled}
                    onChange={(e) => setSoundEnabled(e.target.checked)}
                  />
                  <span>Play a sound</span>
                </label>
              </SettingsField>
              {/* The picker carries its own label, so it is its own field —
                  nesting it inside the toggle's meant two labels in one
                  group, and the inner "Sound" caption sat at the same weight
                  as the sentence above it. */}
              <SettingsField
                label="Sound"
                hidden={page !== "general"}
                keywords="chime whistle holler moo selected tone"
                group="notifications"
              >
                <span className={styles.soundRow}>
                  <select
                    value={soundChoice}
                    onChange={(e) =>
                      setSoundChoice(e.target.value as SoundChoice)
                    }
                  >
                    {SOUND_OPTIONS.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <Tooltip label="Preview this sound">
                    <Button
                      type="button"
                      variant="ghost"
                      icon
                      aria-label="Preview this sound"
                      onClick={() => playSoundChoice(soundChoice)}
                    >
                      <Volume2 size={14} />
                    </Button>
                  </Tooltip>
                </span>
                <p className="hint">
                  Independent of the notification popup — combine both, either,
                  or neither.
                </p>
              </SettingsField>
              <SettingsField
                label="Terminal font family"
                hidden={page !== "general"}
                keywords="monospace typeface font"
                group="notifications"
              >
                <input
                  list="terminal-font-family-list"
                  placeholder="(default monospace)"
                  value={fontFamily}
                  onChange={(e) => setFontFamily(e.target.value)}
                />
                <datalist id="terminal-font-family-list">
                  {terminalFonts.families.map((family) => (
                    <option key={family} value={family} />
                  ))}
                </datalist>
                <p className="hint">
                  Blank = built-in monospace. Suggestions are the monospaced
                  fonts installed on this machine — you can also type any family
                  name. Unavailable fonts fall back to monospace silently.
                </p>
                {missingFont && (
                  <p className="warn">
                    “{missingFont}” isn't among this machine's installed
                    monospaced fonts — the terminal will fall back to its
                    built-in monospace. You can still keep it here if the font
                    is installed elsewhere.
                  </p>
                )}
              </SettingsField>
              <SettingsField
                label="Extra instructions for the agent"
                hidden={page !== "general"}
                keywords="prompt briefing custom system instructions"
                group="notifications"
              >
                <textarea
                  rows={4}
                  placeholder="e.g. always run cargo check before declaring a Rust change done"
                  value={extraInstructions}
                  onChange={(e) => setExtraInstructions(e.target.value)}
                />
                <p className="hint">
                  Appended to every new session's system prompt, alongside
                  Corral's own briefing. Doesn't apply retroactively.
                </p>
              </SettingsField>
            </div>
          </div>
        </fieldset>
        <fieldset
          className={styles.page}
          role="tabpanel"
          aria-label="Advanced settings"
          hidden={!searching && page !== "advanced"}
        >
          <div className={styles.columns}>
            <div className={styles.column}>
              <GroupHeading
                heading="power"
                hidden={hiddenGroups.includes("power")}
              >
                Power
              </GroupHeading>
              <SettingsField
                label="Prevent sleep while any agent is working"
                hidden={page !== "advanced"}
                keywords="sleep caffeinate systemd-inhibit suspend power"
                group="power"
              >
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={caffeinateEnabled}
                    onChange={(e) => setCaffeinateEnabled(e.target.checked)}
                  />
                  <span>Hold a sleep inhibitor during a turn</span>
                </label>
                <p className="hint">
                  <code>systemd-inhibit</code> to block suspend/lock while at
                  least one agent is actively working (not while it's just
                  parked idle at its prompt). No effect without systemd.
                </p>
              </SettingsField>
              <SettingsField
                label="Auto-stop idle sessions"
                hidden={page !== "advanced"}
                keywords="idle timeout stop budget"
                group="power"
              >
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={idleTimeoutEnabled}
                    onChange={(e) => setIdleTimeoutEnabled(e.target.checked)}
                  />
                  <span className="min-w-0">
                    Stop an agent after it sits untouched
                  </span>
                </label>
                {idleTimeoutEnabled && (
                  <label>
                    Stop after (minutes)
                    <input
                      type="number"
                      min={1}
                      max={1440}
                      step={1}
                      required
                      value={idleTimeoutMinutes}
                      onChange={(e) => setIdleTimeoutMinutes(e.target.value)}
                    />
                  </label>
                )}
                <p className="hint">
                  Stops an agent once it's sat waiting untouched for this long —
                  a guard against burning budget.
                </p>
              </SettingsField>
              <SettingsField
                label="Embedded browser for OpenCode"
                hidden={page !== "advanced"}
                keywords="browser embedded web tools"
                group="power"
              >
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={browserEnabled}
                    onChange={(e) => setBrowserEnabled(e.target.checked)}
                  />
                  <span className="min-w-0">
                    Attach corral's embedded browser (OpenCode browser tools)
                  </span>
                </label>
                <p className="hint">
                  Lets the agent drive a corral-owned browser window via
                  OpenCode's <code>browser.*</code> tools. Turning this off
                  leaves those tools unavailable and starts nothing extra. New
                  sessions only.
                </p>
              </SettingsField>
            </div>
            <div className={styles.column}>
              <GroupHeading
                heading="linear"
                hidden={hiddenGroups.includes("linear")}
              >
                Linear
              </GroupHeading>
              <SettingsField
                label="Linear API key"
                hidden={page !== "advanced"}
                keywords="ticket api token secret"
                group="linear"
              >
                <input
                  type="password"
                  placeholder={
                    hasStoredLinearKey ? "Saved — type to replace" : "lin_api_…"
                  }
                  autoComplete="off"
                  value={linearApiKey}
                  onChange={(e) => setLinearApiKey(e.target.value)}
                />
                {(hasStoredLinearKey ||
                  (keychainWarning && !hasStoredLinearKey)) && (
                  <div className={styles.inlineActions}>
                    {hasStoredLinearKey && (
                      <Button
                        variant="ghost"
                        onClick={() => {
                          void removeLinearKey();
                        }}
                      >
                        Remove key
                      </Button>
                    )}
                    {keychainWarning && !hasStoredLinearKey && (
                      <Button variant="ghost" onClick={dismissKeychainWarning}>
                        Dismiss
                      </Button>
                    )}
                  </div>
                )}
                <p className="hint">
                  Enables the header's ticket button and the command palette's
                  "Attach Linear ticket". Create a personal key under Linear →
                  Settings → Security &amp; access → Personal API keys.{" "}
                  {linearKeyStorage
                    ? `This key is ${linearKeyStorage}.`
                    : "Stored in an owner-only file in corral's config directory."}
                  {keychainWarning && !hasStoredLinearKey && (
                    <>
                      {" "}
                      A copy saved by an older build in the system keychain
                      can't be read any more — enter the key again to restore
                      it.
                    </>
                  )}
                </p>
              </SettingsField>
            </div>
            <div className={styles.column}>
              <GroupHeading
                heading="diagnostics"
                hidden={hiddenGroups.includes("diagnostics")}
              >
                Diagnostics
              </GroupHeading>
              <DiagnosticsGroup>
                <Button
                  type="button"
                  className={styles.diagnosticsButton}
                  onClick={copyDiagnostics}
                  disabled={diagState === "copying"}
                >
                  {diagState === "copied" ? (
                    <Check size={14} className={styles.checkIcon} />
                  ) : (
                    <Copy size={14} className={styles.diagnosticsIcon} />
                  )}
                  {diagState === "copying"
                    ? "Collecting…"
                    : diagState === "copied"
                      ? "Copied"
                      : "Copy diagnostics"}
                </Button>
                <p className="hint">
                  Copies versions, resolved executables, desktop/WebKit info,
                  config health, and the tail of this app's log — the same thing{" "}
                  <code>corral doctor</code> prints. Contains no project names,
                  file contents, or prompts. Paste it into a bug report.
                </p>
              </DiagnosticsGroup>
              {/* The state of `gh` is a precondition for the PR tab rather
                  than a preference, and it was the one requirement with no
                  home in the UI (DEV-69). */}
              <GithubSection
                page={page}
                searching={searching}
                group="diagnostics"
              />
            </div>
          </div>
        </fieldset>
        {/* Both live outside the two panels: an error from the Save button
            applies whichever page is on screen, and the no-match note is the
            answer to the header's search box. */}
        {error && <p className="error">{error}</p>}
        {searching && noMatches && (
          <p className={styles.noResults}>No settings match “{searchNow}”.</p>
        )}
      </div>
    </form>
  );
}

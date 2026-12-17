import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import clsx from "clsx";
import {
  Check,
  Copy,
  Loader2,
  Search,
  TriangleAlert,
  Volume2,
} from "lucide-react";
import React, {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  FALLBACK_MONOSPACE_FONTS,
  firstUninstalledFamily,
  type MonospaceFonts,
  monospaceFonts,
} from "../lib/fonts";
import { announceLinearKeySaved } from "../lib/linear";
import { playSoundChoice, SOUND_OPTIONS } from "../lib/notifications";
import { cancelScheduledSettingsSave, saveSettings } from "../lib/settings";
import {
  matchSetting,
  SETTINGS_SECTIONS,
  type SettingsSection,
  setSettingsSearch,
  settingsSectionFor,
  useSearchQuery,
} from "../lib/settings-search";
import { invoke } from "../lib/tauri";
import { showError, showSuccess } from "../lib/toasts";
import { useStore } from "../store";
import type { PlatformDefaults, Settings, SoundChoice } from "../types";
import { Button } from "./Button";
import { CliLinkSection } from "./CliLinkSection";
import { GithubSection } from "./GithubSection";
import styles from "./SettingsForm.module.css";
import { Tooltip } from "./Tooltip";

/** The Save button's own state. There is no "saved" value: a successful save
 * is confirmed by the error line staying empty, and by closing the panel — the
 * button flashing "Saved" for a second and then flipping back added motion
 * without adding information. */
type SaveState = "idle" | "saving";

/** The Diagnostics group: an action plus its explanation, not a setting, so
 * it isn't a `SettingsField` — but search still has to be able to hide it
 * with its heading, which means it carries the same `data-settings-field`
 * marker every field does. */
function DiagnosticsGroup({ children }: { children: React.ReactNode }) {
  const query = useSearchQuery();
  const visible = matchSetting(DIAGNOSTICS_KEYWORDS, query).shown;
  return (
    <div
      className={styles.diagnostics}
      data-settings-field="diagnostics"
      hidden={!visible}
    >
      {children}
    </div>
  );
}

/** What the diagnostics group answers to in search. */
const DIAGNOSTICS_KEYWORDS = "diagnostics copy doctor log report bug";

/** `draft` restricted to the keys `keys` lists, in their order. The settings
 * blob is written whole, so a form draft that carried extra keys would persist
 * fields the stored blob never had — which is both a diff on open and a silent
 * change to what's written. */
function pickKnown(draft: Settings, keys: (keyof Settings)[]): Settings {
  return Object.fromEntries(
    keys.map((key) => [key, draft[key]]),
  ) as unknown as Settings;
}

/** How far below a jump's landing edge a section heading is parked, so it
 * doesn't sit flush against the sticky header. The scroll-spy uses the same
 * gap, so a heading a jump just placed reads as current. */
const SECTION_TOP_GAP = 12;

/** How long the pane must go without a scroll event before a jump's smooth
 * scroll counts as finished. Browsers fire scroll events every frame while
 * animating, so a gap this long only happens once it has stopped. */
const JUMP_SETTLE_MS = 150;

/** The first pixel of the pane that isn't under the sticky header, measured
 * from the pane's top edge. The header pins to the top of the pane while it
 * scrolls, so content scrolled to the pane's top edge is hidden behind it. */
function visibleTop(pane: HTMLElement): number {
  const header = pane.querySelector<HTMLElement>(".settings-header");
  if (!header) return 0;
  return Math.max(
    0,
    header.getBoundingClientRect().bottom - pane.getBoundingClientRect().top,
  );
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

/** One setting and everything that belongs to it: label, control, hint,
 * note.
 *
 * Search is why this is a component. A hit must show the *whole* row (the
 * name and the hint that explains the control), and showing it must leave the
 * control editable, so the row is one element the form can hide or show.
 *
 * The row is a plain `<div>` grid, not a `<fieldset>`: a `<legend>` is a
 * "special" child that grid layout won't place in a cell, so it pushed the
 * control into an implicit second row. The control's accessible name comes
 * from `wrapControl` (a hidden span plus `aria-labelledby`) instead.
 *
 * Children are split by `splitFieldChildren`: `<p className="hint">` goes
 * under the name, `<p className="warn">` / `<p className="error">` go to the
 * note row, and everything else is the control. Prefer the `hint` and `note`
 * props over those paragraphs in new rows.
 *
 * `keywords` are the words a user is likely to search for that the label
 * doesn't contain ("sleep" for the caffeinate toggle, "token" for the Linear
 * key). Matching is case-insensitive substring; an empty query shows
 * everything. */
function SettingsField({
  label,
  hint,
  note,
  keywords,
  hidden,
  group,
  children,
}: {
  label: string;
  /** The one-line explanation under the label. Preferred over a `<p
   * className="hint">` child: every row in the design has a short line there,
   * and passing it here keeps the rows uniform. Falls back to any `hint`
   * children when omitted. */
  hint?: React.ReactNode;
  /** A warning or error for this row, rendered below both columns in its own
   * grid row. Keeping it out of the label column is what stops a control from
   * shifting when the note appears or disappears. */
  note?: React.ReactNode;
  keywords?: string;
  /** The section heading this field sits under, so the form can hide a
   * heading whose fields all filtered out. */
  group: string;
  /** The section this field belongs to is not showing. Search can force it
   * visible, which is why it isn't simply the caller's `hidden`. */
  hidden?: boolean;
  children: React.ReactNode;
}) {
  const query = useSearchQuery();
  const nameId = useId();
  const searching = query.trim() !== "";
  // While searching, the section choice is ignored: a hit in another section
  // must be visible, so `hidden` only applies when there is no query.
  const visible =
    (!hidden || searching) &&
    matchSetting(`${label} ${keywords ?? ""}`, query).shown;
  // A checkbox-driven setting (a `label.checkbox-row` whose text is the whole
  // sentence) doesn't fit the label-beside-control row — its control is
  // already described by its own text, and a narrow label column would wrap
  // that text against a checkbox. Those span the full row instead.
  // A `label.checkbox-row` carries its own sentence ("Show a desktop
  // notification") next to the box. In the design that sentence is the row's
  // label, in the left column, with only the toggle on the right — so it is
  // lifted out of the label here and rendered as the field's label text.
  const toggle = findCheckboxRow(children);
  // Hints belong under the label, not under the control: the design reads
  // "what is this / what does it do" in one column and "here is the control"
  // in the other, so the explanatory copy sits with the thing it explains
  // rather than under the box you type into. A checkbox row does the same —
  // its own sentence becomes the label column and only the toggle sits on the
  // right (see `toggleLabelText`).
  const { controls, hints, notes } = splitFieldChildren(children);
  // The label is always the short field name. A checkbox row's own sentence
  // ("Tick ... by default ...") is explanatory, not a name, so it becomes the
  // hint unless one was passed explicitly.
  const hintContent = hint ?? (toggle ? toggle.text : null);
  const labelText = label;
  // The form reads `data-settings-field` to decide which section headings a
  // query left with nothing under them.
  return (
    <div className={styles.field} data-settings-field={group} hidden={!visible}>
      {/* The label column: the setting's name with its explanation under it.
          Only the control itself goes in the right-hand column, so the two
          columns read as "what is it" and "set it here". */}
      <div className={styles.fieldLabel}>
        <span className={styles.fieldName}>
          {typeof labelText === "string"
            ? renderMatch(labelText, query)
            : labelText}
        </span>
        {(hintContent || hints.length > 0) && (
          <span className={styles.fieldHint}>{hintContent ?? hints}</span>
        )}
      </div>
      <div className={styles.fieldControl}>
        {wrapControl(label, nameId, controls)}
      </div>
      {(note || notes.length > 0) && (
        <div className={styles.fieldNote}>{note ?? notes}</div>
      )}
    </div>
  );
}

/** Split a field's children into the control(s) and the explanatory copy.
 *
 * The hints are the `<p>`s (`.hint`, `.warn`, `.error`); everything else —
 * the input/select/textarea, its `<datalist>`, a `<label>` row, a button —
 * is the control. Text nodes and fragments are treated as controls, so a
 * caller can't accidentally lose a control by wrapping it.
 *
 * A `label.checkbox-row` is reduced to the bare `<input>`: its sentence has
 * already been lifted into the label column (`findCheckboxRow`), and the
 * design shows only the toggle beside it. */
function splitFieldChildren(children: React.ReactNode): {
  controls: React.ReactNode[];
  hints: React.ReactNode[];
  notes: React.ReactNode[];
} {
  const controls: React.ReactNode[] = [];
  const hints: React.ReactNode[] = [];
  const notes: React.ReactNode[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) {
      controls.push(child);
      return;
    }
    const className = (child.props as { className?: unknown }).className;
    const isParagraph = child.type === "p" && typeof className === "string";
    if (isParagraph && /\bwarn\b|\berror\b/.test(className)) {
      notes.push(child);
      return;
    }
    if (isParagraph && /\bhint\b/.test(className)) {
      hints.push(child);
      return;
    }
    controls.push(
      child.type === "label" && isCheckboxRow(child)
        ? bareToggle(child)
        : child,
    );
  });
  return { controls, hints, notes };
}

/** Whether a `label` element is one of the `label.checkbox-row` rows. */
function isCheckboxRow(child: React.ReactElement): boolean {
  const className = (child.props as { className?: unknown }).className;
  return (
    child.type === "label" &&
    typeof className === "string" &&
    className.split(" ").includes("checkbox-row")
  );
}

/** The toggle itself (`<input>`) from a `label.checkbox-row`. */
function bareToggle(child: React.ReactElement): React.ReactNode {
  const kids = React.Children.toArray(
    (child.props as { children?: React.ReactNode }).children,
  );
  return (
    kids.find(
      (k): k is React.ReactElement =>
        React.isValidElement(k) && k.type === "input",
    ) ?? kids[0]
  );
}

/** The renderable text of a toggle's sentence: its non-`<input>` children,
 * flattened the same way React would render them. */
function findCheckboxRow(
  children: React.ReactNode,
): { text: React.ReactNode } | null {
  let found: { text: React.ReactNode } | null = null;
  React.Children.forEach(children, (child) => {
    if (found || !React.isValidElement(child)) return;
    if (isCheckboxRow(child)) {
      const kids = React.Children.toArray(
        (child.props as { children?: React.ReactNode }).children,
      );
      found = {
        text:
          kids.find(
            (k) =>
              !React.isValidElement(k) ||
              (k.type !== "input" && k.type !== "datalist"),
          ) ?? null,
      };
      return;
    }
    found = findCheckboxRow(
      (child.props as { children?: React.ReactNode }).children,
    );
  });
  return found;
}

/** Give the row's control its accessible name.
 *
 * When the first host element among the children is an `<input>`, `<select>`
 * or `<textarea>`, it gets `aria-labelledby` pointing at a hidden `<span>`
 * holding the row's label, so `getByLabelText("Harness")` finds it and a
 * screen reader announces the setting's name. The visible name sits in the
 * other grid column, so it can't be a wrapping `<label>`.
 *
 * Anything else (a wrapper `<div>` of number fields, a button) is returned
 * untouched: those controls must carry their own `aria-label`.
 *
 * `id` comes from `useId` in the caller, so two labels that slug the same can
 * never share an id. */
function wrapControl(
  label: string,
  id: string,
  children: React.ReactNode,
): React.ReactNode {
  // The children are a range (a control, then a datalist or hint paragraphs),
  // so pick the first host control and name that — cloning the fragment would
  // drop the attribute entirely.
  const kids = React.Children.toArray(children);
  const first = kids.find(
    (child): child is React.ReactElement<{ type?: string }> =>
      React.isValidElement(child) && typeof child.type === "string",
  );
  const tag = first ? (first.type as string) : "";
  if (!["input", "select", "textarea"].includes(tag)) {
    return <>{children}</>;
  }
  const name = id;
  return (
    <>
      <span id={name} className={styles.visuallyHidden}>
        {label}
      </span>
      {kids.map((child) =>
        child === first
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

/** What the current query left visible, measured across the whole form:
 * the groups that still have a field, and whether anything survived at all
 * (the "No settings match" note lives outside any single field).
 *
 * Scoped to the form's own subtree rather than the document: the marker is a
 * plain attribute, and any other element carrying it — a future list row, the
 * dev preview gallery — would otherwise keep a heading alive or hide the
 * no-match note. One walk answers both questions, since the effect runs on
 * every search keystroke. */
function measureVisibility(root: HTMLElement | null): {
  anyVisible: boolean;
  hiddenGroups: string[];
} {
  const fields = root
    ? [...root.querySelectorAll<HTMLElement>("[data-settings-field]")]
    : [];
  const groups = new Set<string>();
  const visible = new Set<string>();
  for (const el of fields) {
    const group = el.dataset.settingsField ?? "";
    groups.add(group);
    if (!el.hidden) visible.add(group);
  }
  return {
    anyVisible: visible.size > 0,
    hiddenGroups: [...groups].filter((group) => !visible.has(group)),
  };
}

export function SettingsForm() {
  const initial = useStore.getState().settings;
  // The section the reader is currently looking at, for the table of
  // contents' highlight. It is *derived from the scroll position* — every
  // section is always on the page, so there is no "open" one to store — and
  // follows the reader as they scroll.
  // The deep-link request (`openGithubSettings`, from the header warning or
  // the PR pane's notice), read from the store once, when Settings opens. It
  // seeds the highlighted section here, and the jump effect below scrolls
  // there and clears the store entry. Nothing else reads or clears it.
  const [requestedSection] = useState(
    () => useStore.getState().settingsSection,
  );
  const [section, setSection] = useState<SettingsSection>(() =>
    requestedSection ? settingsSectionFor(requestedSection) : "editor-terminal",
  );
  const [editorCommand, setEditorCommand] = useState(initial.editor_command);
  const [notificationsEnabled, setNotificationsEnabled] = useState(
    initial.notifications_enabled,
  );
  const [dockBadgeEnabled, setDockBadgeEnabled] = useState(
    initial.dock_badge_enabled,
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
  // Only Claude Code and OpenCode v2 have a flag for this; the other harnesses
  // prompt (or don't prompt at all), so the caveat would be untrue for them.
  const skipPermissionsSupported =
    harness === "claude" || harness === "opencode2";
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
  /** While searching, the current section is ignored and matching fields from
   * every section show, so a hit in another one isn't silently invisible. */
  const searching = searchNow.trim() !== "";
  const [error, setError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  /** What's persisted, for the unsaved-changes indicator. Seeded from the store
   * on mount and advanced after each successful save — not read live from the
   * store, or a save's own optimistic `setState` would clear the marker before
   * the write had a chance to fail. Any write that succeeds outside Save (the
   * key's Remove button) has to advance it too, or the marker misreports. */
  const [savedSettings, setSavedSettings] = useState(initial);
  /** Guards a double-save: the button disables itself, but the shortcut and a
   * fast second Enter don't. A ref, not `saveState`, because the guard has to
   * be true the instant a save starts, not one render later. */
  const savingRef = useRef(false);
  // The measurement reads the DOM, so it runs in an effect — after the fields
  // have committed their new `hidden` state — rather than during render, where
  // it would describe the previous keystroke.
  const [noMatches, setNoMatches] = useState(false);
  const [hiddenGroups, setHiddenGroups] = useState<string[]>([]);
  const formRef = useRef<HTMLFormElement>(null);

  // The pinned page head's real height, published to the nav's sticky offset
  // (`--settings-head-h` in the module). Measured rather than hard-coded: the
  // bar's height depends on its content and the platform's metrics, and a
  // stale number slides the nav's first entries underneath it.
  useEffect(() => {
    const form = formRef.current;
    const header = form?.querySelector<HTMLElement>(".settings-header");
    if (!form || !header) return;
    // `getBoundingClientRect().height`, not `offsetHeight`: the latter rounds
    // to an integer and ignores fractional line heights, so a bar whose real
    // height is 57.5px would offset the nav by 57 and leave a sliver of
    // overlap.
    const publish = () =>
      form.style.setProperty(
        "--settings-head-h",
        `${header.getBoundingClientRect().height}px`,
      );
    // This first read can be 0 (a pane not yet laid out, or jsdom); the
    // observer below is what guarantees the offset, firing once the header
    // has a real box and again whenever it changes. The 0px fallback only
    // lasts until that first callback.
    publish();
    // Observe the header with `border-box`: the default content-box callback
    // does not fire for a padding-only change, which is exactly how the bar
    // grows when its row wraps.
    const observer = new ResizeObserver(publish);
    observer.observe(header, { box: "border-box" });
    // Fonts landing or the window resizing can change the bar's height without
    // resizing the observed box; a cheap re-read on those covers it.
    window.addEventListener("resize", publish);
    document.fonts?.addEventListener("loadingdone", publish);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", publish);
      document.fonts?.removeEventListener("loadingdone", publish);
    };
  }, []);
  useEffect(() => {
    if (searchNow.trim() === "") {
      setNoMatches(false);
      setHiddenGroups([]);
      return;
    }
    const measured = measureVisibility(formRef.current);
    setNoMatches(!measured.anyVisible);
    setHiddenGroups(measured.hiddenGroups);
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
      // The removal is already persisted, so it belongs in the snapshot too —
      // otherwise the marker reports a change the user can't see in the form.
      setSavedSettings((prev) => ({
        ...prev,
        linear_api_key_set: false,
      }));
      announceLinearKeySaved();
      showSuccess("Removed the Linear API key");
    } catch (err) {
      showError({ title: "Couldn't remove the Linear API key", output: err });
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

  // The search box isn't a setting, it's a way to find them, so a reopened
  // Settings starts from the whole form rather than the last query's filter.
  // The query is module state (`settings-search.ts`), so it outlives this
  // form; clearing it on unmount is the one place it resets. Covered by
  // "starts from the whole form again when reopened".
  useEffect(() => () => setSettingsSearch(""), []);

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
      dock_badge_enabled: dockBadgeEnabled,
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
        parsedIdleTimeoutMinutes >= 1 &&
        parsedIdleTimeoutMinutes <= 1440
          ? Math.round(parsedIdleTimeoutMinutes)
          : current.idle_timeout_minutes,
      // All four paths are written regardless of the selected harness: the
      // inactive ones are hidden, not dropped, so switching harness and back
      // doesn't lose a custom binary.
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
    // Fields can be required and not on screen (another section, or filtered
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
  // its save-time fallback must not count. Every other field the stored blob
  // has is compared as written (`pickKnown` drops the rest).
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

  /** Scroll a section's heading to the top of the pane. The pane (not the
   * window) is the scroll container, so this scrolls it directly rather than
   * using `scrollIntoView`, which would also scroll ancestors. */
  // The section a nav click (or deep link) jumped to, held as current until
  // the page next scrolls after the jump has come to rest. Without it the spy
  // re-derived "current" from scroll position, and a section near the end of
  // the page that can't scroll up to the header (Integrations) was never
  // highlighted: the spy picked whichever section the scroll stopped on.
  //
  // Released by *any* scroll once settled, not by watching input events: a
  // scroll can come from a scrollbar drag, a resize, or script, none of which
  // is guaranteed to fire wheel/key/pointer events on the pane.
  const jumpedTo = useRef<SettingsSection | null>(null);
  // Whether the jump's own scroll has come to rest. Until then, scroll events
  // are the jump animating, not the reader.
  const jumpSettled = useRef(false);
  const settleTimer = useRef(0);
  /** (Re)start the quiet period after which the jump counts as settled. Also
   * started on the jump itself, so a jump that can't move at all (already at
   * the end of the page fires no scroll events) still settles. */
  const armSettle = useCallback(() => {
    window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => {
      jumpSettled.current = true;
    }, JUMP_SETTLE_MS);
  }, []);

  const jumpTo = useCallback(
    (id: SettingsSection) => {
      const pane = document.getElementById("settings-pane");
      const target = document.getElementById(`settings-section-${id}`);
      if (!pane || !target) return;
      // The target's offset inside the pane's scrolled content (its distance
      // from the pane's top edge on screen, plus how far the pane has already
      // scrolled), less the sticky header that covers the top of the pane, so
      // the heading lands just below the header rather than under it. Rects
      // rather than `offsetTop`, which is relative to the nearest positioned
      // ancestor and isn't guaranteed to be the pane.
      const top =
        target.getBoundingClientRect().top -
        pane.getBoundingClientRect().top +
        pane.scrollTop -
        visibleTop(pane) -
        SECTION_TOP_GAP;
      jumpedTo.current = id;
      jumpSettled.current = false;
      armSettle();
      pane.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
      setSection(id);
    },
    [armSettle],
  );

  // Each open starts at the top. `#settings-pane` stays mounted between opens
  // (only this form is keyed per open), so without this it kept the last
  // open's scroll position, and a jump's smooth scroll still running at close
  // carried on into the next open. `instant` also cancels that animation.
  // Declared before the spy and the deep-link jump, so both measure the reset
  // page.
  useEffect(() => {
    document
      .getElementById("settings-pane")
      ?.scrollTo({ top: 0, behavior: "instant" });
  }, []);

  // Which section is in view, as the reader scrolls — the highlight follows
  // whichever section's top is at (or last passed) the bottom of the sticky
  // header, which is where the readable part of the pane begins.
  //
  // Re-bound when the query changes: a search shortens some sections to
  // nothing, so the offsets the spy compares against are stale after one.
  // `searching` is read below (a search has no "current" section to track).
  useEffect(() => {
    const pane = document.getElementById("settings-pane");
    if (!pane) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      // Held by a jump: the clicked section stays current until the page
      // scrolls again after the jump has settled (see `onScroll`). A jump
      // near the end of the page can't put its heading at the top, so
      // re-deriving "current" from scroll position here would highlight
      // whichever section it stopped on instead of the one that was clicked.
      if (jumpedTo.current) return;
      const edge = pane.getBoundingClientRect().top + visibleTop(pane);
      // `SECTION_TOP_GAP` is where a jump parks a heading, below the edge;
      // the extra slack keeps a heading a few pixels past that from
      // flickering between two sections at the boundary.
      const slack = SECTION_TOP_GAP + 8;
      let current: SettingsSection = SETTINGS_SECTIONS[0].id;
      // At the very top the first section is current, however short it is,
      // so skip the offset comparison (which also can't tell sections apart
      // before layout, when every top reads 0).
      if (pane.scrollTop > 0)
        for (const { id } of SETTINGS_SECTIONS) {
          const el = document.getElementById(`settings-section-${id}`);
          if (!el) continue;
          if (el.getBoundingClientRect().top - edge <= slack) current = id;
        }
      if (!searching) setSection((prev) => (prev === current ? prev : current));
    };
    const onScroll = () => {
      if (jumpedTo.current) {
        // Still the jump's own animation: push the settle point out.
        if (!jumpSettled.current) {
          armSettle();
          return;
        }
        // The page moved after the jump came to rest: the reader (or a
        // resize, or anything else) has taken over. Follow the scroll again.
        jumpedTo.current = null;
      }
      if (frame) return;
      frame = requestAnimationFrame(measure);
    };
    pane.addEventListener("scroll", onScroll, { passive: true });
    measure();
    return () => {
      pane.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [searching, armSettle]);

  useEffect(() => () => window.clearTimeout(settleTimer.current), []);

  // Honour the deep-link request once the page has laid out, and consume it:
  // it's a one-shot, so the next open of Settings starts at the top.
  useEffect(() => {
    const requested = requestedSection;
    if (!requested) return;
    useStore.setState({ settingsSection: null });
    const id = settingsSectionFor(requested);
    // After layout: the sections must have their real heights before the
    // offset is measured, or the jump lands short.
    const raf = requestAnimationFrame(() => jumpTo(id));
    return () => cancelAnimationFrame(raf);
    // Deliberately mount-only: the store holds a one-shot request, and
    // re-running on every render would fight the user's own scrolling.
  }, [jumpTo, requestedSection]);

  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        void save(e);
      }}
      className={styles.form}
      noValidate
    >
      {/* The whole sheet is one framed panel, as in the design: a title strip
          with the actions, then the nav and content side by side beneath it.
          `settings-header` is kept as a class name because styles.css insets it
          for the macOS traffic lights and the close-only window button. */}
      <div className={styles.frame}>
        <div className="settings-header">
          <div className="settings-title-row flex items-center gap-3">
            {/* Named from `SettingsPanel`'s dialog, which is the element the
              overlay really is — the heading just supplies the text. */}
            <h2 id="settings-heading">Settings</h2>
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
                onChange={(e) => setSettingsSearch(e.target.value)}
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
            <Button
              variant="ghost"
              className={styles.cancelBtn}
              onClick={closeWithoutSaving}
            >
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
          {/* The section nav. A vertical tablist, not a list of links: picking a
            section swaps the panel beside it in place, which is exactly what
            tabs describe, and it keeps the arrow-key navigation and the
            `aria-controls` pairing the old page tabs had. While searching, the
            body shows every section at once, so the nav is inert and marked as
            such (`aria-disabled` on the selected tab would lie about which one
            is current). */}
          {/* The section list is a table of contents, not a set of tabs: every
              section is on the page, one after another, and these jump to one.
              A `<nav>` of in-page links is what that is — it also gives the
              list real link semantics (and keyboard muscle memory) instead of
              pretending a scroll position is a selected tab. */}
          <nav className={styles.sidebar} aria-label="Settings sections">
            <ul className={styles.navList}>
              {SETTINGS_SECTIONS.map(({ id, label }) => {
                const empty = hiddenGroups.includes(id);
                return (
                  <li key={id}>
                    <a
                      href={`#settings-section-${id}`}
                      aria-current={section === id ? "location" : undefined}
                      className={clsx(
                        styles.navItem,
                        section === id && styles.navItemActive,
                        searching && empty && styles.navItemEmpty,
                      )}
                      onClick={(e) => {
                        // Jump in place rather than pushing a history entry
                        // per section: this is navigation within one page.
                        e.preventDefault();
                        jumpTo(id);
                      }}
                    >
                      {label}
                    </a>
                  </li>
                );
              })}
            </ul>
          </nav>
          <div className={styles.content}>
            <section
              id="settings-section-editor-terminal"
              className={styles.section}
              aria-label="Editor & Terminal settings"
            >
              <h3
                className={styles.sectionTitle}
                hidden={searching && hiddenGroups.includes("editor-terminal")}
              >
                Editor &amp; Terminal
              </h3>
              <div className={styles.sectionCard}>
                <SettingsField
                  label="Editor command"
                  hint="Runs when you press the editor button."
                  group="editor-terminal"
                >
                  <input
                    className="settings-mono"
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
                </SettingsField>
                <SettingsField
                  label="Terminal app"
                  hint="The Shell button opens the worktree here."
                  group="editor-terminal"
                >
                  <input
                    className="settings-mono"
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
                </SettingsField>
                <SettingsField
                  label="Worktrees root"
                  hint="Where new worktrees go. Existing ones stay put."
                  group="editor-terminal"
                >
                  <input
                    className="settings-mono"
                    placeholder="~/corral"
                    value={worktreesRoot}
                    onChange={(e) => setWorktreesRoot(e.target.value)}
                  />
                </SettingsField>
                <SettingsField
                  label="Terminal font"
                  keywords="monospace typeface font"
                  group="editor-terminal"
                  note={
                    missingFont && (
                      <span className={styles.fieldNoteText}>
                        “{missingFont}” isn't installed on this machine. The
                        terminal falls back to its built-in monospace.
                      </span>
                    )
                  }
                >
                  <input
                    list="terminal-font-family-list"
                    placeholder="Default monospace"
                    value={fontFamily}
                    onChange={(e) => setFontFamily(e.target.value)}
                  />
                  <datalist id="terminal-font-family-list">
                    {terminalFonts.families.map((family) => (
                      <option key={family} value={family} />
                    ))}
                  </datalist>
                  <p className="hint">Blank uses the built-in monospace.</p>
                </SettingsField>
                {/* Terminal and diff sizes are one concern (text size), so they
                    share a row: two small number fields with their unit, rather
                    than two full-width inputs on rows of their own. */}
                <SettingsField label="Font size" group="editor-terminal">
                  <div
                    className={clsx(
                      styles.inlineFields,
                      styles.inlineFieldsStart,
                    )}
                  >
                    <label className={styles.inlineField}>
                      <span>Terminal</span>
                      <input
                        type="number"
                        min={8}
                        max={32}
                        step={1}
                        required
                        aria-label="Terminal font size"
                        value={fontSize}
                        onChange={(e) => setFontSize(e.target.value)}
                      />
                      <span className={styles.unit}>px</span>
                    </label>
                    <label className={styles.inlineField}>
                      <span>Diff</span>
                      <input
                        type="number"
                        min={8}
                        max={32}
                        step={1}
                        required
                        aria-label="Diff font size"
                        value={diffFontSize}
                        onChange={(e) => setDiffFontSize(e.target.value)}
                      />
                      <span className={styles.unit}>px</span>
                    </label>
                  </div>
                  <p className="hint">
                    Also <code>Cmd +</code> <code>Cmd −</code>{" "}
                    <code>Cmd 0</code> while focused.
                  </p>
                </SettingsField>
                {/* macOS only: the `.deb`/`.rpm` already ship `/usr/bin/corral`.
                    `platform_defaults` is a compile-time platform fact from
                    Rust, asked once on mount like the editor/terminal
                    defaults above; until it answers (or in the preview
                    gallery) the row stays hidden rather than flashing a
                    Linux-irrelevant one. */}
                <CliLinkSection
                  group="editor-terminal"
                  supported={platformDefaults?.cli_link_supported ?? false}
                />
              </div>
            </section>
            <section
              id="settings-section-agent"
              className={styles.section}
              aria-label="Agent settings"
            >
              <h3
                className={styles.sectionTitle}
                hidden={searching && hiddenGroups.includes("agent")}
              >
                Agent
              </h3>
              <div className={styles.sectionCard}>
                <SettingsField
                  label="Harness"
                  hint="What new sessions launch with."
                  group="agent"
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
                </SettingsField>
                {harness === "claude" && (
                  <SettingsField
                    group="agent"
                    label="Claude Code executable"
                    keywords="claude path binary"
                  >
                    <input
                      className="settings-mono"
                      placeholder="claude"
                      value={claudeExecutablePath}
                      onChange={(e) => setClaudeExecutablePath(e.target.value)}
                    />
                    <p className="hint">
                      Blank uses <code>claude</code> from <code>PATH</code>.
                    </p>
                  </SettingsField>
                )}
                {harness === "opencode2" && (
                  <SettingsField
                    group="agent"
                    label="OpenCode v2 executable"
                    keywords="opencode path binary"
                  >
                    <input
                      className="settings-mono"
                      placeholder="opencode"
                      value={opencode2ExecutablePath}
                      onChange={(e) =>
                        setOpencode2ExecutablePath(e.target.value)
                      }
                    />
                    <p className="hint">
                      Blank uses <code>opencode</code> from <code>PATH</code>.
                    </p>
                  </SettingsField>
                )}
                {harness === "opencode" && (
                  <SettingsField
                    group="agent"
                    label="OpenCode v1 executable"
                    keywords="opencode legacy path binary"
                  >
                    <input
                      className="settings-mono"
                      placeholder="opencode"
                      value={opencodeExecutablePath}
                      onChange={(e) =>
                        setOpencodeExecutablePath(e.target.value)
                      }
                    />
                    <p className="hint">
                      Blank runs <code>opencode</code> from PATH, which is v2 on
                      current installs. Point this at a v1 binary.
                    </p>
                  </SettingsField>
                )}
                {harness === "pi" && (
                  <SettingsField
                    group="agent"
                    label="Pi executable"
                    keywords="pi path binary"
                  >
                    <input
                      className="settings-mono"
                      placeholder="pi"
                      value={piExecutablePath}
                      onChange={(e) => setPiExecutablePath(e.target.value)}
                    />
                    <p className="hint">
                      Blank uses <code>pi</code> from <code>PATH</code>.
                    </p>
                  </SettingsField>
                )}

                {/* Only OpenCode v2 has `browser.*` tools to attach to, so the
                    toggle means nothing under any other harness. In Agent, with
                    the other harness-specific settings. */}
                {harness === "opencode2" && (
                  <SettingsField
                    label="Embedded browser for OpenCode"
                    hint="Enables OpenCode's browser.* tools. New sessions only."
                    keywords="browser embedded web tools"
                    group="agent"
                  >
                    <input
                      type="checkbox"
                      checked={browserEnabled}
                      onChange={(e) => setBrowserEnabled(e.target.checked)}
                    />
                  </SettingsField>
                )}
                <SettingsField
                  label="Scrollback"
                  hint="Terminal output kept per session for re-attach."
                  group="agent"
                >
                  <div
                    className={clsx(
                      styles.inlineFields,
                      styles.inlineFieldsStart,
                    )}
                  >
                    <label className={styles.inlineField}>
                      <input
                        type="number"
                        min={64}
                        max={2048}
                        step={64}
                        required
                        aria-label="Scrollback buffer (KB)"
                        value={scrollbackKb}
                        onChange={(e) => setScrollbackKb(e.target.value)}
                      />
                      <span className={styles.unit}>KB</span>
                    </label>
                  </div>
                </SettingsField>
                <SettingsField
                  group="agent"
                  label="Skip permission prompts"
                  hint="Agents run tools without asking. Trusted worktrees only."
                  // Only while it is on: unchecked, this describes a state the
                  // user has not chosen.
                  note={
                    skipPermissions &&
                    skipPermissionsSupported && (
                      <span className={styles.onWarning}>
                        <TriangleAlert size={13} aria-hidden />
                        <span>
                          On. Uses <code>--dangerously-skip-permissions</code>{" "}
                          in new sessions.
                        </span>
                      </span>
                    )
                  }
                  keywords="skip permissions trusted bypass auto"
                >
                  <input
                    type="checkbox"
                    checked={skipPermissions}
                    disabled={!skipPermissionsSupported}
                    onChange={(e) => setSkipPermissions(e.target.checked)}
                  />
                </SettingsField>
                <SettingsField
                  label="Extra instructions"
                  hint="Added to every new session's system prompt."
                  keywords="prompt briefing custom system instructions"
                  group="agent"
                >
                  <textarea
                    rows={4}
                    placeholder="e.g. always run cargo check before declaring a Rust change done"
                    value={extraInstructions}
                    onChange={(e) => setExtraInstructions(e.target.value)}
                  />
                </SettingsField>
              </div>
            </section>
            <section
              id="settings-section-notifications"
              className={styles.section}
              aria-label="Notification settings"
            >
              <h3
                className={styles.sectionTitle}
                hidden={searching && hiddenGroups.includes("notifications")}
              >
                Notifications
              </h3>
              <div className={styles.sectionCard}>
                <SettingsField
                  label="Desktop notification"
                  hint="When an agent starts waiting on you."
                  keywords="notification popup desktop alert"
                  group="notifications"
                >
                  <input
                    type="checkbox"
                    checked={notificationsEnabled}
                    onChange={(e) => setNotificationsEnabled(e.target.checked)}
                  />
                </SettingsField>
                <SettingsField
                  label="Dock badge"
                  hint="A red dot on the app icon when a notification arrives. macOS only."
                  keywords="badge icon dock macos red dot app notification"
                  group="notifications"
                >
                  <input
                    type="checkbox"
                    checked={dockBadgeEnabled}
                    onChange={(e) => setDockBadgeEnabled(e.target.checked)}
                  />
                </SettingsField>
                <SettingsField
                  label="Sound"
                  hint="Plays when an agent starts waiting."
                  keywords="audio chime alert sound tone picker none mute"
                  group="notifications"
                >
                  {/* One picker for both settings: "None" is
                      `sound_enabled: false`, and choosing a sound turns it on.
                      `sound_choice` is left as it was under "None", so
                      switching back restores the last sound picked. */}
                  <span className={styles.soundRow}>
                    <select
                      value={soundEnabled ? soundChoice : "none"}
                      onChange={(e) => {
                        if (e.target.value === "none") {
                          setSoundEnabled(false);
                          return;
                        }
                        setSoundEnabled(true);
                        setSoundChoice(e.target.value as SoundChoice);
                      }}
                      aria-label="Sound"
                    >
                      <option value="none">None</option>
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
                        disabled={!soundEnabled}
                        onClick={() => playSoundChoice(soundChoice)}
                      >
                        <Volume2 size={14} />
                      </Button>
                    </Tooltip>
                  </span>
                </SettingsField>
              </div>
            </section>
            <section
              id="settings-section-workflow"
              className={styles.section}
              aria-label="Workflow settings"
            >
              <h3
                className={styles.sectionTitle}
                hidden={searching && hiddenGroups.includes("workflow")}
              >
                Workflow
              </h3>
              <div className={styles.sectionCard}>
                <SettingsField
                  group="workflow"
                  label="Co-author trailer"
                  hint={
                    platformDefaults
                      ? `Adds ${platformDefaults.co_author_trailer} to agent commits.`
                      : "Adds a Co-Authored-By trailer for Corral to agent commits."
                  }
                  keywords="coauthor co-authored by commits trailer"
                >
                  <input
                    type="checkbox"
                    checked={coAuthorTrailer}
                    onChange={(e) => setCoAuthorTrailer(e.target.checked)}
                  />
                </SettingsField>

                <SettingsField
                  group="workflow"
                  label="Delete branch with worktree"
                  hint="Default for the checkbox in the remove dialog."
                  keywords="remove delete branch cleanup worktree"
                >
                  <input
                    type="checkbox"
                    checked={deleteBranchDefault}
                    onChange={(e) => setDeleteBranchDefault(e.target.checked)}
                  />
                </SettingsField>
              </div>
            </section>
            <section
              id="settings-section-power"
              className={styles.section}
              aria-label="Power settings"
            >
              <h3
                className={styles.sectionTitle}
                hidden={searching && hiddenGroups.includes("power")}
              >
                Power
              </h3>
              <div className={styles.sectionCard}>
                <SettingsField
                  label="Prevent sleep while agents work"
                  hint="Holds a systemd inhibitor during a turn, not while idle."
                  keywords="sleep caffeinate systemd-inhibit suspend power"
                  group="power"
                >
                  <input
                    type="checkbox"
                    checked={caffeinateEnabled}
                    onChange={(e) => setCaffeinateEnabled(e.target.checked)}
                  />
                </SettingsField>
                <SettingsField
                  label="Auto-stop idle agents"
                  hint="Stops an agent left waiting untouched. Saves budget."
                  keywords="idle timeout stop budget"
                  group="power"
                >
                  <div className={styles.inlineFields}>
                    <input
                      type="checkbox"
                      checked={idleTimeoutEnabled}
                      onChange={(e) => setIdleTimeoutEnabled(e.target.checked)}
                    />
                    {idleTimeoutEnabled && (
                      <label className={styles.inlineField}>
                        <span>after</span>
                        <input
                          type="number"
                          min={1}
                          max={1440}
                          step={1}
                          required
                          aria-label="Idle minutes before auto-stop"
                          value={idleTimeoutMinutes}
                          onChange={(e) =>
                            setIdleTimeoutMinutes(e.target.value)
                          }
                        />
                        <span className={styles.unit}>min</span>
                      </label>
                    )}
                  </div>
                </SettingsField>
              </div>
            </section>
            <section
              id="settings-section-integrations"
              className={styles.section}
              aria-label="Integration settings"
            >
              <h3
                className={styles.sectionTitle}
                hidden={searching && hiddenGroups.includes("integrations")}
              >
                Integrations
              </h3>
              <div className={styles.sectionCard}>
                {/* `gh` lives with the other third-party integration, not
                    under Diagnostics: it is a ticket/PR source, not a
                    diagnostic. */}
                <GithubSection group="integrations" />
                <SettingsField
                  label="Linear API key"
                  keywords="ticket api token secret"
                  group="integrations"
                  note={
                    keychainWarning &&
                    !hasStoredLinearKey && (
                      <span className={styles.fieldNoteText}>
                        A copy saved by an older build in the system keychain
                        can't be read any more. Enter the key again to restore
                        it.
                      </span>
                    )
                  }
                >
                  <input
                    type="password"
                    placeholder={
                      hasStoredLinearKey
                        ? "Saved, type to replace"
                        : "lin_api_…"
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
                        <Button
                          variant="ghost"
                          onClick={dismissKeychainWarning}
                        >
                          Dismiss
                        </Button>
                      )}
                    </div>
                  )}
                  <p className="hint">
                    Ticket search uses Linear instead of GitHub issues. Create a
                    key in Linear under Settings → Security &amp; access.{" "}
                    {linearKeyStorage
                      ? `This key is ${linearKeyStorage}.`
                      : "Stored in an owner-only file in corral's config directory."}
                  </p>
                </SettingsField>
              </div>
            </section>
            <section
              id="settings-section-diagnostics"
              className={styles.section}
              aria-label="Diagnostic settings"
            >
              <h3
                className={styles.sectionTitle}
                hidden={searching && hiddenGroups.includes("diagnostics")}
              >
                Diagnostics
              </h3>
              <div className={styles.sectionCard}>
                <DiagnosticsGroup>
                  {/* A settings row like the others: name and explanation on
                      the left, the action on the right. */}
                  <div className={styles.fieldLabel}>
                    <h3 className={styles.fieldName}>Copy diagnostics</h3>
                    <p className={styles.fieldHint}>
                      Versions, executables, config health and the log tail. No
                      project names, file contents or prompts.
                    </p>
                  </div>
                  <div className={styles.fieldControl}>
                    <Button
                      type="button"
                      className={styles.diagnosticsButton}
                      // Shown as just "Copy" beside its row, but announced as
                      // "Copy diagnostics" so it isn't a bare verb out of
                      // context. Only while idle: "Collecting…" and "Copied"
                      // are status a screen reader should hear as-is.
                      aria-label={
                        diagState === "idle" ? "Copy diagnostics" : undefined
                      }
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
                          : "Copy"}
                    </Button>
                  </div>
                </DiagnosticsGroup>
              </div>
            </section>
          </div>
          {/* Both live outside the sections: a save error applies whichever
            section is on screen, and the no-match note answers the search. */}
          {error && <p className="error">{error}</p>}
          {searching && noMatches && (
            <p className={styles.noResults}>No settings match “{searchNow}”.</p>
          )}
        </div>
      </div>
    </form>
  );
}

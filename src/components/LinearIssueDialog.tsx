import clsx from "clsx";
import { Loader2, Search, Ticket } from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDialogRef } from "../hooks/useDialogRef";
import { githubFor, refreshGithubCapability } from "../lib/github";
import {
  attachGithubIssueToAgent,
  attachIssueToAgent,
  githubIssueRef,
  LINEAR_KEY_SAVED_EVENT,
} from "../lib/linear";
import { invoke } from "../lib/tauri";
import { ticketSourceFor } from "../lib/tickets";
import { showError } from "../lib/toasts";
import { currentWt, useStore } from "../store";
import type { GithubIssueSummary, LinearIssueSummary } from "../types";
import { Button } from "./Button";

/** Whether `term` is a search worth sending. Two characters is the threshold
 * for text (a one-letter query matches half the backlog), but a bare number —
 * the issue-number shortcut — is a search even at one digit. */
function isSearchTerm(term: string): boolean {
  if (/^#?\d+$/.test(term)) return true;
  return term.length >= 2;
}

/** Wait this long after the last keystroke before hitting the ticket system —
 * one request per word typed would be rude to the API and the rate limit. */
const SEARCH_DEBOUNCE_MS = 350;
/** How many recently-updated tickets the empty-state list shows. */
const RECENT_LIMIT = 10;

function close(): void {
  useStore.setState({ linearDialogOpen: false });
}

/** One issuer of tickets, as the dialog needs it: the recent list, a search,
 * and reading one ticket to attach. Linear and GitHub differ only in their
 * commands and row shape, so the dialog drives this and stays source-agnostic.
 * Whatever a source returns is normalised to `TicketRow`. */
type TicketRow = {
  /** Stable key for React and request bookkeeping. */
  id: string;
  /** The short reference (`ENG-123`, `#42`) in the left column. */
  ref: string;
  title: string;
  url: string;
  state: { name: string; color: string | null } | null;
  /** The chip after the state (Linear project, GitHub label); optional. */
  tag: { label: string; color: string | null } | null;
};

/** Linear: recent + search + `linear_issue`, all against the stored key. */
function linearRows(rows: LinearIssueSummary[]): TicketRow[] {
  return rows.map((issue) => ({
    id: issue.id,
    ref: issue.identifier,
    title: issue.title,
    url: issue.url,
    state: issue.state,
    tag: issue.project
      ? { label: issue.project.name, color: issue.project.color }
      : null,
  }));
}

function githubRows(rows: GithubIssueSummary[]): TicketRow[] {
  return rows.map((issue) => ({
    id: String(issue.number),
    ref: githubIssueRef(issue),
    title: issue.title,
    url: issue.url,
    // `gh` reports an upper-case vocabulary and no per-state color; the badge
    // renders neutrally, which keeps GitHub rows from borrowing Linear's
    // palette.
    state: issue.state ? { name: titleCase(issue.state), color: null } : null,
    tag: null,
  }));
}

/** `OPEN` → `Open`, `CLOSED` → `Closed`. */
function titleCase(word: string): string {
  return word.charAt(0) + word.slice(1).toLowerCase();
}

/** Linear reports colors as `#rrggbb`. Anything else is dropped so a surprise
 * payload can't put arbitrary CSS into an inline style, and so a missing color
 * degrades to the neutral chip instead of an unstyled one. */
function hexColor(color: string | null): string | null {
  return color && /^#[0-9a-f]{6}$/i.test(color) ? color : null;
}

/** Relative luminance, for picking text that stays readable on a solid badge.
 * (WCAG 2.x definition.) */
function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** Foreground for a solid badge in `hex`: whichever of near-white and
 * near-black contrasts more. Fixed ink beats `color-mix` here because the
 * project palette runs from `#5E6AD2` to `#F2C94C`, and a mid-tone like the
 * teal would fail against both if it had to share one foreground. */
function readableOn(hex: string): string {
  const bg = luminance(hex);
  const contrastWith = (other: number) =>
    (Math.max(bg, other) + 0.05) / (Math.min(bg, other) + 0.05);
  const white = contrastWith(1);
  const ink = contrastWith(luminance("#121212"));
  return white >= ink ? "#ffffff" : "#121212";
}

/** Shared shape for the project and status badges, so the two read as the same
 * kind of object and a row with either keeps the same height. `border` is
 * always present — transparent when filled, `border-border` when neutral —
 * because dropping it would shrink the box by a pixel. */
const BADGE_CLASSES =
  "flex min-w-0 shrink-0 items-center whitespace-nowrap rounded-sm border px-1.5 py-1 text-label font-medium leading-none";

/** Convert `#rrggbb` to `[hue, saturation, lightness]` — hue in turns (0..1),
 * the other two in 0..1. Standard HSL, only used for the badge fill. */
function toHsl(hex: string): [number, number, number] {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const hue =
    max === r
      ? ((g - b) / d + (g < b ? 6 : 0)) / 6
      : max === g
        ? ((b - r) / d + 2) / 6
        : ((r - g) / d + 4) / 6;
  return [hue, s, l];
}

function fromHsl(h: number, s: number, l: number): string {
  const channel = (p: number, q: number, t: number) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hex2 = (v: number) =>
    Math.round(v * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${hex2(channel(p, q, h + 1 / 3))}${hex2(channel(p, q, h))}${hex2(channel(p, q, h - 1 / 3))}`;
}

/** Fill for a badge in this theme. Linear's palette includes very light colors
 * (its `Todo` state is `#e2e2e2`), and a near-white slab with dark text glares
 * on a dark surface, so every fill is capped in lightness while keeping its
 * hue — the color still identifies the project or status, it just sits inside
 * the theme's tonal range instead of punching a hole through it. */
function badgeFill(hex: string): string {
  const [h, s, l] = toHsl(hex);
  return fromHsl(h, s, Math.min(l, 0.4));
}

/** Solid badge fill: the color itself, with ink chosen for contrast on it. */
function badgeStyle(color: string) {
  const fill = badgeFill(color);
  return {
    backgroundColor: fill,
    borderColor: fill,
    color: readableOn(fill),
  };
}

/** One badge in the picker's row: a project chip, a label, or a status chip.
 * The color is whichever source reported for that field (validated here, since
 * a payload we didn't expect must not reach an inline style); `null` degrades
 * to the neutral bordered chip — which is what every GitHub row gets.
 * `data-linear-badge` marks the element carrying the fill, so a test can
 * target the box rather than the text inside it (the attribute keeps its name
 * from when only Linear rows had colors). */
function TicketBadge({
  label,
  color,
  className,
  title,
}: {
  label: string;
  color: string | null;
  className?: string;
  title?: string;
}) {
  const hex = hexColor(color);
  return (
    <span
      data-linear-badge={label}
      className={clsx(
        BADGE_CLASSES,
        className,
        !hex && "border-border text-muted",
      )}
      style={hex ? badgeStyle(hex) : undefined}
      title={title}
    >
      <span className="truncate">{label}</span>
    </span>
  );
}

function openSettings(): void {
  useStore.setState({ linearDialogOpen: false, settingsOpen: true });
}

/** Type-ahead ticket picker for the "Attach ticket" action: search the
 * selected worktree's ticketing system, choose an issue, and insert a
 * reference to its full body into the active agent session. The source is
 * derived (`ticketSourceFor`), never chosen per open: a stored Linear key
 * means Linear, and GitHub issues (via `gh`) are the default when there is
 * none. Opens on a list of recent tickets so the common case (grab the one
 * I'm working on) needs no typing. Native `<dialog>` for the same
 * focus/backdrop behavior every other corral dialog gets (see `useDialogRef`). */
export function LinearIssueDialog() {
  const open = useStore((s) => s.linearDialogOpen);
  // Gate on "is a key stored", not on the key itself — the webview never
  // receives it (see `Settings.linear_api_key`).
  const hasKey = useStore((s) => s.settings.linear_api_key_set);
  // The selected worktree's project — captured with the source below, and sent
  // with every request. Reading it live at request time would let a project
  // switch between render and call mix the two (the list for A, the attach for
  // B), because the `github` slot is retagged as probes land for other
  // projects. `null` means no worktree is selected, which is its own "none".
  const project = useStore((s) => currentWt(s)?.project ?? null);
  // Which ticket system this picker talks to, derived rather than chosen: a
  // stored Linear key means Linear, and GitHub (via `gh`, the same integration
  // the PR tab uses) is the default for everyone else. `githubFor` only accepts
  // an answer for the selected worktree's project, so another project's probe
  // can't pick GitHub here; a worktree that hasn't been probed yet leaves it
  // null, which resolves to Linear when a key exists and to "can't ask yet"
  // otherwise.
  const githubCap = useStore((s) => {
    const wt = currentWt(s);
    return wt ? githubFor(s.github, wt.project) : null;
  });
  const derived = ticketSourceFor({ linear_api_key_set: hasKey }, githubCap);
  // Both halves change the answer, so a source that changes at all is a new
  // source — refetch rather than leave another source's rows on screen.
  const source: typeof derived = project
    ? derived
    : {
        kind: "none",
        reason: "unknown",
        detail: "Select a worktree to attach its tickets.",
      };
  const kind = source.kind;
  const sourceKey = `${kind}:${project ?? ""}`;
  const ref = useDialogRef(open);

  const [query, setQuery] = useState("");
  const [recent, setRecent] = useState<TicketRow[]>([]);
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentError, setRecentError] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<TicketRow[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [attaching, setAttaching] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  // Bumped on every request; stale responses (out-of-order, or from before
  // the query changed) compare unequal and are dropped.
  const searchRequestRef = useRef(0);
  const recentRequestRef = useRef(0);
  /** Which "load generation" the recent list was last fetched for. The fetch
   * is deliberately *not* keyed on the key's value: `Settings` is re-sent
   * whole on every unrelated save, so keying on it would refetch Linear each
   * time the user toggles a notification preference. A generation is instead
   * bumped on every open and whenever a key is saved (`LinearKeySavedEvent`),
   * and the list refetches once per generation. */
  const recentGenerationRef = useRef(0);
  const recentLoadedGenerationRef = useRef<number | null>(null);

  // Reset everything each time the picker opens. Done during render rather
  // than in an effect on `open`: this dialog stays mounted while closed, so a
  // stale `query` from the previous session is still in state when `open`
  // flips. The fetching effects below (and the derived `isSearchMode` used by
  // the first render) would otherwise see it for one pass and fire a search
  // for the old term — the common path, since the dialog is often opened
  // straight after Settings. Comparing against the previous `open` value also
  // re-runs the reset when a key is added while the dialog sits open in its
  // "API key needed" state (the fields below only mount once a key exists).
  const resetKey = `${open}:${sourceKey}`;
  const resetKeyRef = useRef(resetKey);
  if (resetKeyRef.current !== resetKey) {
    resetKeyRef.current = resetKey;
    // Invalidate anything in flight on *close* as well as open, so a response
    // still racing in (e.g. the user reopened from Settings after adding a key)
    // can never land in the next session's state. Safe to mutate refs during
    // render here: it only happens on an `open`/`hasKey` transition, and the
    // fetch effects below observe the bumped tokens.
    searchRequestRef.current += 1;
    recentRequestRef.current += 1;
    // Opening is a new generation (the list must load again). Closing is not:
    // bumping on close would advance the counter without the fetch effect
    // below re-running, which loops forever.
    if (open) {
      recentGenerationRef.current += 1;
      recentLoadedGenerationRef.current = null;
    }
    if (open) {
      setQuery("");
      setRecent([]);
      setRecentLoading(false);
      setRecentError(null);
      setSearchResults([]);
      setSearching(false);
      setSearchError(null);
      setActiveIndex(0);
      setAttaching(null);
    }
  }

  // Focus the search field when it appears — on open, and again when the
  // source resolves from "none" to a usable one while the dialog is open.
  useEffect(() => {
    if (open && kind !== "none")
      requestAnimationFrame(() => inputRef.current?.focus());
  }, [open, kind]);

  // An unanswered probe must not be a dead end: if the picker opens before
  // the selected worktree's capability has settled (or while the slot holds
  // another project's answer), ask for it. The answer lands in the store and
  // the derived source above re-renders — no local state involved.
  useEffect(() => {
    if (!open || !project) return;
    if (githubCap) return;
    // The probe is cached per project for a minute in the store, so opening
    // the picker repeatedly is one question, not one per open.
    refreshGithubCapability(project);
  }, [open, project, githubCap]);

  // Keep the highlighted row visible while arrowing through a list taller
  // than the dialog — same approach as `CommandPalette`.
  useEffect(() => {
    if (!open) return;
    const rows = listRef.current?.querySelectorAll("[data-active]");
    rows?.[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  // A newly saved or removed key changes what Linear can answer, and the
  // dialog may be gone (Settings replaced it) — so this listens on window
  // rather than through component state.
  useEffect(() => {
    const onKeySaved = () => {
      recentGenerationRef.current += 1;
      recentLoadedGenerationRef.current = null;
      setRecent([]);
    };
    window.addEventListener(LINEAR_KEY_SAVED_EVENT, onKeySaved);
    return () => window.removeEventListener(LINEAR_KEY_SAVED_EVENT, onKeySaved);
  }, []);

  // The empty-search default list: recently updated tickets (Linear) or the
  // repo's recent open issues (GitHub). With no usable source there is nothing
  // to show — clearing here rather than in the early return keeps rows from the
  // previous source off screen when the key is removed or the project changes.
  useEffect(() => {
    if (!open || !project || kind === "none") {
      if (kind === "none") {
        setRecent([]);
        setSearchResults([]);
      }
      return;
    }
    if (recentLoadedGenerationRef.current === recentGenerationRef.current) {
      return;
    }
    recentLoadedGenerationRef.current = recentGenerationRef.current;
    const token = ++recentRequestRef.current;
    setRecentLoading(true);
    setRecentError(null);
    const request =
      kind === "linear"
        ? invoke("linear_recent", { limit: RECENT_LIMIT }).then(linearRows)
        : invoke("github_issue_list", {
            project,
            query: "",
            limit: RECENT_LIMIT,
          }).then(githubRows);
    request
      .then((rows) => {
        if (token !== recentRequestRef.current) return;
        setRecent(rows);
        setActiveIndex(0);
      })
      .catch((err) => {
        if (token !== recentRequestRef.current) return;
        setRecent([]);
        setRecentError(String(err));
      })
      .finally(() => {
        if (token === recentRequestRef.current) setRecentLoading(false);
      });
  }, [open, project, kind]);

  // Debounced search once the query is long enough to be useful. Shorter
  // queries fall back to the recent list loaded above.
  useEffect(() => {
    if (!open || !project || kind === "none") return;
    const term = query.trim();
    if (!isSearchTerm(term)) {
      searchRequestRef.current += 1;
      setSearchResults([]);
      setSearching(false);
      setSearchError(null);
      return;
    }
    const token = ++searchRequestRef.current;
    setSearching(true);
    const timer = window.setTimeout(() => {
      const request =
        kind === "linear"
          ? invoke("linear_search", { query: term }).then(linearRows)
          : invoke("github_issue_list", {
              project,
              query: term,
              limit: RECENT_LIMIT,
            }).then(githubRows);
      request
        .then((rows) => {
          if (token !== searchRequestRef.current) return;
          setSearchResults(rows);
          setActiveIndex(0);
          setSearchError(null);
        })
        .catch((err) => {
          if (token !== searchRequestRef.current) return;
          setSearchResults([]);
          setSearchError(String(err));
        })
        .finally(() => {
          if (token === searchRequestRef.current) setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [open, project, kind, query]);

  const term = query.trim();
  const isSearchMode = isSearchTerm(term);
  const results = isSearchMode ? searchResults : recent;
  const loading = isSearchMode ? searching : recentLoading;
  const error = isSearchMode ? searchError : recentError;
  // Linear identifiers vary in width (`DEV-9`, `DEV-10`, `ENG-1234`), and
  // letting each row size its own leaves every title starting at a different
  // x. One shared width — the longest identifier on screen, in monospace
  // `ch` units — keeps the title column straight without truncating the wide
  // ones. The floor keeps a single short result from collapsing the column.
  const identifierChars = useMemo(
    () => results.reduce((width, row) => Math.max(width, row.ref.length), 6),
    [results],
  );

  async function select(row: TicketRow): Promise<void> {
    if (attaching || !project) return;
    // `kind` and `project` are the ones this list was rendered with. Neither
    // is re-read after an `await`: a project switch mid-attach would otherwise
    // fetch the same-numbered issue from the other repo.
    setAttaching(row.id);
    if (isSearchMode) setSearchError(null);
    else setRecentError(null);
    // The dialog can be dismissed (Escape/backdrop) mid-request, and errors
    // render inside it — so a failure after that would vanish silently.
    const stillOpen = () => useStore.getState().linearDialogOpen;
    try {
      const attached =
        kind === "linear"
          ? await invoke("linear_issue", { id: row.id }).then((issue) =>
              attachIssueToAgent(issue),
            )
          : await invoke("github_issue_get", {
              project,
              number: Number(row.id),
            }).then((issue) => attachGithubIssueToAgent(issue));
      if (attached && stillOpen()) close();
    } catch (err) {
      const message = String(err);
      if (stillOpen()) {
        if (isSearchMode) setSearchError(message);
        else setRecentError(message);
      } else {
        showError(`Couldn't fetch the ticket: ${message}`);
      }
    } finally {
      setAttaching(null);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = results[Math.min(activeIndex, results.length - 1)];
      if (item) void select(item);
    }
  }

  return (
    <dialog
      ref={ref}
      id="linear-issue-dialog"
      onClose={close}
      // Escape fires `cancel` before `close` — block it while the fetch is in
      // flight, so an error still has the dialog to render into (`attach`
      // failures are toasts and are handled regardless).
      onCancel={(e) => {
        if (attaching) e.preventDefault();
      }}
      // A click on the ::backdrop targets the dialog element itself, never
      // one of its children — the standard native-dialog click-outside test.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      {kind === "none" ? (
        <div className="flex flex-col gap-3 p-5">
          <h2 className="flex items-center gap-2">
            <Ticket size={16} />
            {source.reason !== "unknown"
              ? "No ticket source yet"
              : !project
                ? "No ticket source yet"
                : "Checking GitHub…"}
          </h2>
          <p className="hint">{source.detail}</p>
          <menu>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button variant="primary" onClick={openSettings}>
              Open Settings
            </Button>
          </menu>
        </div>
      ) : (
        <div className="flex max-h-[70vh] flex-col overflow-hidden">
          <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
            <Search size={16} className="shrink-0 text-muted" />
            <input
              ref={inputRef}
              type="text"
              placeholder={
                kind === "linear"
                  ? "Issue ID (ENG-123) or words from the title…"
                  : "Issue number (#123) or words from the title…"
              }
              autoComplete="off"
              spellCheck={false}
              className="w-full bg-transparent py-1 text-body text-text placeholder:text-muted focus:outline-none"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={onKeyDown}
            />
            {loading && (
              <Loader2 size={14} className="shrink-0 animate-spin text-muted" />
            )}
          </div>
          <ul ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {error && (
              <li className="px-1.5 py-2 text-sub text-danger">{error}</li>
            )}
            {!error && results.length === 0 && (
              <li className="px-1.5 py-2 text-sub text-muted">
                {isSearchMode
                  ? searching
                    ? "Searching…"
                    : "No matching issues."
                  : recentLoading
                    ? "Loading recent tickets…"
                    : "No recent tickets. Type at least two characters to search."}
              </li>
            )}
            {!error && !isSearchMode && results.length > 0 && (
              <li className="px-1.5 py-1 text-label text-muted">
                Recent tickets
              </li>
            )}
            {results.map((row, i) => {
              const isActive = i === activeIndex;
              const isAttaching = attaching === row.id;
              return (
                <li key={row.id}>
                  <button
                    type="button"
                    disabled={attaching !== null}
                    data-active={isActive ? true : undefined}
                    className={clsx(
                      "flex w-full cursor-pointer items-center gap-2 rounded-sm px-1.5 py-2 text-left disabled:cursor-default",
                      isActive ? "bg-surface-2" : "bg-transparent",
                    )}
                    onMouseEnter={() => setActiveIndex(i)}
                    onClick={() => void select(row)}
                  >
                    <span
                      className="shrink-0 font-mono text-label text-muted"
                      style={{ width: `${identifierChars}ch` }}
                    >
                      {row.ref}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-body">
                      {row.title}
                    </span>
                    {row.tag && (
                      // Solid badge: the tag's own color as the fill, with a
                      // near-black or near-white ink chosen per color so a
                      // light project (amber) and a dark one (indigo) both
                      // stay legible. GitHub rows have no tag, so the state
                      // badge keeps its place at the row's end.
                      <TicketBadge
                        label={row.tag.label}
                        color={row.tag.color}
                        className="max-w-[9rem]"
                        title={row.tag.label}
                      />
                    )}
                    {isAttaching ? (
                      <Loader2
                        size={14}
                        className="shrink-0 animate-spin text-muted"
                      />
                    ) : (
                      row.state && (
                        // Same badge as the project, in the workflow state's
                        // color — Linear's own status colors, not a
                        // category-derived palette.
                        <TicketBadge
                          label={row.state.name}
                          color={row.state.color}
                        />
                      )
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="flex items-center gap-3 border-t border-border px-3 py-1.5 text-label text-muted">
            <span>↑↓ navigate</span>
            <span>↵ attach</span>
            <span>esc close</span>
          </div>
        </div>
      )}
    </dialog>
  );
}

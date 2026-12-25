import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  readImage,
  readText,
  writeText,
} from "@tauri-apps/plugin-clipboard-manager";
import type { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import type { Terminal } from "@xterm/xterm";
import { decodeBase64 } from "./lib/base64";
import { detectOpencode2Hint } from "./lib/opencode2-hint";
import { invoke, type SessionOutputChunk } from "./lib/tauri";
import {
  createLinkedTerminal,
  resolveTerminalFontFamily,
} from "./lib/terminal";
import { isTextEntryTarget } from "./lib/text-entry";
import { showError, showInfo, showSuccess, showWarning } from "./lib/toasts";
import { useStore } from "./store";
import { isMacPlatform } from "./utils";
import "@xterm/xterm/css/xterm.css";

/** The byte every line-feed-equivalent binding sends: Ctrl+J in xterm, and
 * what a Shift+Enter on the agent terminal is remapped to. */
const NEWLINE_KEY = "\n";

/** xterm's DECSET 1004 focus-tracking reports, emitted from its textarea's
 * focus/blur handlers through `onData` (see `send`). */
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";

export interface SessionInfo {
  id: string;
  project: string;
  feature: string;
  running: boolean;
  exit_code: number | null;
  killed: boolean;
  waiting: boolean;
  last_summary: string | null;
  /** Identifies this one backend PTY spawn of the worktree key (monotonic
   * per key; a replacement gets a higher number — see `start_session`).
   * Present on every `session-output` / `session-exit` event and on
   * `attach_session`'s `info`. Absent in tests / older backends, where all
   * events are treated as belonging to the session being tracked. */
  session_seq?: number;
  /** Unix epoch milliseconds when this spawn started — used for the hover
   * card's uptime readout. 0 / absent in tests and older backends. */
  started_at_ms?: number;
}

export interface Attach {
  info: SessionInfo;
  buffer: number[];
  /** Total bytes ever pushed into the session's backend scrollback
   * (monotonic). `buffer` is its most recent `min(total, cap)` bytes. */
  total_output?: number;
}

/** Whether the user's caret currently sits in a text-entry surface that is
 * NOT the terminal (sidebar note editor, command palette, a dialog field).
 * `show()` skips its focus grab while that's true, so a background session
 * event can't pull the caret away mid-sentence. `termsEl` is checked so
 * xterm's own hidden textarea (inside the terminal container) still counts as
 * terminal focus — switching worktrees must keep moving focus to the new
 * terminal. */
function isForeignTextEntryFocused(termsEl: HTMLElement): boolean {
  // Any open native dialog owns the keyboard, even when focus is momentarily
  // on its backdrop rather than a field.
  if (document.querySelector("dialog[open]")) return true;
  const el = document.activeElement;
  if (!el) return false;
  if (termsEl.contains(el)) return false;
  return isTextEntryTarget(el);
}

interface OutputEvent {
  id: string;
  /** The spawn that produced these bytes (see `SessionInfo.session_seq`). */
  session_seq?: number;
  /** Base64-encoded PTY bytes (see `base64_bytes` in the backend) — decoded
   * via [`decodeBase64`] before writing to the terminal. */
  data: string;
}

/** Whether this build should use the pull transport for agent output instead
 * of `session-output` events: true only once the backend's compile-time
 * platform facts say so (`platform_defaults.session_output_pull`, macOS).
 * WKWebView's `evaluateJavaScript` calls (one per `app.emit`) are dropped or
 * coalesced while the main thread is busy, which showed up as random missing
 * letters in the agent terminal on macOS; `read_session_output` replies are
 * ordinary IPC calls, queued and delivered in order. Unknown (null) means
 * "not yet answered" and keeps the event transport — never guess it from a
 * UA string (WebKit's Darwin UA is unreliable; see AGENTS.md). */
function envUsesPullTransport(): boolean {
  return useStore.getState().platform?.session_output_pull ?? false;
}

/** A running pull loop polls at least this often even with no wake-up — a
 * safety net in case a push event (or the initial loop kick) was missed.
 * While the window is hidden (`document.hidden`) the safety net stretches:
 * pushes still wake the loop immediately, and output can wait until the
 * window is shown again. */
const PULL_IDLE_MS = 250;
const PULL_IDLE_HIDDEN_MS = 2000;

/** Per-session state for the pull transport (macOS). Each session entry
 * runs one sequential loop that asks the backend for everything after
 * `offset` and, when it receives a batch, feeds it through the same path as a
 * `session-output` event (skip overlap, UTF-8 carry, debug log, write). */
interface PullState {
  /** The backend spawn the loop is reading (`session_seq`). */
  seq?: number;
  /** Absolute byte offset the loop has consumed up to; `null` until the
   * first attach reply (or the first pull) establishes it. */
  offset: number | null;
  /** True while the loop is sleeping (so wake-ups don't accumulate timers). */
  sleeping: boolean;
  /** Set once the entry's terminal is closed. */
  closed: boolean;
  /** Set when the session exited: the loop keeps pulling until the backend
   * has nothing left (the PTY's last bytes were pushed just before the exit
   * event, with no `session-output` wake-up) and then stops itself. */
  draining: boolean;
  /** Bumped every time the baseline is repinned (`finishPullAttach`,
   * `resyncPull`): a reply to a pull issued before the bump was computed from
   * a different baseline and is discarded (see `runPullLoop`). */
  generation: number;
  /** A wake-up arrived while the loop was NOT sleeping — i.e. a pull was in
   * flight. That pull's reply was computed before the new bytes landed, so it
   * may come back empty; without this the loop would go to sleep and wait out
   * the idle tick (up to PULL_IDLE_MS) with fresh output already sitting in
   * the backend. Cleared when the loop acts on it (re-pull) or as soon as the
   * next pull is issued (a pull computed after the wake-up covers it — which
   * also keeps wake-ups seen while parked in `waitPull` from causing a
   * redundant re-pull once the attach settles). */
  wakePending: boolean;
}

interface ExitEvent {
  id: string;
  /** The spawn that exited (see `SessionInfo.session_seq`). */
  session_seq?: number;
  code: number | null;
  killed: boolean;
  /** True when this was a `--resume` attempt and claude exited because the
   * resumed conversation no longer exists — retrying resume would just loop
   * forever, so this drives an automatic fresh-session fallback instead of
   * the manual "Restart" button. */
  resume_failed: boolean;
}

interface StatusEvent {
  id: string;
  waiting: boolean;
  last_summary: string | null;
}

// Mirrors DESIGN.md's bg/text tokens so the terminal blends into the pane
// instead of showing as a distinct cooler slate box. Cursor uses the warm
// `secondary` gold rather than `primary` red, since DESIGN.md reserves the
// red accent for exactly three spots (active sidebar row, active tab, the
// focused terminal pane's edge) and a blinking red cursor would read like a
// constant alert. The 16 ANSI colors are left at xterm's defaults — that's
// real tool output (git diff colors, ls colors), not chrome.
export const THEME = {
  background: "#1a1510",
  foreground: "#ede8e0",
  cursor: "#c49a3a",
  selectionBackground: "rgba(237, 232, 224, 0.16)",
};

const DEFAULT_FONT_SIZE = 13;
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 32;

/** How much recent decoded output to retain per session for opencode2 error
 * detection — comfortably larger than the longest known marker, so a marker
 * split across PTY chunks still matches. */
const OPENCODE2_HINT_BUFFER = 4096;

/** Shared text→bytes encoder for the few places that synthesize terminal
 * output (the exit marker), mirroring the bytes the PTY path decodes. */
const textEncoder = new TextEncoder();

/** How many events the terminal inspector remembers. Enough to cover a
 * hide/show cycle plus the output either side of it; small enough that the
 * ring costs nothing. */
const DEBUG_LOG_EVENTS = 600;

/** Byte budget for the full payloads the inspector keeps with each output
 * event. The `head` (120 bytes) alone can't show a sequence that was split
 * or dropped mid-chunk; replaying the exact bytes needs the whole thing.
 * Oldest payloads are dropped first (their events keep the head only). */
const DEBUG_LOG_BYTES = 4 * 1024 * 1024;

/** Append-only, bounded event ring for [`SessionManager.dumpActive`]: events
 * in arrival order, each optionally carrying its full base64 payload (output
 * events), plus a running byte total for the payload budget, so the dump can
 * be replayed through a fresh xterm to reproduce whatever the screen shows.
 *
 * The sequence number (`seq`) counts every `session-output` event received
 * across all sessions, so a missing or reordered event is detectable. */
function createDebugLog(): {
  events: Record<string, unknown>[];
  push: (e: Record<string, unknown>) => void;
  trimPayloads: () => void;
  bytes: number;
} {
  const events: Record<string, unknown>[] = [];
  const log = {
    events,
    bytes: 0,
    push: (e: Record<string, unknown>) => {
      events.push(e);
      if (events.length > DEBUG_LOG_EVENTS) {
        // Account for the payload bytes leaving the ring inside the rotated
        // events, or `bytes` drifts upward until every payload is trimmed.
        for (const old of events.splice(0, 256)) {
          const payload = old.payload;
          if (typeof payload === "string") log.bytes -= payload.length;
        }
      }
      log.trimPayloads();
    },
    trimPayloads: () => {
      // Drop whole payloads (oldest first) until under budget; the event
      // record keeps its metadata and head.
      for (const e of events) {
        if (log.bytes <= DEBUG_LOG_BYTES) break;
        const payload = e.payload;
        if (typeof payload === "string" && payload.length > 0) {
          e.payload = undefined;
          log.bytes -= payload.length;
        }
      }
    },
  };
  return log;
}

/** Drop the first `n` bytes from a queue of chunks. Returns the surviving
 * chunks (`complete`) and how many bytes of `n` were still left over when the
 * queue ran out (to be dropped from later chunks, see `LiveStream.skip`). */
function dropPrefix(
  chunks: Uint8Array[],
  n: number,
): { complete: Uint8Array[]; remainder: number } {
  let left = n;
  let start = 0;
  while (left > 0 && start < chunks.length) {
    const chunk = chunks[start];
    if (chunk.length <= left) {
      left -= chunk.length;
      start += 1;
    } else {
      chunks[start] = chunk.subarray(left);
      left = 0;
    }
  }
  return { complete: chunks.slice(start), remainder: left };
}

/** Split `bytes` into the complete prefix (safe to hand xterm) and an
 * incomplete UTF-8 tail (a lead byte plus its partial continuations), which
 * must be prepended to the next chunk. xterm's `Utf8ToUtf32` decoder has a
 * streaming bug for a character whose second byte is 0x80 (e.g. `…`, `—`,
 * `“”` — common in TUI output) when the split falls right after that byte;
 * never handing it a split character sidesteps it. */
function splitUtf8Tail(bytes: Uint8Array): {
  complete: Uint8Array;
  tail: Uint8Array;
} {
  const n = bytes.length;
  if (n === 0) return { complete: bytes, tail: new Uint8Array(0) };
  // How many trailing bytes form a possibly-incomplete sequence: look back
  // at most 3 bytes for a lead byte that expects that many total bytes.
  let i = n - 1;
  let look = 0;
  while (i >= 0 && look < 4) {
    const b = bytes[i];
    if ((b & 0xc0) === 0x80) {
      i -= 1;
      look += 1;
      continue;
    }
    // Lead byte (or ASCII): compute expected total length.
    const need =
      b < 0x80
        ? 1
        : (b & 0xe0) === 0xc0
          ? 2
          : (b & 0xf0) === 0xe0
            ? 3
            : (b & 0xf8) === 0xf0
              ? 4
              : 1;
    const have = n - i;
    if (have < need) {
      return {
        complete: bytes.subarray(0, i),
        tail: bytes.slice(i),
      };
    }
    break;
  }
  return { complete: bytes, tail: new Uint8Array(0) };
}

/** The active buffer's visible screen as `[row, text, wrapped]`, through
 * `getCell` rather than `translateToString`: the public per-row string trims
 * trailing-whitespace-only cells, so it can't tell a full row (whose last cells
 * are spaces) from a short one, and `isWrapped` on the *next* row is what
 * explains "text carried onto the following line". */
function bufferLines(term: Terminal): {
  viewport: number[];
  lines: [number, string, boolean][];
} {
  const active = term.buffer.active;
  const nullCell = active.getNullCell();
  const lines: [number, string, boolean][] = [];
  for (let y = 0; y < term.rows; y++) {
    const line = active.getLine(active.viewportY + y);
    if (!line) continue;
    let text = "";
    for (let x = 0; x < term.cols; x++) {
      const cell = line.getCell(x, nullCell);
      if (!cell) break;
      // `getWidth() === 0` marks the trailing half of a double-width glyph,
      // which `getChars` leaves empty — skipping it keeps the row aligned
      // with the columns it was printed at.
      if (cell.getWidth() === 0) continue;
      const chars = cell.getChars();
      text += chars || " ";
    }
    lines.push([active.viewportY + y, text, line.isWrapped]);
  }
  return { viewport: [active.viewportY, active.baseY], lines };
}

/** A chunk parked in `SessionManager.deferredOutput` while its terminal is
 * attaching, with the spawn (`session_seq`, absent in tests / older backends)
 * that produced it. */
interface DeferredChunk {
  seq?: number;
  bytes: Uint8Array;
}

/** Per-worktree-id live-output bookkeeping — see `SessionManager.live`. */
interface LiveStream {
  /** The backend session_seq this bookkeeping belongs to; `undefined` until
   * the first identified event or attach (`session_seq` is absent only in
   * tests and older backends). */
  seq?: number;
  received: number;
  skip: number;
  carry: Uint8Array | null;
}

function freshStream(seq?: number): LiveStream {
  return { seq, received: 0, skip: 0, carry: null };
}

interface TermEntry {
  term: Terminal;
  fit: FitAddon;
  container: HTMLElement;
  /** Set when the WebGL renderer loaded successfully; used to clear its
   * texture atlas on a manual repaint. Undefined once contained fell back
   * to the default renderer. */
  webgl?: WebglAddon;
  /** Last size sent to `resize_session`, to skip redundant PTY resizes. */
  lastRows?: number;
  lastCols?: number;
  /** True once this entry has re-announced its size after first output —
   * see the `session-output` listener below. Some agent CLIs (observed with
   * opencode's `attach` TUI) read the terminal's starting dimensions once,
   * very early in their own startup, which can race ahead of the resize
   * `show()` already sends right after spawn — landing before the child's
   * resize-event listener is wired up and getting silently missed, leaving
   * the TUI rendered at the PTY's original 80x24 default. Re-announcing the
   * size once real output proves the child's event loop is alive closes
   * that race without needing a fixed delay. */
  resizeReannounced?: boolean;
  /** Inline "Restart" button shown after a non-deliberate exit; cleared on
   * new output or the next exit event for this session. */
  restartBtn?: HTMLButtonElement;
  /** True once this entry's `attach_session` has resolved — until then its
   * scrollback hasn't been replayed, so live output must be deferred rather
   * than written, or it would be followed by a duplicate from the scrollback. */
  attaching?: boolean;
  /** Pull transport only: set by `trackSession` when an existing terminal
   * entry must re-attach for a replacement spawn, cleared when `attachInto`
   * pins the new baseline. The pull loop parks while it's set so a pull for
   * the new spawn can't race the scrollback replay (see `runPullLoop`). */
  reattaching?: boolean;
  /** Set when the attach scrollback was a trimmed suffix of the stream; the
   * TUI is nudged to repaint the full screen once the terminal is fitted (see
   * `nudgeRepaint`). */
  needsRepaint?: boolean;
  /** True once this terminal's session has ended, so its cursor has been made
   * inert — solid rather than blinking, and hidden while the pane is
   * unfocused — instead of continuing to blink as if it were still awaiting
   * input. Cleared when fresh output proves a new session is live (see the
   * `session-output` listener). */
  cursorInert?: boolean;
}

/** The backend's `read_session_output`/`attach_session` reject with this
 * message (`.str_err()` in `commands/session.rs`) once the session has left
 * the registry: it must stop the pull loop instead of retrying forever. A
 * transient rejection while a session is being replaced says something
 * else (the session is still registered). */
function isGoneSessionError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err ?? "");
  return text.includes("session not found");
}

/** Per-session pull state for the pull transport (macOS), whether or not a
 * terminal entry exists yet. One sequential loop reads a session's backend
 * output with `read_session_output` from `offset` onward and feeds each batch
 * through `deliverOutput` (identical to the `session-output` event path). */
interface SessionPullState extends PullState {
  /** Pending resolve of the loop's current wakeable sleep, so a wake-up
   * starts the next iteration immediately. */
  wake?: () => void;
}

/**
 * Holds one live xterm.js terminal per attached session inside `#terminals`.
 * Which one is visible is driven by the sidebar selection via [`show`]; hidden
 * terminals stay alive and keep receiving output, so switching is instant.
 */
export class SessionManager {
  private entries = new Map<string, TermEntry>();
  private activeId: string | null = null;
  /** Whether agent output arrives via `read_session_output` pulls instead of
   * `session-output` events (set from the backend's compile-time platform
   * facts, see `applyPullTransport`). */
  private usePullTransport = false;
  /** Pull loops for sessions that are being read but have no terminal entry
   * (not shown yet, e.g. the user is on another tab or another worktree).
   * Started by `trackSession` for every running session so unread-output
   * state and notifications don't wait on the Agent tab; when `show()` creates
   * a terminal for the id, the entry's terminal write path takes over the
   * same `PullState` (see `createTerminal`). */
  private pullLoops = new Map<string, SessionPullState>();
  /** Every loop `ensurePullLoop` has ever started, including ones already
   * removed from `pullLoops` while suspended in `resyncPull`/`attachInto`.
   * `dispose()` closes and wakes all of them, not just the ones still in
   * the map. */
  private allPullLoops = new Set<SessionPullState>();
  private fontSize: number;
  private onFontSizeChange?: (size: number) => void;
  private fontFamily: string;
  private onFontFamilyChange?: (family: string) => void;
  private termsEl: HTMLElement;
  private onOutput?: (id: string) => void;
  private onExit?: (id: string, code: number | null, killed: boolean) => void;
  private onInput?: (id: string) => void;
  private onStatus?: (
    id: string,
    waiting: boolean,
    lastSummary: string | null,
  ) => void;
  private onRestart?: (id: string) => void;
  private onResumeFailed?: (id: string) => void;
  private onTerminalsChanged?: () => void;
  /** Log ring used by the in-app terminal inspector: every harness event as
   * it reaches the frontend, in arrival order. See [`dumpActive`]. */
  private debugLog = createDebugLog();
  /** Sequence number of the last `session-output` event seen, recorded with
   * each write in the debug log. */
  private debugSeq = 0;
  /** Live-output bookkeeping for the spawn currently being received for each
   * worktree id, reset when a new spawn replaces the old one (see
   * [`trackSession`]). `received` counts raw output bytes received from that
   * spawn (all `session-output` events) and is compared against
   * `Attach.total_output` in `createTerminal` to find bytes the attach
   * snapshot already contains whose events are still in flight to this
   * webview; `skip` is the number of bytes still to drop from the front of
   * its incoming stream (in-flight events of an attach snapshot); `carry` is
   * an incomplete UTF-8 tail parked until the next chunk finishes the
   * character (see [`splitUtf8Tail`]). */
  private live = new Map<string, LiveStream>();
  /** Rolling tail of each session's decoded output, kept just long enough to
   * catch a known error marker split across PTY chunks (see
   * [`checkOpencode2Hint`]). */
  private hintBuffers = new Map<string, string>();
  /** Sessions that have already surfaced their opencode2 hint — dedupes the
   * toast when a streaming error repeats. */
  private hintedSessions = new Set<string>();
  /** Text queued by `prefillWhenReady`, per session id, waiting for that
   * session's first output (see the method's doc comment). */
  private pendingPrefills = new Map<string, string>();
  /** Output that arrived while a terminal entry was attaching (its
   * `attach_session` in flight), in event order, waiting to be written after
   * the attach scrollback (see `createTerminal`). Each chunk carries the
   * spawn that produced it so `trackSession` can drop a replaced spawn's
   * chunks without discarding the new spawn's (and vice versa). Dropped on
   * `closeTerminal`. */
  private deferredOutput = new Map<string, DeferredChunk[]>();
  /** Teardown handles for everything the constructor subscribes to — the
   * event/transport listeners, the ResizeObserver, the window resize listener,
   * the store subscription and the drag-drop handler. All run in `dispose()`,
   * so a manager that isn't an app-lifetime singleton anymore (HMR, a
   * "restart terminal host" action, a test) can let go of them. */
  private disposers: Array<() => void> = [];
  /** Set by `dispose()`, so async setup that lands afterwards (a `listen()`
   * promise, say) tears its handle down instead of re-subscribing. */
  private disposed = false;
  /** PTY commands whose session has already been reported as unreachable
   * (`write_session`/`resize_session`, see [`reportPtyError`]). Cleared when
   * a PTY command succeeds, the session is restarted (`trackSession`), or
   * its terminal is closed — not by incoming output, which can still be a
   * dying session's final chunk. */
  private droppedSession = new Set<string>();

  constructor(opts: {
    /** The `#terminals` element React mounts and owns; SessionManager
     * appends one child `.term-pane` per session inside it. */
    container: HTMLElement;
    /** Initial font size, e.g. loaded from persisted settings. */
    fontSize: number;
    /** Called whenever the font size changes (e.g. Ctrl/Cmd +/-/0), so the
     * caller can persist it — this class no longer owns persistence itself. */
    onFontSizeChange?: (size: number) => void;
    /** Initial font family; empty/undefined falls back to the built-in
     * monospace stack (see `resolveTerminalFontFamily`). */
    fontFamily?: string;
    /** Called whenever the font family changes, with the raw (possibly
     * empty) setting value — so the caller can persist it verbatim. */
    onFontFamilyChange?: (family: string) => void;
    onOutput?: (id: string) => void;
    onExit?: (id: string, code: number | null, killed: boolean) => void;
    onInput?: (id: string) => void;
    onStatus?: (id: string, waiting: boolean) => void;
    onRestart?: (id: string) => void;
    onResumeFailed?: (id: string) => void;
    /** Called whenever a terminal entry is created or disposed, so a caller
     * relying on `has()` for render decisions (see `AgentPane`'s
     * `hasTerminal`) can force a re-render — mutating this class's private
     * `entries` map is otherwise invisible to React. */
    onTerminalsChanged?: () => void;
  }) {
    this.fontSize = Math.min(
      MAX_FONT_SIZE,
      Math.max(MIN_FONT_SIZE, opts.fontSize || DEFAULT_FONT_SIZE),
    );
    this.onFontSizeChange = opts.onFontSizeChange;
    this.fontFamily = resolveTerminalFontFamily(opts.fontFamily ?? "");
    this.onFontFamilyChange = opts.onFontFamilyChange;
    this.onOutput = opts.onOutput;
    this.onExit = opts.onExit;
    this.onInput = opts.onInput;
    this.onStatus = opts.onStatus;
    this.onRestart = opts.onRestart;
    this.onResumeFailed = opts.onResumeFailed;
    this.onTerminalsChanged = opts.onTerminalsChanged;
    this.termsEl = opts.container;
    // The compile-time platform facts may already be in the store
    // (`bootstrap()` asks for them at startup); otherwise the subscription
    // below applies them the moment they arrive.
    this.applyPullTransport(envUsesPullTransport());

    // Refit the visible terminal whenever the pane's box actually changes, not
    // just on `window.resize`. Toggling the sidebar or Changes pane (and the
    // settings panel) resizes the grid columns without ever firing a window
    // resize, so the agent terminal used to keep its old width and leave dead
    // space — or overflow — until some unrelated resize fixed it. Same
    // self-healing pattern the Run/Setup log viewers use (`RunPanel.tsx`);
    // `fitActive()` itself no-ops while the pane is hidden (zero box), so this
    // can't shrink a live PTY to xterm's 1×1 minimum.
    const observer = new ResizeObserver(() => this.fitActive());
    observer.observe(this.termsEl);
    this.disposers.push(() => observer.disconnect());
    const onResize = () => this.fitActive();
    window.addEventListener("resize", onResize);
    this.disposers.push(() => window.removeEventListener("resize", onResize));

    // Wait for `platform_defaults` when the store doesn't have it yet, then
    // switch to the pull transport if that's what the backend is. A new
    // session subscribes to the store, and the subscription runs `apply` on
    // `platform` itself (see `envUsesPullTransport`).
    if (useStore.getState().platform == null) {
      const unsubscribe = useStore.subscribe((state) => {
        if (state.platform == null) return;
        unsubscribe();
        this.applyPullTransport(envUsesPullTransport());
      });
      this.disposers.push(unsubscribe);
    }

    this.listenTracked<OutputEvent>("session-output", (e) => {
      if (this.usePullTransport) {
        // The push carries no bytes here, just a wake-up for the pull loop
        // (a new session's first output, or an exit edge, shouldn't wait for
        // the idle poll).
        this.wakePull(e.payload.id);
        return;
      }
      // Bytes from a spawn that has been replaced (or not yet seen, when
      // this webview attached to a newer one) are dropped whole: they are
      // not part of the stream on screen, and counting them would break the
      // attach overlap arithmetic.
      if (!this.acceptsEvent(e.payload.id, e.payload.session_seq)) return;
      this.deliverOutput(
        e.payload.id,
        decodeBase64(e.payload.data),
        e.payload.data,
      );
    });

    this.setupDragDrop();

    this.listenTracked<ExitEvent>("session-exit", (e) => {
      // A spawn that has already been replaced by a newer one (its exit
      // racing the replacement's start) is not the session the store or the
      // terminal is showing: its exit must not mark the replacement
      // not-running (`onExit` flips the store's `sessions` entry for the id)
      // or write "[agent exited]" into the replacement's terminal. Drop it
      // whole. Its byte bookkeeping is reset by `trackSession` when the
      // replacement is attached or started.
      //
      // Pull transport: `live.seq` is only adopted from pull replies, which
      // a not-yet-shown session's exit can beat — there the exit may be the
      // only word of the end, so stop its loop by id as long as no *newer*
      // spawn is tracked, and let the rest of the handler run if no spawn
      // identity was recorded at all.
      if (this.usePullTransport) {
        const tracked = this.live.get(e.payload.id)?.seq;
        const exitedSeq = e.payload.session_seq;
        if (tracked != null && exitedSeq != null && exitedSeq !== tracked) {
          // A stale exit from a replaced spawn: ignore it, and leave the
          // replacement's loop alone.
          return;
        }
        // Matching (or no identity to compare: the exit may be the only word
        // of an unshown session's end): let the loop drain the final bytes
        // the backend pushed before this event, then stop (`endPullLoop`).
        this.endPullLoop(e.payload.id);
      } else if (!this.isCurrentSpawn(e.payload.id, e.payload.session_seq)) {
        return;
      }

      // Update store state (marks the session not-running) before any
      // restart callback below, since restartFresh/restartAgent read that
      // state synchronously to guard against double-starting — calling
      // them first would see a stale `running: true` and silently no-op.
      this.onExit?.(e.payload.id, e.payload.code, e.payload.killed);
      // Whatever multi-byte tail the exiting spawn left parked belongs to
      // its stream, not the next session's first chunk.
      const stream = this.live.get(e.payload.id);
      if (stream) {
        stream.carry = null;
        stream.skip = 0;
      }

      const entry = this.entries.get(e.payload.id);
      if (entry) {
        const { code, killed, resume_failed } = e.payload;
        this.debugEvent("exit", { code, killed, resume_failed });
        const msg = killed
          ? "[agent stopped]"
          : code != null
            ? `[agent exited (${code})]`
            : "[agent exited]";
        // Written straight into the terminal like any other output: the
        // marker (and the DECSCUSR reset below) sits after whatever the TUI
        // painted last, hidden or visible. During `createTerminal`'s attach
        // await there is no scrollback yet, so park it on the deferred queue
        // to be flushed after the attach scrollback.
        const write = (text: string) => {
          if (entry.attaching) {
            this.deferOutput(
              e.payload.id,
              e.payload.session_seq,
              textEncoder.encode(text),
            );
          } else {
            this.writeTerm(entry, text, "exit-marker");
          }
        };
        write(`\r\n\x1b[90m${msg}\x1b[0m\r\n`);
        this.clearRestartOverlay(e.payload.id);
        // Never replay a queued scaffold brief into a later (resumed) session
        // for the same id — the text belonged to this one.
        this.pendingPrefills.delete(e.payload.id);
        // The PTY is gone, so nothing can be typed into it anymore: stop the
        // cursor blinking (and hide it entirely while the pane isn't focused)
        // so a dead terminal doesn't keep looking like it's waiting for
        // input. Restored on the next session's first output chunk.
        //
        // The agent's TUI almost certainly set its own cursor shape/blink with
        // DECSCUSR (`CSI Ps SP q`), and xterm lets that runtime override win
        // over `options.cursorBlink` — so the option change alone leaves the
        // cursor blinking. `CSI 0 SP q` clears that override, letting the
        // steady/none settings above actually apply. (The app re-sends its own
        // DECSCUSR on the next session's first output.)
        entry.cursorInert = true;
        entry.term.options.cursorBlink = false;
        entry.term.options.cursorInactiveStyle = "none";
        write("\x1b[0 q");
        if (resume_failed) {
          write(
            "\x1b[90m[resumed session is gone, starting a fresh one]\x1b[0m\r\n",
          );
          this.onResumeFailed?.(e.payload.id);
        } else if (!killed) {
          this.showRestartOverlay(e.payload.id, entry);
        }
      }
    });

    this.listenTracked<StatusEvent>("session-status", (e) => {
      this.onStatus?.(e.payload.id, e.payload.waiting, e.payload.last_summary);
    });
  }

  /** `listen()` returns its unlisten handle asynchronously — the Promise
   * resolves once the IPC listener is registered. Record the handle in
   * `disposers` when it lands (or immediately tear it down if `dispose()` ran
   * while it was in flight), so `listen` callers stay sync-looking. */
  private listenTracked<T>(
    event: string,
    handler: (e: { payload: T }) => void,
  ) {
    // Guard inside the wrapper too: an event can still arrive between
    // `dispose()` and the backend acking the unlisten (the async window the
    // late-handle test exercises), and must not fire into a torn-down manager.
    void listen<T>(event, (e) => {
      if (this.disposed) return;
      handler(e);
    }).then(
      (unlisten) => {
        if (this.disposed) unlisten();
        else this.disposers.push(unlisten);
      },
      () => {
        /* event API unavailable (tests/dev tooling) */
      },
    );
  }

  /** Tear the manager down: stop every subscription, close every terminal,
   * drop the pull loops, and clear the store's `sessionMgr` slot if it still
   * points at this instance. Idempotent. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    // Unsubscribe first so closing the terminals below doesn't wake a pull
    // loop or fire an event handler back into a half-torn-down manager. Each
    // teardown is isolated: one throwing must not skip the rest (terminals
    // left undisposed, loops still polling, the store slot still set).
    for (const teardown of this.disposers.splice(0)) {
      try {
        teardown();
      } catch {
        /* keep tearing down */
      }
    }
    for (const id of [...this.entries.keys()]) {
      try {
        this.closeTerminal(id);
      } catch {
        /* keep tearing down */
      }
    }
    for (const id of [...this.pullLoops.keys()]) {
      try {
        this.stopPullLoop(id);
      } catch {
        /* keep tearing down */
      }
    }
    // A loop removed from `pullLoops` while suspended (e.g. a gone-session
    // `stopPullLoop` racing its own `resyncPull`/`attachInto`) isn't reached
    // above; close and wake every loop ever started so none keeps waiting on
    // its idle timer.
    for (const state of this.allPullLoops) {
      state.closed = true;
      state.wake?.();
    }
    this.allPullLoops.clear();
    this.live.clear();
    this.hintBuffers.clear();
    this.hintedSessions.clear();
    this.pendingPrefills.clear();
    this.deferredOutput.clear();
    this.activeId = null;
    if (useStore.getState().sessionMgr === this) {
      useStore.setState({ sessionMgr: null });
    }
  }

  /** Apply the backend's transport choice and tell it what the frontend is
   * doing: switch `session-output` events off (or keep them) and hand over
   * the stream positions a previous terminal had already drawn (a webview
   * reload resets the backend's switch along with the frontend state), so
   * its backlog prefix up to those positions is discarded rather than
   * replayed. Idempotent: called at construction and again when
   * `platform_defaults` arrives. */
  private applyPullTransport(pull: boolean) {
    const changed = this.usePullTransport !== pull;
    this.usePullTransport = pull;
    void this.sendTransport(pull);
    if (changed && pull) {
      // Sessions started before `platform_defaults` landed (or tracked from
      // the store after a reload) need their pull loops started now; an
      // existing entry also re-attaches, since it only holds the event path's
      // bookkeeping (`live` received count, skip overlap) which the pull
      // baseline replaces.
      const store = useStore.getState().sessions;
      const ids = new Set(this.entries.keys());
      for (const [id, s] of store) if (s.running) ids.add(id);
      for (const id of ids) {
        this.trackSession(
          id,
          store.get(id)?.session_seq ?? this.live.get(id)?.seq,
        );
      }
    }
  }

  /** Tell the backend which transport the frontend is using. */
  private async sendTransport(pull: boolean) {
    await invoke("set_output_transport", { macos: pull }).catch(() => {});
  }

  /** The shared output-delivery path — used by the `session-output` event
   * (non-macOS) and by the pull loop's `read_session_output` batches.
   * `rawInput` is the raw stream bytes (overlap-skipping happens here), and
   * `base64` is the same bytes encoded, for the debug log. */
  private deliverOutput(id: string, rawInput: Uint8Array, base64: string) {
    this.clearRestartOverlay(id);
    const entry = this.entries.get(id);
    const stream = this.live.get(id) ?? freshStream();
    this.live.set(id, stream);
    let rawBytes = rawInput;
    stream.received += rawBytes.length;
    if (stream.skip > 0) {
      const drop = Math.min(stream.skip, rawBytes.length);
      rawBytes = rawBytes.subarray(drop);
      stream.skip -= drop;
    }
    let bytes = rawBytes;
    const carry = stream.carry;
    if (carry) {
      const joined = new Uint8Array(carry.length + bytes.length);
      joined.set(carry, 0);
      joined.set(bytes, carry.length);
      bytes = joined;
    }
    const split = splitUtf8Tail(bytes);
    stream.carry = split.tail.length > 0 ? split.tail : null;
    bytes = split.complete;
    const seq = ++this.debugSeq;
    this.debugEvent(
      "output",
      {
        seq,
        id,
        bytes: rawBytes.length,
        carried: carry?.length ?? 0,
        active: this.activeId === id,
        attaching: entry?.attaching,
        hasEntry: !!entry,
        head: this.debugText(rawBytes),
      },
      base64,
    );
    // Every byte goes to the terminal, hidden or not. A TUI paints the
    // screen with diffs against what it believes is on the terminal, so
    // xterm has to see the whole stream in order to render later frames
    // correctly — parking hidden output and replaying it (or rebuilding
    // from a scrollback suffix) leaves holes in the screen because the
    // frames' absolute cursor addressing only paints what changed. The
    // only window without a terminal to write to is the brief
    // `attach_session` await in `createTerminal`; those chunks are parked
    // and flushed right after the attach scrollback.
    if (entry && !entry.attaching) {
      this.writeTerm(entry, bytes, `live:${seq}`);
    } else if (entry) {
      this.deferOutput(id, stream.seq, bytes);
    }
    // Output means a (new) session is live again — restore the cursor to
    // its normal blinking state after a previous session made it inert.
    if (entry?.cursorInert) {
      entry.cursorInert = false;
      entry.term.options.cursorBlink = true;
      entry.term.options.cursorInactiveStyle = "outline";
    }
    this.checkOpencode2Hint(id, bytes);
    // First output also means the agent's own input loop is live, so a
    // queued scaffold brief can be pasted now without landing in a tty
    // that's still in canonical mode (see `prefillWhenReady`).
    this.flushPrefill(id);
    // See `TermEntry.resizeReannounced`'s doc comment: re-send the size
    // once real output proves the child's own event loop is alive, to
    // close the race where its very first size read landed before our
    // post-spawn resize did. Only for the visible terminal — `fit()` on a
    // hidden (`display:none`) container would measure zero.
    if (entry && !entry.resizeReannounced && this.activeId === id) {
      entry.resizeReannounced = true;
      this.reannounceSize(id, entry);
    }
    this.onOutput?.(id);
  }

  /** Wake the pull loop for `id` so it polls the backend now rather than
   * waiting for its idle timer. A loop that is sleeping is woken straight
   * away; one that is mid-pull has a reply in flight computed before this
   * wake-up's bytes were queued, so the flag makes it re-pull instead of
   * sleeping on an empty reply (see `PullState.wakePending`). */
  private wakePull(id: string) {
    const state = this.pullLoops.get(id);
    if (!state) return;
    state.wakePending = true;
    if (state.sleeping) {
      state.wakePending = false;
      state.wake?.();
    }
  }

  /** Start a pull loop for `id` if there isn't one. Called by `trackSession`
   * in pull mode for every session — with or without a terminal entry — so a
   * session that isn't on screen still drives `onOutput` (unread state,
   * notifications). One sequential loop per session, so batches always apply
   * in stream order; the loop's `deliverOutput` writes straight to the
   * terminal when one exists, and otherwise only runs the shared bookkeeping
   * and callbacks. (The backend keeps its own scrollback for whenever a
   * terminal is shown.) */
  private ensurePullLoop(id: string, seq?: number) {
    if (this.disposed || this.pullLoops.has(id)) return;
    const state: SessionPullState = {
      seq: seq ?? this.live.get(id)?.seq,
      offset: 0,
      sleeping: false,
      closed: false,
      draining: false,
      generation: 0,
      wakePending: false,
    };
    this.pullLoops.set(id, state);
    this.allPullLoops.add(state);
    void this.runPullLoop(id, state).finally(() => {
      this.allPullLoops.delete(state);
    });
  }

  /** Run `id`'s pull loop until `state.closed`. Pull mode only. */
  private async runPullLoop(id: string, state: SessionPullState) {
    while (!state.closed && !this.disposed) {
      const entry = this.entries.get(id);
      // A pull is never issued for a given (spawn, offset) baseline while a
      // re-attach is pending: `trackSession` with a terminal entry flags the
      // entry `reattaching` until `attachInto` pins the baseline. Wait out
      // those replies instead of racing the scrollback replay with a pull
      // computed from the old offset (which could write the same bytes).
      if (entry?.reattaching) {
        await this.waitPull(state);
        continue;
      }
      // A failing attach keeps the entry `attaching` with `offset == null`;
      // retry it before pulling so the terminal gets its scrollback baseline
      // before any live byte is written to it. With no entry (session not
      // shown yet) there is nothing to attach — the backend's own scrollback
      // covers a later `show()`.
      if (entry?.attaching) {
        if (state.offset == null) await this.attachInto(id, entry);
        else await this.waitPull(state);
        continue;
      }
      // A loop always has a numeric `offset` while running here: `trackSession`
      // already set it (0 for a fresh spawn; unchanged while an entry
      // re-attaches, since `finishPullAttach` pins it to the attach's
      // `total_output`, which also discards any reply computed from the old
      // offset via the `cursor < offset` check below).
      if (state.offset == null) {
        // Only reached after a failed resync without a terminal: retry from
        // the start of the stream rather than sleeping on a null baseline.
        state.offset = 0;
      }
      const generation = state.generation;
      const requestedAt = state.offset;
      // This pull will be computed after every wake-up seen so far, so
      // any pending one is satisfied by its reply (no need for the
      // empty-reply re-pull). Only a wake-up that lands while it is in
      // flight sets wakePending again.
      state.wakePending = false;
      let reply: SessionOutputChunk;
      try {
        reply = await invoke("read_session_output", {
          id,
          after: requestedAt,
          sessionSeq: state.seq ?? null,
        });
      } catch (err) {
        if (isGoneSessionError(err)) {
          // The session is no longer in the backend's registry (closed,
          // pruned, or its worktree removed): nothing will ever answer for
          // it again, so stop polling.
          this.stopPullLoop(id);
          return;
        }
        // Transient backend/IPC rejection (e.g. the session is being
        // replaced). Back off rather than spin; a push wake-up retries.
        await this.sleepPull(state);
        continue;
      }
      if (state.closed) return;
      if (!reply) {
        if (state.wakePending) {
          state.wakePending = false;
          continue;
        }
        await this.sleepPull(state);
        continue;
      }
      if (state.generation !== generation || state.offset !== requestedAt) {
        // The pull left from a baseline the attach has since repinned. If
        // the pin moved forward (requestedAt < state.offset) the reply
        // holds unread bytes ahead of the requested offset; keep it when
        // it's the current spawn's and contiguous (fall through), else drop
        // it and pull again from the new offset.
        if (state.offset == null || requestedAt >= state.offset) continue;
        if (reply.session_seq !== state.seq || !reply.contiguous) continue;
      }
      if (
        state.seq == null ||
        reply.session_seq !== state.seq ||
        reply.cursor < state.offset ||
        !reply.contiguous
      ) {
        // The spawn changed, or our offset fell outside the backend's
        // retained backlog (trimmed): resync from `attach_session`. Without a
        // terminal the offset simply jumps to the attach's `total_output`;
        // with one the scrollback is replayed and the TUI asked to repaint.
        await this.resyncPull(id, state);
        if (state.offset == null) await this.sleepPull(state);
        continue;
      }
      if (reply.data.length > 0) {
        this.deliverOutput(id, decodeBase64(reply.data), reply.data);
      }
      state.offset = reply.cursor;
      if (reply.data.length === 0) {
        if (state.draining) {
          // The exit's last bytes are all out: end the loop.
          this.stopPullLoop(id);
          return;
        }
        if (state.wakePending) {
          // A wake-up landed while this (empty) reply was in flight — new
          // bytes are queued in the backend; re-pull right away instead of
          // sleeping until the idle tick.
          state.wakePending = false;
          continue;
        }
        // Caught up.
        await this.sleepPull(state);
      }
      // Else loop immediately for the next batch.
    }
  }

  /** The pull loop found its offset no longer aligns (gap, or another
   * spawn): reset the baseline from `attach_session`. With a terminal entry
   * that means replaying the scrollback into it (same as `createTerminal`)
   * and asking the TUI to repaint; without one, the offset simply jumps to
   * the attach's `total_output` (its `session_seq` is the current spawn). */
  private async resyncPull(id: string, state: SessionPullState) {
    const entry = this.entries.get(id);
    if (!entry) {
      try {
        const attach = await invoke("attach_session", { id });
        if (state.closed) return;
        const seq = attach.info?.session_seq;
        const total = attach.total_output ?? attach.buffer.length;
        if (state.seq != null && seq != null && seq !== state.seq) {
          // Another spawn: start its stream (and UTF-8 carry) over.
          this.resetStream(id, seq);
        }
        // The backend's scrollback is what a later `show()` would replay; a
        // terminal-less loop that skipped bytes across the gap has no screen
        // to catch up, but an unread-output signal still belongs to them.
        if (total > (state.offset ?? 0)) this.onOutput?.(id);
        state.seq = seq;
        state.offset = total;
        state.generation += 1;
      } catch (err) {
        if (isGoneSessionError(err)) {
          this.stopPullLoop(id);
          return;
        }
        // Retry on the next tick.
        state.offset = null;
      }
      return;
    }
    state.offset = null;
    entry.attaching = true;
    await this.attachInto(id, entry);
    if (state.offset != null && this.entries.get(id) === entry) {
      // A replay onto an already-drawn screen may leave holes (diff-painted
      // frames against the old screen): ask the TUI for a full repaint, the
      // way `show()` does for a trimmed scrollback.
      entry.needsRepaint = false;
      this.nudgeRepaint(id, entry);
    }
  }

  /** Sleep until `state.wake` fires or the idle poll deadline elapses. */
  private sleepPull(state: SessionPullState) {
    const hidden =
      typeof document !== "undefined" && document.visibilityState === "hidden";
    return this.sleepPullFor(
      state,
      hidden ? PULL_IDLE_HIDDEN_MS : PULL_IDLE_MS,
    );
  }

  /** Wait for an external wake-up only — used while an attach is pending
   * (`reattaching` / `attaching`), which calls `state.wake()` the moment it
   * settles; no fixed poll tick. */
  private waitPull(state: SessionPullState) {
    return this.sleepPullFor(state, 0);
  }

  /** Resolve when `state.wake()` fires (and, if `timeoutMs > 0`, after
   * `timeoutMs` at the latest; `0` = wake only). */
  private sleepPullFor(state: SessionPullState, timeoutMs: number) {
    if (state.closed || this.disposed) return Promise.resolve();
    state.sleeping = true;
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        state.wake = undefined;
        state.sleeping = false;
        resolve();
      };
      if (timeoutMs > 0) timer = setTimeout(done, timeoutMs);
      state.wake = done;
    });
  }

  /**
   * Real-terminal copy/paste conventions: Ctrl+C copies when text is
   * selected (otherwise it's SIGINT passthrough, which claude relies on to
   * interrupt a turn — so a selection is required to reinterpret it as
   * copy); Ctrl+V pastes from the system clipboard. Returning `false` stops
   * xterm from also treating the key as terminal input — but xterm's hidden
   * textarea *also* has its own native browser "paste" listener that fires
   * independently of this handler, so without `preventDefault()` the text
   * gets pasted a second time from that path. Same story for copy: without
   * it, the native "copy" event fires too (harmless here, but suppressed
   * for consistency).
   *
   * A clipboard image (e.g. a copied screenshot) has no text representation.
   * `arboard` (the underlying clipboard crate) rejects `get_text` outright in
   * that case rather than resolving empty, so `readText` throws — catch that
   * and fall back to `readImage`, save it to a temp file, and paste the
   * quoted path like a file drop, instead of surfacing a spurious error.
   */
  private handleKeyEvent(id: string, e: KeyboardEvent): boolean {
    if (e.type !== "keydown") return true;
    // Shift+Enter sends a newline in the agent's input box instead of
    // submitting the prompt — the same bytes as Ctrl+J, since xterm itself has
    // no binding for Shift+Enter and would send a bare CR. Matched on `code`
    // because the keypad's Enter reports `key: "Enter"` too, and with no
    // Ctrl/Alt/Meta involved no terminal sequence needs to be synthesised.
    // Accepted consequence: inside a plain shell this is "down one line",
    // exactly like Ctrl+J — Shift+Enter has no reliable terminal-wide meaning,
    // so there is nothing better to forward. `isComposing` keeps an IME's
    // Enter to commit its candidate instead of inserting a newline.
    if (
      e.code === "Enter" &&
      e.shiftKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      !e.isComposing
    ) {
      e.preventDefault();
      this.send(id, NEWLINE_KEY);
      return false;
    }
    // Copy is Ctrl-only. Paste is Ctrl+V, plus ⌘V on macOS where ⌘ is the
    // copy/paste modifier: the platform's Edit-menu paste reaches xterm's
    // textarea as a native `paste` event carrying only text, so a screenshot
    // on the clipboard has nothing to paste through that path. Handling ⌘V
    // here sends both text and images through the same clipboard read.
    // Ctrl+V is handled on every platform; anything else with Meta is left
    // to the platform (so Ctrl+⌘V keeps going to xterm's native text paste).
    const mod = e.ctrlKey || (e.metaKey && isMacPlatform());
    if (!mod || e.altKey) return true;
    if (e.ctrlKey && e.metaKey) return true;

    const entry = this.entries.get(id);
    if (!entry) return true;

    const key = e.key.toLowerCase();
    if (e.ctrlKey && key === "c" && entry.term.hasSelection()) {
      e.preventDefault();
      writeText(entry.term.getSelection()).catch((err) =>
        showError({ title: "Couldn't copy the selection", output: err }),
      );
      return false;
    }
    if (key === "v") {
      e.preventDefault();
      this.pasteFromClipboard(entry);
      return false;
    }
    return true;
  }

  /** Paste the system clipboard into `entry`'s terminal: text as-is, or a
   * clipboard image (e.g. a copied screenshot) saved to a temp file and
   * pasted as its quoted path, like a file drop. Shared by Ctrl+V and, on
   * macOS, ⌘V. */
  private pasteFromClipboard(entry: TermEntry) {
    readText()
      .catch(() => "")
      .then(async (text) => {
        // `dispose()` may have run while the clipboard promise was
        // pending; the entry's terminal is already disposed and removed.
        if (this.disposed) return;
        if (text) {
          entry.term.paste(text);
          return;
        }
        const image = await readImage().catch(() => null);
        if (!image || this.disposed) return;
        const [rgba, size] = await Promise.all([image.rgba(), image.size()]);
        const png = await rgbaToPng(rgba, size.width, size.height);
        const path = await invoke("save_pasted_image", {
          bytes: Array.from(png),
        });
        if (this.disposed) return;
        entry.term.paste(`"${path}" `);
      })
      .catch((err) => showError({ title: "Couldn't paste", output: err }));
  }

  /** Write `data` to session `id`'s PTY as if xterm had produced it: the same
   * input hook and the same error convention as `term.onData` (see
   * `createTerminal`), so a synthesised key can't bypass either. */
  private send(id: string, data: string) {
    const entry = this.entries.get(id);
    // A focus report is the terminal answering the TUI's DECSET 1004 focus
    // tracking, not the user typing. A pane that is hidden (switched away
    // from, another tab, Settings open) has no window focus, so xterm's
    // `_handleTextAreaBlur` / `_handleTextAreaFocus` fire as it is hidden or
    // re-shown and emit `ESC[O` (blur) or `ESC[I` (focus) through `onData`.
    // Writing those into a hidden pane's PTY lands them in that agent's
    // input box (open pickers/history), a misdirected-input bug of the same
    // family as the focus moved in `show()`. Drop them while the pane isn't
    // the visible one; a visible pane's focus reports still pass through.
    if (
      entry &&
      (data === FOCUS_OUT || data === FOCUS_IN) &&
      this.activeId !== id
    ) {
      return;
    }
    this.onInput?.(id);
    // Record what each keystroke sends: a doubled or dropped character in
    // the composer shows up here first (xterm's keydown/keypress/input
    // handling decides one send per key, and a miscount lands in the TUI's
    // input field).
    this.debugEvent("input", {
      id,
      len: data.length,
      text: this.debugText(textEncoder.encode(data)),
    });
    this.ptyCall(id, "write_session", { data });
  }

  /** Surface a failed `write_session`/`resize_session` once per dead session.
   * Both fire in bursts while a session is gone — `write_session` on every
   * keystroke, `resize_session` on every frame of a window drag — so a toast
   * per rejection would bury the stack; instead the first failure names the
   * worktree and later ones stay quiet until a successful PTY call, a
   * restart (`trackSession`), or its terminal being closed */
  private reportPtyError(id: string, err: unknown) {
    if (this.disposed || this.droppedSession.has(id)) return;
    this.droppedSession.add(id);
    showError({
      title: "Couldn't reach the agent session",
      detail:
        "The session is no longer running. Start the agent again to continue.",
      subject: id,
      output: err,
    });
  }

  /** A `write_session`/`resize_session` call: a success clears the dead-
   * session mark (the PTY is reachable again), a failure reports through
   * [`reportPtyError`]. */
  private ptyCall(
    id: string,
    cmd: "write_session" | "resize_session",
    args: { data: string } | { rows: number; cols: number },
  ): void {
    const call =
      cmd === "write_session"
        ? invoke("write_session", { id, data: (args as { data: string }).data })
        : invoke("resize_session", {
            id,
            rows: (args as { rows: number }).rows,
            cols: (args as { cols: number }).cols,
          });
    call.then(
      () => this.droppedSession.delete(id),
      (err) => this.reportPtyError(id, err),
    );
  }

  /**
   * OS-level file drops (real filesystem paths — unlike HTML5 drag events,
   * whose `File` objects don't expose a usable path in a webview) insert
   * quoted paths into the active terminal, the same as a Ctrl+V paste — the
   * PTY buffers it like any typed-ahead input if the agent is mid-turn.
   * (Previously gated on an "is the agent idle" heuristic, but that heuristic
   * lags up to 1.5s behind reality, which silently ate real drops far more
   * often than the mid-turn interleaving it was meant to prevent.)
   */
  private setupDragDrop() {
    const pending = getCurrentWebview().onDragDropEvent((event) => {
      if (this.disposed) return;
      if (event.payload.type === "drop") {
        this.termsEl.classList.remove("drag-over");
        this.handleDrop(event.payload.paths, event.payload.position);
      } else if (event.payload.type === "over") {
        this.termsEl.classList.toggle(
          "drag-over",
          this.overTerminal(event.payload.position),
        );
      } else {
        this.termsEl.classList.remove("drag-over");
      }
    });
    // The real Tauri API returns a Promise<UnlistenFn>; tests stub the call
    // with a bare `vi.fn()` (no return value), so guard the promise shape.
    void Promise.resolve(pending).then(
      (unlisten) => {
        if (typeof unlisten !== "function") return;
        if (this.disposed) unlisten();
        else this.disposers.push(unlisten);
      },
      (err) => {
        // Registration failure (permission/plugin missing) would otherwise
        // leave file-drop silently dead; warn so it's diagnosable.
        console.warn("drag-drop unavailable:", err);
      },
    );
  }

  private overTerminal(position: { x: number; y: number }): boolean {
    const scale = window.devicePixelRatio || 1;
    const x = position.x / scale;
    const y = position.y / scale;
    const rect = this.termsEl.getBoundingClientRect();
    return (
      x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
    );
  }

  private handleDrop(paths: string[], position: { x: number; y: number }) {
    if (!paths.length || !this.overTerminal(position)) return;
    const entry = this.activeId ? this.entries.get(this.activeId) : undefined;
    if (!entry) {
      // Not silently ignoring the drop (the old behavior): dropping files is
      // a deliberate gesture, so say why nothing happened.
      showInfo({
        title: "Start the agent first",
        detail: "Then drop the files again to attach them.",
      });
      return;
    }
    entry.term.paste(`${paths.map((p) => `"${p}"`).join(" ")} `);
    entry.term.focus();
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** Call once `start_session` resolves for `id` — every session start spawns
   * a brand-new backend PTY (hardcoded back to the 24x80 default, regardless
   * of whatever size a previous session on this same worktree ended up at),
   * but `lastRows`/`lastCols`/`resizeReannounced` all live on the reused
   * xterm `TermEntry` and would otherwise still reflect the *previous*,
   * now-dead PTY's size. Without this, `fitActive` sees "no change" and
   * skips resending, and the first-output reannounce (already spent on the
   * previous session) never fires again — so the fresh PTY never learns its
   * real size and opencode's TUI renders at the hardcoded default. */
  resetSizeCache(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.lastRows = undefined;
    entry.lastCols = undefined;
    entry.resizeReannounced = false;
  }

  /** Call once `start_session` resolves for `id` — the backend has just
   * replaced whatever session `id` had. Starts the live-output bookkeeping
   * over at the new spawn's `session_seq` (so a `show()` attach that races
   * the next event uses the right baseline), and drops anything still parked
   * or half-processed from the previous spawn: a UTF-8 carry, pending skip
   * bytes, output deferred while the old session was attaching, and the
   * old session's deferred exit marker. The terminal itself (and the old
   * session's output already on screen) stays; the new session's output
   * paints over the top of it. An attach already in flight is ignored by
   * `createTerminal` when its reply names the old spawn. */
  trackSession(id: string, seq?: number) {
    if (this.disposed) return;
    // The backend has just replaced `id`'s session with a new spawn, so a
    // PTY error from the old one must not silence reporting for this one.
    this.droppedSession.delete(id);
    this.resetStream(id, seq);
    if (this.usePullTransport) {
      // A fresh spawn's stream starts at offset 0 with its own seq. The
      // session's pull loop (re)starts from there, whether or not a terminal
      // exists yet; an existing entry re-attaches for its scrollback/baseline
      // (and an entry that has never been shown gets one on `show()`).
      const existing = this.pullLoops.get(id);
      if (existing) {
        existing.seq = seq;
        if (!this.entries.has(id)) {
          // No terminal to re-attach: the replacement spawn's stream starts
          // at byte 0 with its new seq.
          existing.offset = 0;
          existing.wake?.();
        }
        // With a terminal entry the re-attach below replays the new spawn's
        // scrollback and pins the baseline to its `total_output`
        // (`finishPullAttach`): keep `offset` as is until then, so a pull
        // issued meanwhile (for the new seq) either answers for the new
        // stream and then gets discarded by that pin, or is refused as a
        // stale seq. Either way it can't write bytes the scrollback replays.
      }
      this.ensurePullLoop(id, seq);
      const entry = this.entries.get(id);
      if (entry) {
        entry.reattaching = true;
        void this.attachInto(id, entry);
      }
    }
    // Parked output belongs to whatever spawn produced it: drop the previous
    // spawn's chunks (including unattributed ones from the old attach) but
    // keep any the new spawn already produced while the old attach was in
    // flight — they are the new session's first bytes. When `seq` is absent
    // (tests / older backends) no chunk has an identity to compare, so the
    // whole queue goes.
    const queue = this.deferredOutput.get(id);
    if (!queue) return;
    const kept =
      seq == null
        ? []
        : queue.filter((chunk) => chunk.seq != null && chunk.seq >= seq);
    if (kept.length > 0) this.deferredOutput.set(id, kept);
    else this.deferredOutput.delete(id);
  }

  /** Make `id`'s terminal the visible one, creating + attaching if needed. */
  async show(id: string) {
    // A disposed manager is unusable: `show` would otherwise create an xterm
    // in the container and attach a session `dispose()` already tore down.
    if (this.disposed) return;
    // Flip visibility *before* awaiting the attach below. `createTerminal`
    // registers its entry synchronously, so a second `show()` in this window
    // already finds it — but it awaits `attach_session`, and callers don't
    // await `show()`. Assigning `activeId` after that await let a newer switch
    // (or a `hideAll()`) race with an older one and leave the wrong terminal
    // visible with `activeId` pointing somewhere else. Doing it first also
    // makes `hideAll()` authoritative: both post-await checkpoints bail out
    // when this id is no longer the active one.
    this.activeId = id;
    this.debugEvent("show", {
      cols: this.entries.get(id)?.term.cols ?? null,
      rows: this.entries.get(id)?.term.rows ?? null,
    });
    this.toggleVisibleTerminal(id);
    if (!this.entries.has(id)) await this.createTerminal(id);
    if (this.activeId !== id) return;
    // A terminal created just now starts `hidden` (see `createTerminal`), so
    // re-apply visibility once it exists.
    this.toggleVisibleTerminal(id);
    // Fit now that the pane is visible; `fitActive` no-ops if the box hasn't
    // changed. The rAF below still refits, for the tab-switch repaint fix.
    this.fitActive();
    // A terminal created from a trimmed scrollback has holes in its screen
    // (the scrollback is a suffix of the stream); ask the TUI for a full
    // repaint now that the fit has given it its real size.
    const shownEntry = this.entries.get(id);
    if (shownEntry?.needsRepaint) {
      shownEntry.needsRepaint = false;
      this.nudgeRepaint(id, shownEntry);
    }
    // Put the caret back in the terminal the user just switched to, before
    // xterm can give it up: a hidden pane cannot hold DOM focus, so the
    // textarea of whatever was visible when the switch started still owns it —
    // and `toggleVisibleTerminal` just hid that pane, which fires `blur`
    // straight into its `onData` hook. With a raw-mode TUI behind it (Claude,
    // opencode), the echoed focus report (`ESC[I`/`ESC[O`) lands in the
    // *other* agent's input box; without the move, keystrokes typed right after
    // the switch go to that agent too. The rAF below keeps focusing for the
    // common case; this covers the window before it.
    if (!isForeignTextEntryFocused(this.termsEl))
      this.entries.get(id)?.term.focus();
    requestAnimationFrame(() => {
      // The user may have switched (or hidden everything) during this frame.
      if (this.activeId !== id) return;
      this.fitActive();
      // Don't steal the caret from a note editor, palette, or dialog field —
      // e.g. when `running` flips because the selected agent just exited.
      if (!isForeignTextEntryFocused(this.termsEl))
        this.entries.get(id)?.term.focus();
    });
  }

  /** Reveal `id`'s pane and hide every other one. */
  private toggleVisibleTerminal(id: string) {
    for (const [eid, entry] of this.entries) {
      entry.container.classList.toggle("hidden", eid !== id);
    }
  }

  /** Park an output chunk for a terminal whose `attach_session` is still in
   * flight (see `createTerminal`): there is no screen yet for it to paint
   * onto, and the attach scrollback is about to be written, so these chunks
   * wait in event order and are flushed right after it. */
  private deferOutput(id: string, seq: number | undefined, bytes: Uint8Array) {
    const chunk: DeferredChunk = { seq, bytes };
    const queue = this.deferredOutput.get(id);
    if (queue) queue.push(chunk);
    else this.deferredOutput.set(id, [chunk]);
  }

  /** Whether an event stamped `seq` belongs to the spawn currently tracked
   * for `id`. Events without a `seq` are always accepted (tests / older
   * backends). An id with no tracked spawn yet accepts the first seq it sees
   * *provisionally* — that happens for a fresh terminal before its attach
   * reply names the spawn, and `createTerminal` corrects it if the reply
   * turns out to hold a different seq. A known spawn's event with a *higher*
   * seq switches tracking to that spawn: it is the newest session the
   * backend knows about for this worktree. */
  private acceptsEvent(id: string, seq: number | undefined): boolean {
    if (seq == null) return true;
    const current = this.live.get(id)?.seq;
    if (current == null) {
      this.resetStream(id, seq);
      return true;
    }
    if (seq < current) return false;
    if (seq > current) this.resetStream(id, seq);
    return true;
  }

  /** Whether an `session-exit` stamped `seq` is for the spawn currently
   * tracked for `id` (see [`acceptsEvent`]). Never switches tracking: an
   * exit from a newer spawn we've not seen yet is still not ours to render. */
  private isCurrentSpawn(id: string, seq: number | undefined): boolean {
    if (seq == null) return true;
    const current = this.live.get(id)?.seq;
    return current == null || seq === current;
  }

  /** Start the live-output bookkeeping for `id` over at spawn `seq`: a new
   * session's byte counts and attach overlap must not inherit the previous
   * one's. */
  private resetStream(id: string, seq?: number) {
    this.live.set(id, freshStream(seq));
  }

  /** Hide every terminal (e.g. when a worktree with no agent is selected). */
  hideAll() {
    this.activeId = null;
    for (const entry of this.entries.values()) {
      entry.container.classList.add("hidden");
    }
  }

  /** Dispose a terminal entirely (does not stop the agent). */
  closeTerminal(id: string) {
    // Drop the per-session opencode2 diagnostics regardless of whether a
    // terminal entry still exists: `checkOpencode2Hint` can run for a session
    // before its terminal is created. The id is `<project>/<feature>`, which a
    // future worktree can reuse, so stale `hintedSessions` would suppress the
    // hint forever and `hintBuffers` would just leak.
    this.hintBuffers.delete(id);
    this.hintedSessions.delete(id);
    this.droppedSession.delete(id);
    this.pendingPrefills.delete(id);
    this.deferredOutput.delete(id);
    this.live.delete(id);
    this.stopPullLoop(id);
    const entry = this.entries.get(id);
    if (entry) {
      entry.term.dispose();
      entry.container.remove();
      this.entries.delete(id);
      if (this.activeId === id) this.activeId = null;
      this.onTerminalsChanged?.();
    }
  }

  /** Stop `id`'s pull loop — the session is gone (its terminal is being
   * disposed, or it exited while no terminal existed). */
  private stopPullLoop(id: string) {
    const state = this.pullLoops.get(id);
    if (!state) return;
    state.closed = true;
    state.wake?.();
    this.pullLoops.delete(id);
    // Drop from `allPullLoops` too (not just via `runPullLoop`'s `.finally`
    // in `ensurePullLoop`), so normally-stopped loops don't linger in the
    // set until `dispose()`.
    this.allPullLoops.delete(state);
  }

  /** The session exited: wake its pull loop (it may be asleep) and let it
   * drain whatever the backend has left, stopping itself once caught up. A
   * session with no loop just forgets its bookkeeping. */
  private endPullLoop(id: string) {
    const state = this.pullLoops.get(id);
    if (!state) {
      if (!this.entries.has(id)) {
        this.live.delete(id);
        this.deferredOutput.delete(id);
      }
      return;
    }
    state.draining = true;
    state.wake?.();
  }

  /** End pull bookkeeping for a session that has exited without a terminal
   * (called from the exit hook). Its loop is not stopped outright: it drains
   * the backend's last bytes first (`endPullLoop`) and then stops itself. An
   * entry's own teardown goes through `closeTerminal`. */
  forgetSession(id: string) {
    if (this.entries.has(id)) return;
    if (this.pullLoops.has(id)) {
      this.endPullLoop(id);
      return;
    }
    this.deferredOutput.delete(id);
  }

  /** Stop every session's pull loop (used when the manager is going away —
   * the `#terminals` container unmounting, or tests tearing one down). */
  stopAllPullLoops() {
    // Close and wake every loop ever started — including ones already
    // removed from `pullLoops` while parked in `waitPull`/`resyncPull` —
    // before dropping them, so none keeps its timer/poll alive after the
    // map (and `allPullLoops`) is cleared.
    for (const state of this.allPullLoops) {
      state.closed = true;
      state.wake?.();
    }
    this.pullLoops.clear();
    this.allPullLoops.clear();
  }

  /** Scan a decoded output chunk for known opencode2 upstream errors and, on
   * first sight, surface a friendly "update opencode2" hint. Lightweight
   * diagnostic only — no attempt to parse or recover the provider stream.
   *
   * Gated on the current harness being `opencode2` so Claude/legacy-opencode
   * output never trips a false positive; the marker itself is then matched
   * against a rolling tail of decoded text so a marker split across two PTY
   * chunks still lands. */
  private checkOpencode2Hint(id: string, bytes: Uint8Array) {
    if (this.hintedSessions.has(id)) return;
    if (useStore.getState().settings.harness !== "opencode2") return;

    const text = new TextDecoder().decode(bytes);
    const tail = `${this.hintBuffers.get(id) ?? ""}${text}`.slice(
      -OPENCODE2_HINT_BUFFER,
    );
    this.hintBuffers.set(id, tail);

    const hint = detectOpencode2Hint(tail);
    if (hint) {
      this.hintedSessions.add(id);
      this.hintBuffers.delete(id);
      showWarning({ ...hint, subject: id });
    }
  }

  async stop(id: string) {
    try {
      await invoke("kill_session", { id });
    } catch {
      /* already gone */
    }
  }

  /** Insert `text` into the active session's input without submitting it —
   * used by "attach this to the agent" actions (Linear tickets) where the
   * user still wants to type their own instruction before pressing Enter.
   * Returns false when there's no active session. */
  insertToActive(text: string): boolean {
    if (!this.activeId) return false;
    const entry = this.entries.get(this.activeId);
    if (!entry) return false;
    entry.term.paste(text);
    entry.term.focus();
    return true;
  }

  /** Submit a generated one-line prompt to a specific session: echo it into
   * that session's terminal (`term.paste`) so the injected prompt is visible
   * even though the agent TUI runs in raw mode, then confirm the Enter
   * keystroke reached the backend. Targets `id` directly rather than the
   * active terminal, which has no id while the agent pane is hidden (another
   * tab showing), and reports a failed write instead of swallowing it. Used
   * by the "add to chat" actions via `lib/agent-chat.ts`. */
  async submitTo(id: string, text: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (!entry) return false;
    try {
      entry.term.paste(text);
      await invoke("write_session", { id, data: "\r" });
      return true;
    } catch {
      return false;
    }
  }

  /** Queue `text` to be pasted into session `id`'s terminal input — without
   * submitting it — once that session is ready for input. Used to seed a new
   * project's scaffold brief: it's pasted once output proves the agent's own
   * input loop is live, so the paste can't land while the tty is still in
   * canonical mode (where it would be echoed and held as a line rather than
   * reaching the TUI). The user reviews the text and presses Enter.
   *
   * The queue is self-healing: besides the first-output flush, a prefill
   * queued *after* this session's terminal has already attached and flushed
   * is released on the next `show()`. That covers the real startup race —
   * `createWorktree` fire-and-forgets `startAgent`, so `attach_session` (and
   * its one-shot flush) can complete before the caller gets here, and the
   * agent may never emit another chunk soon enough to flush it. */
  prefillWhenReady(id: string, text: string): void {
    if (!text) return;
    this.pendingPrefills.set(id, text);
    // Attached already? Release on the next tick rather than waiting on output
    // that may not come. `flushPrefill` needs an entry, so hide-and-show or an
    // already-visible terminal both qualify; if neither, the normal
    // first-output path will handle it when the session actually starts.
    if (this.entries.has(id)) this.flushPrefill(id);
  }

  /** Paste a queued [`prefillWhenReady`] text once `id`'s terminal exists. */
  private flushPrefill(id: string): void {
    const text = this.pendingPrefills.get(id);
    if (!text) return;
    const entry = this.entries.get(id);
    if (!entry) return;
    this.pendingPrefills.delete(id);
    // `paste` goes through xterm's bracketed-paste path, which is exactly the
    // Ctrl+V semantics the user would use — so a multi-line brief can't submit
    // itself halfway through.
    entry.term.paste(text);
  }

  /** Remove the inline "Restart" button for `id`, if one is showing. */
  private clearRestartOverlay(id: string) {
    const entry = this.entries.get(id);
    if (!entry?.restartBtn) return;
    entry.restartBtn.remove();
    entry.restartBtn = undefined;
  }

  /** Show an inline "Restart" button over `id`'s terminal pane after a
   * non-deliberate exit (crash or the process just ending on its own) — a
   * one-click way to resume instead of switching to the toolbar. */
  private showRestartOverlay(id: string, entry: TermEntry) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn primary restart-overlay";
    btn.textContent = "Restart";
    btn.addEventListener("click", () => {
      this.clearRestartOverlay(id);
      this.onRestart?.(id);
    });
    entry.container.appendChild(btn);
    entry.restartBtn = btn;
  }

  /** Grow every terminal's font size by one step (e.g. Ctrl/Cmd +). */
  increaseFontSize() {
    this.setFontSize(this.fontSize + 1);
  }

  /** Shrink every terminal's font size by one step (e.g. Ctrl/Cmd -). */
  decreaseFontSize() {
    this.setFontSize(this.fontSize - 1);
  }

  /** Reset every terminal's font size to the default (e.g. Ctrl/Cmd 0). */
  resetFontSize() {
    this.setFontSize(DEFAULT_FONT_SIZE);
  }

  /** Force the active terminal to refit its container. Call after anything
   * outside `SessionManager` resizes the terminal's on-screen area — e.g. a
   * sibling panel expanding/collapsing — since xterm otherwise only refits
   * on `show()`, font changes, or the window `resize` event. */
  refit() {
    this.fitActive();
  }

  /** Force the active terminal to fully repaint, without touching its
   * buffer content or scrollback — a manual fix for the occasional WebGL
   * rendering glitch (stale/garbled glyphs) that a `resize`/refit doesn't
   * clear on its own. Clears the WebGL texture atlas (if that renderer is
   * active) and asks xterm to redraw every row. */
  repaintActive() {
    if (!this.activeId) return;
    const entry = this.entries.get(this.activeId);
    if (!entry) return;
    try {
      entry.webgl?.clearTextureAtlas();
    } catch {
      // Addon may already be disposed after a context-loss fallback.
    }
    entry.term.refresh(0, entry.term.rows - 1);
  }

  /** Ask the running corral app for a diagnostic report of the active agent
   * terminal: the harness events this SessionManager has seen (in arrival
   * order, with the screen state each arrived in) plus the terminal's actual
   * screen. Written to a file, so a visually wrong screen ("text printed in
   * the wrong place") can be checked against the chunks that built it —
   * whether an event was missed, replayed twice, or trimmed.
   *
   * The screen is read through xterm's public `IBuffer` API because xterm 6
   * dropped the `log_text` / `log_lines_as_html` capture views that 5.5 had;
   * `getCell` preserves the full cell grid (including trailing spaces, which
   * `translateToString(true)` trims), and `isWrapped` marks carried rows.
   *
   * Not a code-only `.ts` helper on purpose: it reads the live terminal
   * instances, which only exist here. See `dump_session_terminal` in
   * `commands/session.rs`. */
  async dumpActive(): Promise<string | null> {
    if (!this.activeId) return null;
    const entry = this.entries.get(this.activeId);
    if (!entry) return null;
    const report = {
      id: this.activeId,
      terminal: {
        cols: entry.term.cols,
        rows: entry.term.rows,
        lastRowsSent: entry.lastRows ?? null,
        lastColsSent: entry.lastCols ?? null,
        webgl: !!entry.webgl,
        renderedSize: {
          width: this.termsEl.clientWidth,
          height: this.termsEl.clientHeight,
        },
      },
      events: this.debugLog.events,
      lines: bufferLines(entry.term),
    };
    try {
      const path = await invoke("dump_session_terminal", {
        report: JSON.stringify(report, null, 1),
      });
      showSuccess(`Terminal report written to ${path}`);
      return path;
    } catch (err) {
      showError({
        title: "Couldn't write the terminal report",
        output: err,
      });
      return null;
    }
  }

  /** Record one harness event for [`dumpActive`], stamped with the screen
   * state it arrived in. `payload` is the full base64 body for output events
   * (kept under the log's byte budget) so the exact stream can be replayed. */
  private debugEvent(
    kind: string,
    detail: Record<string, unknown>,
    payload?: string,
  ) {
    const entry = this.activeId ? this.entries.get(this.activeId) : undefined;
    const rec: Record<string, unknown> = {
      at: performance.now().toFixed(1),
      kind,
      detail,
      screen: entry ? `${entry.term.cols}x${entry.term.rows}` : null,
    };
    if (payload != null) {
      rec.payload = payload;
      this.debugLog.bytes += payload.length;
      this.debugLog.trimPayloads();
    }
    this.debugLog.push(rec);
  }

  /** Every write to a terminal goes through here, so the dump records the
   * exact order and source (live event, attach scrollback, exit marker, …)
   * of what xterm was handed. */
  private writeTerm(entry: TermEntry, data: Uint8Array | string, src: string) {
    const len = data.length;
    this.debugEvent("write", {
      src,
      len,
      head:
        typeof data === "string"
          ? this.debugText(
              new Uint8Array([...data].map((c) => c.charCodeAt(0))),
            )
          : this.debugText(data),
    });
    entry.term.write(data);
  }

  /** Escape a chunk's leading bytes for the event log: control characters
   * as `\x1b`, `\r`, … so a dropped or doubled sequence is visible at a
   * glance. */
  private debugText(bytes: Uint8Array): string {
    let out = "";
    for (const byte of bytes.subarray(0, 120)) {
      out +=
        byte < 0x20 || byte === 0x7f
          ? `\\x${byte.toString(16).padStart(2, "0")}`
          : String.fromCharCode(byte);
    }
    return out;
  }

  /** Set every terminal's font size directly (e.g. from the settings page). */
  setFontSize(size: number) {
    const clamped = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, size));
    if (clamped === this.fontSize) return;
    this.fontSize = clamped;
    this.onFontSizeChange?.(clamped);
    for (const entry of this.entries.values()) {
      entry.term.options.fontSize = clamped;
    }
    this.fitActive();
  }

  /** Set every terminal's font family directly (e.g. from the settings
   * page). An empty string resets to the built-in monospace fallback. */
  setFontFamily(family: string) {
    const trimmed = family.trim();
    const applied = resolveTerminalFontFamily(trimmed);
    if (applied === this.fontFamily) return;
    this.fontFamily = applied;
    this.onFontFamilyChange?.(trimmed);
    for (const entry of this.entries.values()) {
      entry.term.options.fontFamily = applied;
    }
    this.fitActive();
  }

  private async createTerminal(id: string) {
    const container = document.createElement("div");
    container.className = "term-pane xterm-fit h-full";
    this.termsEl.appendChild(container);

    const { term, fit } = createLinkedTerminal({
      fontFamily: this.fontFamily,
      fontSize: this.fontSize,
      cursorBlink: true,
      theme: THEME,
    });
    term.open(container);
    const webgl = loadRenderer(term);
    term.attachCustomKeyEventHandler((e) => this.handleKeyEvent(id, e));
    term.onData((data) => this.send(id, data));
    // Created before `attach_session` resolves, so live output that lands in
    // the meantime is parked (see `attaching`) and flushed after the attach
    // scrollback below.
    const entry: TermEntry = { term, fit, container, webgl, attaching: true };
    this.entries.set(id, entry);
    this.onTerminalsChanged?.();

    // The attach replays the scrollback (both transports) and, on the pull
    // transport, pins the pull loop's baseline to `total_output` — a loop
    // may already be running for a session tracked before its terminal
    // existed; if not, one starts here (see `finishPullAttach`).
    await this.attachInto(id, entry);
  }

  /** Pull transport's attach completion: replay the scrollback (a plain
   * write — the pull loop starts at `total_output`, so there is no overlap
   * arithmetic) and set the pull baseline to the attach's byte position. */
  private finishPullAttach(id: string, entry: TermEntry, attach: Attach) {
    const attachSeq = attach.info?.session_seq;
    const total = attach.total_output ?? attach.buffer.length;
    const trimmed =
      attach.total_output != null && attach.total_output > attach.buffer.length;
    // A re-attach onto a terminal that already shows the previous spawn's
    // screen does not replay the new spawn's whole scrollback on top of it
    // (the event path has the same rule: only a brand-new entry writes the
    // scrollback; a replacement's output paints over the old screen). The
    // loop starts at `total`, so nothing is missed.
    const reattachOnExisting = entry.reattaching === true;
    if (attach.buffer.length && !reattachOnExisting) {
      this.writeTerm(entry, new Uint8Array(attach.buffer), "attach-scrollback");
    }
    // The terminal now holds everything up to `total` of `attachSeq`'s
    // stream: reset the live bookkeeping to it (the loop's UTF-8 carry and
    // counters start clean from this point) and point the loop at it. No
    // loop yet (first attach, on the pull transport) starts here with the
    // baseline; its `seq` is pinned even when the reply carried none (tests),
    // so the first reply can't look like a spawn change.
    const live = freshStream(attachSeq);
    live.received = total;
    this.live.set(id, live);
    // A loop that exists was created either by `trackSession` (an unshown
    // session) or by a previous attach; a brand-new loop created just below
    // starts with a null baseline, so it pins to this attach's position.
    const existingLoop = this.pullLoops.has(id);
    this.ensurePullLoop(id, attachSeq ?? this.pullLoops.get(id)?.seq);
    const state = this.pullLoops.get(id);
    if (state) {
      if (attachSeq != null) state.seq = attachSeq;
      // Pin the loop to this stream's position. On a re-attach onto an
      // existing terminal the loop may be behind `total`: the bytes
      // [offset, total) of the new spawn are unread, and the backend's pull
      // backlog (trimmed at 4 MiB) is the only copy, so keep the lower
      // offset and let the loop pull up to `total` rather than skipping the
      // gap. An offset past `total` belongs to the previous spawn: clamp it.
      // A brand-new loop (no previous session) starts at `total` too.
      const freshLoop = !existingLoop;
      if (freshLoop || state.offset == null || state.offset > total) {
        state.offset = total;
      }
      state.generation += 1;
    }
    entry.attaching = false;
    entry.reattaching = false;
    if (attach.buffer.length) this.flushPrefill(id);
    // `needsRepaint` is consumed by `show()` (or `reannounceSize` for a
    // visible terminal) — set it exactly as the event path's attach would.
    if (trimmed) entry.needsRepaint = true;
    this.debugEvent("attach", {
      bytes: attach.buffer.length,
      head: this.debugText(new Uint8Array(attach.buffer.slice(0, 120))),
    });
    state?.wake?.();
  }

  /** The attach half of `createTerminal`: fetch the backend scrollback and
   * (on the legacy event transport) the overlap arithmetic for in-flight
   * `session-output` events. On the pull transport it replays the scrollback
   * and pins the pull loop's baseline to `total_output` — the loop never
   * overlaps the scrollback because it starts reading exactly there. */
  private async attachInto(id: string, entry: TermEntry) {
    try {
      let attach: Attach;
      let receivedAtCall: number;
      let attachSeq: number | undefined;
      // A replacement racing the attach costs one extra round-trip; a bounded
      // loop keeps a stuck backend (always answering with an outdated seq)
      // from spinning forever — the terminal then simply shows live output.
      for (let attempt = 0; ; attempt++) {
        // Bytes of the tracked spawn already dispatched before this attach
        // call (see the overlap arithmetic below). Events that arrive during
        // the await are parked in `deferredOutput`, not counted here;
        // `callSeq` is the spawn those bytes belong to, so a reply naming a
        // different spawn means tracking moved on mid-flight and we ask
        // again for the current one.
        const before = this.live.get(id);
        receivedAtCall = before?.received ?? 0;
        const callSeq = before?.seq;
        attach = await invoke("attach_session", { id });
        // `dispose()` ran while the attach was in flight: the entry it was
        // attaching (if any) is already disposed and removed, so don't write
        // into it or re-register stream/loop state.
        if (this.disposed) return;
        attachSeq = attach.info?.session_seq;
        const trackedNow = this.live.get(id)?.seq;
        // The reply describes whichever spawn the backend held when it was
        // assembled. If tracking moved on to a different spawn while this
        // attach was in flight (a new session started, or its first event
        // arrived), the reply's scrollback and byte position belong to the
        // other spawn: ask again for the current one. Tracking starting
        // from nothing mid-flight is not a conflict — the reply's own seq
        // then becomes the spawn tracked below.
        if (
          trackedNow != null &&
          trackedNow !== callSeq &&
          trackedNow !== attachSeq
        ) {
          if (attempt < 4) continue;
          // Still stale after retrying: don't paint another spawn's
          // scrollback; the terminal shows live output only.
          entry.attaching = false;
          this.pullLoops.get(id)?.wake?.();
          return;
        }
        break;
      }
      if (this.usePullTransport) {
        this.finishPullAttach(id, entry, attach);
        return;
      }
      const stream = this.live.get(id);
      // Tracking was started provisionally by events that arrived while the
      // first attach was in flight (no spawn was known yet, so `acceptsEvent`
      // accepted the first seq it saw). If that seq is not the spawn the
      // backend holds now, those events were another spawn's (a replaced
      // session racing the attach): forget them so their bytes neither count
      // toward `received` nor get parked after the wrong scrollback.
      if (
        attachSeq != null &&
        stream?.seq != null &&
        stream.seq !== attachSeq
      ) {
        this.resetStream(id, attachSeq);
        receivedAtCall = 0;
        const parked = this.deferredOutput.get(id);
        if (parked) {
          // Drop the provisional spawn's chunks; keep unattributed ones
          // (old-backend convention: they belong to whatever is attached).
          const kept = parked.filter(
            (chunk) => chunk.seq == null || chunk.seq === attachSeq,
          );
          if (kept.length > 0) this.deferredOutput.set(id, kept);
          else this.deferredOutput.delete(id);
        }
      }
      // No event has identified the spawn yet (e.g. the terminal was
      // attached to a session that has been producing output before this
      // webview existed): the bookkeeping starts at the attach's spawn.
      // Whatever stream state exists for this id already belongs to it.
      const live = stream ?? freshStream();
      this.live.set(id, live);
      if (attachSeq != null && live.seq == null) live.seq = attachSeq;
      // The scrollback covers the stream up to `total_output`; chunks that
      // arrived during the await are parked in `deferredOutput` and are
      // flushed after it. Bytes the snapshot already contains whose events
      // hadn't been dispatched when it was taken (the backend queues each
      // `session-output` event on the main loop after pushing to its
      // scrollback) are dropped from the front of that queue so they aren't
      // written twice: `overlap` is how many bytes of this spawn's stream the
      // snapshot covers beyond what was already dispatched before the call.
      // The parked chunks of this spawn cover what arrived during the await;
      // whatever overlap is left after them (`remainder`) belongs to events
      // still in flight — later chunks of this spawn — and is skipped from
      // their front (`live.skip`). It can never exceed those in-flight
      // bytes: everything above `receivedAtCall` is either parked here or
      // not yet delivered. A snapshot behind what has already been written
      // (the attach reply raced newer events) clamps to no overlap.
      const snapshotBytes = attach.total_output ?? receivedAtCall;
      const overlap = Math.max(0, snapshotBytes - receivedAtCall);
      // Only chunks of this attach's spawn take part in the overlap: a stale
      // spawn's parked bytes were already dropped by `trackSession` /
      // `acceptsEvent`, and anything older must never be written here.
      const pending = this.deferredOutput.get(id) ?? [];
      const own: DeferredChunk[] = [];
      const other: DeferredChunk[] = [];
      for (const chunk of pending) {
        if (chunk.seq == null || attachSeq == null || chunk.seq === attachSeq) {
          own.push(chunk);
        } else {
          other.push(chunk);
        }
      }
      const { complete, remainder } = dropPrefix(
        own.map((chunk) => chunk.bytes),
        overlap,
      );
      if (other.length > 0) this.deferredOutput.set(id, other);
      else this.deferredOutput.delete(id);
      // The overlap left after the parked chunks: bytes in the snapshot
      // whose events are still in flight, dropped from their front as they
      // arrive (see `LiveStream.skip`).
      if (remainder > 0) live.skip += remainder;
      const attached = this.entries.get(id);
      if (attached) attached.attaching = false;
      // The scrollback is the backend's capped ring: when it has been trimmed
      // (`total_output` exceeds its length) it is only a suffix of the
      // stream, and a TUI's diff-painted frames can't rebuild the screen from
      // it — the missing prefix painted cells that no later frame rewrites.
      // After writing it (and the parked chunks), ask the TUI for a full
      // repaint by nudging the PTY size: SIGWINCH makes a full-screen TUI
      // repaint every cell. `nudgeRepaint` restores the size the fit had
      // already sent, so the 1-row detour is invisible.
      const trimmed =
        attach.total_output != null &&
        attach.total_output > attach.buffer.length;
      if (attach.buffer.length) {
        this.writeTerm(
          entry,
          new Uint8Array(attach.buffer),
          "attach-scrollback",
        );
      }
      for (const chunk of complete) {
        this.writeTerm(entry, chunk, "attach-deferred");
      }
      // Release a queued scaffold brief only when this attach's scrollback
      // shows the session has already produced output: an empty screen says
      // nothing about the child being ready to read input, and the next
      // `session-output` flushes it (the listener runs `flushPrefill` on
      // every event, including one that arrives while attaching).
      if (attach.buffer.length) {
        this.flushPrefill(id);
      }
      if (trimmed) entry.needsRepaint = true;
      this.debugEvent("attach", {
        bytes: attach.buffer.length,
        head: this.debugText(new Uint8Array(attach.buffer.slice(0, 120))),
      });
    } catch (err) {
      if (this.usePullTransport) {
        // Pull transport: the scrollback simply isn't available (yet). Clear
        // `reattaching` so the loop's own retry (`attaching` + `offset ==
        // null`, see `runPullLoop`) kicks in on its next iteration instead of
        // sleeping behind a flag nobody clears.
        entry.reattaching = false;
        this.pullLoops.get(id)?.wake?.();
        return;
      }
      const failed = this.entries.get(id);
      if (failed) failed.attaching = false;
      // No scrollback is coming: flush whatever was parked while attaching
      // first (it preceded the failure), then the error marker.
      for (const chunk of this.deferredOutput.get(id) ?? []) {
        this.writeTerm(entry, chunk.bytes, "attach-deferred");
      }
      this.deferredOutput.delete(id);
      this.writeTerm(
        entry,
        `\x1b[31mfailed to attach: ${err}\x1b[0m\r\n`,
        "attach-error",
      );
    }
  }

  /** Re-send `entry`'s already-fitted current size to `resize_session`,
   * bypassing `fitActive`'s dedup (the size hasn't changed — only whether
   * the child actually received it has). See `TermEntry.resizeReannounced`. */
  private reannounceSize(id: string, entry: TermEntry) {
    const { rows, cols } = entry.term;
    entry.lastRows = rows;
    entry.lastCols = cols;
    this.ptyCall(id, "resize_session", { rows, cols });
  }

  /** Make the TUI repaint its whole screen once: resize the PTY by one row
   * and straight back. A full-screen TUI treats SIGWINCH as "the terminal
   * changed" and redraws everything, which is what recovers a screen that
   * was built from a trimmed scrollback suffix (see `createTerminal`). The
   * entries' cached size is the fitted size the PTY already had, so the
   * end state matches it. */
  private nudgeRepaint(id: string, entry: TermEntry) {
    const rows = entry.lastRows ?? entry.term.rows;
    const cols = entry.lastCols ?? entry.term.cols;
    // A zero-row request would be clamped by the PTY layer; a 1-row terminal
    // has nothing to nudge (and the cap is far above it anyway).
    const detour = rows > 1 ? rows - 1 : rows + 1;
    this.ptyCall(id, "resize_session", { rows: detour, cols });
    this.ptyCall(id, "resize_session", { rows, cols });
  }

  private fitActive() {
    if (!this.activeId) return;
    const entry = this.entries.get(this.activeId);
    if (!entry) return;
    // A hidden pane (a non-Agent tab, or the settings panel) measures 0×0 —
    // `fit()` would then drive the terminal down to xterm's 1×1 minimum and
    // resize the live PTY to match for a frame. Skip; `show()` and the
    // ResizeObserver both refit once it's visible again.
    if (this.termsEl.clientWidth === 0 || this.termsEl.clientHeight === 0) {
      return;
    }
    try {
      entry.fit.fit();
    } catch {
      return;
    }
    const { rows, cols } = entry.term;
    // Skip the round-trip (and the PTY SIGWINCH it triggers, which makes
    // claude redraw and momentarily looks like fresh agent activity) when
    // the size hasn't actually changed — e.g. just switching which already-
    // correctly-sized terminal is visible.
    if (entry.lastRows === rows && entry.lastCols === cols) return;
    entry.lastRows = rows;
    entry.lastCols = cols;
    this.ptyCall(this.activeId, "resize_session", { rows, cols });
  }
}

/**
 * GPU-accelerated rendering makes typing feel instant; xterm's default DOM
 * renderer redraws via the CPU and lags noticeably under webkit2gtk. Falls
 * back to the default renderer if WebGL is unavailable or the context drops.
 */
function loadRenderer(term: Terminal): WebglAddon | undefined {
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => {
      console.warn(
        "[corral] webgl context lost, falling back to default renderer",
      );
      webgl.dispose();
    });
    term.loadAddon(webgl);
    narrowSyncOutputRefresh(term);
    console.info("[corral] webgl renderer active");
    return webgl;
  } catch (err) {
    console.warn(
      "[corral] webgl renderer unavailable, using default renderer",
      err,
    );
    return undefined;
  }
}

/** TUI frames wrapped in DEC private mode 2026 (synchronized output) repaint
 * the WHOLE viewport on their closing `CSI ? 2026 l`. Each frame is just
 * `?2026h ?25l <cursor> <glyph> ?25h ?2026l` — one character — yet xterm's
 * InputHandler answers the close with `refresh(0, rows - 1)`, which merges
 * with any rows buffered for the frame and turns a 1-row diff into an
 * all-rows render. opencode emits one such frame per keystroke (echo), and
 * at a 57-row WebGL grid that all-rows repaint per key is the typing lag.
 *
 * The rows the frame actually changed are known when the close arrives (the
 * InputHandler's DirtyRowTracker has the printed rows, the synchronized-
 * output buffer holds rows from earlier chunks of the frame) plus the cursor
 * row. Narrow the full-viewport refresh to those, redraw-only, so the
 * WebGL renderer repaints only the diff rows.
 *
 * A `refresh(0, rows - 1)` from any other source (alt-screen switch, reset,
 * resize, manual repaint) does not follow a sync-mode close and is left
 * alone. xterm exposes none of this (`refreshRows`, `_syncOutputHandler`,
 * `_inputHandler`, `_dirtyRowTracker`, `decPrivateModes` are internal), so
 * this wraps the live instances on the terminal's private core; if a future
 * xterm renames them, it degrades to the old behaviour (no narrowing) rather
 * than breaking. */
export function narrowSyncOutputRefresh(term: Terminal) {
  type DirtyRange = { start?: number; end?: number };
  const core = (
    term as unknown as {
      _core?: {
        _renderService?: Record<string, unknown> & {
          refreshRows?: (
            start: number,
            end: number,
            isRedrawOnly?: boolean,
          ) => void;
          _syncOutputHandler?: {
            _isBuffering?: boolean;
            _start?: number;
            _end?: number;
          };
        };
        _inputHandler?: Record<string, unknown> & {
          parse?: (...args: unknown[]) => unknown;
          _dirtyRowTracker?: DirtyRange;
        };
        _bufferService?: {
          buffer?: { ybase?: number; ydisp?: number };
        };
        coreService?: {
          decPrivateModes?: Record<string, unknown>;
          reset?: () => void;
        };
      };
    }
  )._core;
  const rs = core?._renderService;
  const ih = core?._inputHandler;
  const dp = core?.coreService?.decPrivateModes;
  const buf = core?._bufferService?.buffer;
  if (
    !rs ||
    typeof rs.refreshRows !== "function" ||
    !ih ||
    typeof ih.parse !== "function" ||
    !dp ||
    !buf
  ) {
    return;
  }
  const sync = rs._syncOutputHandler;

  // `?2026l` flips decPrivateModes.synchronizedOutput true -> false and then
  // fires the full refresh, so watch that property to tell a sync-mode
  // close apart from any other full refresh.
  let syncOn = Boolean(dp.synchronizedOutput);
  let syncClosed = false;
  const watchSyncMode = (modes: Record<string, unknown>) => {
    syncOn = Boolean(modes.synchronizedOutput);
    Object.defineProperty(modes, "synchronizedOutput", {
      configurable: true,
      enumerable: true,
      get: () => syncOn,
      set: (value: unknown) => {
        const next = Boolean(value);
        if (syncOn && !next) syncClosed = true;
        syncOn = next;
      },
    });
  };
  watchSyncMode(dp);
  // `reset()` swaps in a fresh decPrivateModes object; watch that one too.
  const cs = core?.coreService;
  if (cs && typeof cs.reset === "function") {
    const origReset = cs.reset.bind(cs);
    cs.reset = () => {
      origReset();
      if (cs.decPrivateModes) watchSyncMode(cs.decPrivateModes);
    };
  }

  let inParse = false;
  const origParse = ih.parse.bind(ih);
  ih.parse = (...args: unknown[]) => {
    inParse = true;
    try {
      return origParse(...args);
    } finally {
      inParse = false;
    }
  };

  // Last cursor row drawn before the current sync frame: the WebGL renderer
  // paints the cursor as a separate quad and only clears the row the cursor
  // leaves if that row is repainted, so a frame that moves the cursor off a
  // row it does not dirty must repaint the old row too.
  let lastCursorRow = term.buffer.active.cursorY;

  const origRefreshRows = rs.refreshRows.bind(rs);
  rs.refreshRows = (
    start: number,
    end: number,
    isRedrawOnly: boolean = false,
  ) => {
    const fullViewport = !isRedrawOnly && start === 0 && end === term.rows - 1;
    if (fullViewport && syncClosed) {
      syncClosed = false;
      const rows = term.rows - 1;
      const cursorRow = term.buffer.active.cursorY;
      // The frame can move the cursor off a row it doesn't dirty; WebGL draws
      // the cursor as its own quad, so repaint where it was as well as where
      // it is. (The dirty tracker alone isn't enough: its range starts at the
      // parse-start cursor row, which for a multi-chunk frame is already the
      // new position.)
      let a = Math.min(cursorRow, lastCursorRow);
      let b = Math.max(cursorRow, lastCursorRow);
      lastCursorRow = cursorRow;
      const tracker = inParse ? ih._dirtyRowTracker : undefined;
      if (tracker && tracker.start != null && tracker.end != null) {
        const offset = (buf.ybase ?? 0) - (buf.ydisp ?? 0);
        const s0 = Math.max(0, Math.min(rows, tracker.start + offset));
        const e0 = Math.max(0, Math.min(rows, tracker.end + offset));
        a = Math.min(a, s0);
        b = Math.max(b, e0);
      }
      if (sync?._isBuffering) {
        a = Math.min(a, sync._start ?? 0);
        b = Math.max(b, sync._end ?? rows);
      }
      origRefreshRows(a, b, true);
      return;
    }
    lastCursorRow = term.buffer.active.cursorY;
    origRefreshRows(start, end, isRedrawOnly);
  };
}

/** Encode raw RGBA pixels (as returned by the clipboard plugin) to PNG bytes via canvas. */
async function rgbaToPng(
  rgba: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.putImageData(
    new ImageData(new Uint8ClampedArray(rgba), width, height),
    0,
    0,
  );
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("canvas.toBlob failed"))),
      "image/png",
    ),
  );
  return new Uint8Array(await blob.arrayBuffer());
}

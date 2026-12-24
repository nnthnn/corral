import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { openUrl } from "@tauri-apps/plugin-opener";
import { clsx } from "clsx";
import { ExternalLink, Play, Square, SquareTerminal } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { incrementalLocalUrlScan, type LocalUrl } from "../lib/local-urls";
import { NaturalLog } from "../lib/log-scroll";
import {
  decodeSnapshot,
  drainOutput,
  EMPTY_OUTPUT,
  MAX_RUN_OUTPUT_BYTES,
  outcomeUnknown,
  reconcileReattach,
} from "../lib/output-buffer";
import {
  clearPaneError,
  reportPaneError,
  usePaneError,
} from "../lib/pane-errors";
import { missingLogDetail, stopRun } from "../lib/run";
import { invoke } from "../lib/tauri";
import {
  applyTerminalFont,
  attachCopyOnCtrlC,
  createLinkedTerminal,
  resolveTerminalFontFamily,
} from "../lib/terminal";
import { THEME } from "../session";
import { type PaneError, useStore } from "../store";
import type { RunTarget, RunTargets, Worktree } from "../types";
import { wtId } from "../utils";
import { Button } from "./Button";
import { PaneErrorBanner, PaneErrorFill } from "./PaneError";
import { PANE_BUTTON, PaneState, PaneToolbar } from "./PaneToolbar";
import styles from "./RunPanel.module.css";
import { Tooltip } from "./Tooltip";

/** Stable empty row for worktrees with no justfile/package scripts, so the
 * `targets` value doesn't get a new identity on every render. */
const EMPTY_TARGETS: RunTargets = { source: null, targets: [] };

/** Fetch `id`'s retained run output from the backend when the store's
 * entry is missing or may be stale (see the reattach effect's comment), and
 * report a failure in the Run pane. Module-level, so the pane's retry runs
 * the same code as the mount. */
function loadRunOutput(id: string): void {
  const before = useStore.getState().run.get(id);
  const needsFetch = !before || before.running || before.exit_code === null;
  if (!needsFetch) return;
  invoke("get_run_output", { key: id })
    .then((wire) => {
      const next = reconcileReattach(
        before,
        useStore.getState().run.get(id),
        decodeSnapshot(wire),
        MAX_RUN_OUTPUT_BYTES,
      );
      if (!next) return;
      const run = new Map(useStore.getState().run);
      run.set(id, next);
      useStore.setState({ run });
    })
    .catch((err) =>
      reportPaneError("run", id, {
        title: "Run output didn't load",
        detail: missingLogDetail("The run", before),
        output: err,
        retry: "reload",
      }),
    );
}

/** Size the command box to its content, up to the `max-height` the stylesheet
 * (`.command-box`) allows, after which it scrolls. `height: auto` first, or a
 * shrinking command keeps the taller box's min-height. */
function autoGrowCommand(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

/** The Run tab's content for the currently selected worktree — a persistent
 * command input plus a read-only terminal streaming a long-lived dev-server
 * process (e.g. `pnpm dev`), started/stopped only by explicit user action
 * (never tied to the agent session's own lifecycle). See
 * `src-tauri/src/commands/run.rs` for the backend side, a thin wrapper over
 * the same one-shot-PTY core `provision.rs`'s Setup panel uses
 * (`pty_process.rs`). Unlike Setup, there's no collapse/expand here — this
 * is a dedicated tab, not a strip docked under the agent terminal. */
export function RunPanel({ wt }: { wt: Worktree }) {
  const id = wtId(wt);
  const state = useStore((s) => s.run.get(id));
  const fontFamily = useStore((s) => s.settings.terminal_font_family);
  const fontSize = useStore((s) => s.settings.terminal_font_size);
  // Keyed by worktree id, not a single string — remembers what the user
  // typed (or the auto-detected prefill) per worktree across tab/worktree
  // switches, since RunPanel stays mounted (just hidden) rather than
  // unmounting when the Run tab isn't active.
  const [commandByWtId, setCommandByWtId] = useState(
    () => new Map<string, string>(),
  );
  const command = commandByWtId.get(id) ?? "";
  function setCommand(value: string) {
    setCommandByWtId((prev) => new Map(prev).set(id, value));
  }
  // One-click targets per worktree: the justfile's public recipes, or (when
  // there's no justfile) the package.json scripts. Refetched on every view of
  // a worktree id (not just the first) so edits to either file show up after
  // switching away and back; the map keeps the previous list visible during
  // the refetch instead of flickering.
  const [targetsByWtId, setTargetsByWtId] = useState(
    () => new Map<string, RunTargets>(),
  );
  const targets = targetsByWtId.get(id) ?? EMPTY_TARGETS;
  // The last target clicked in each worktree, so its chip can stay highlighted
  // as a visual bookmark. Kept per worktree id like the command map; purely
  // in-memory (the run_command saved by `start_run` still pre-fills the input
  // after a restart).
  const [lastTargetByWtId, setLastTargetByWtId] = useState(
    () => new Map<string, string>(),
  );
  const lastTarget = lastTargetByWtId.get(id) ?? null;
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  /** The log viewer's box, for Escape to hand focus back to. */
  const logRef = useRef<HTMLDivElement | null>(null);
  // Local dev-server URLs printed by the run, for the "Open" button in the
  // toolbar. Derived from the retained log text rather than a dedicated
  // backend port sniffer: a dev server announces its URL in its banner, and
  // the text is already here. `scanRef` keeps an incremental scanner per
  // worktree (see `incrementalLocalUrlScan`) so each output chunk costs the
  // chunk, not the whole log; the latest URL is kept in state for the
  // button and dropped when a fresh run replaces the buffer.
  const [localUrl, setLocalUrl] = useState<LocalUrl | null>(null);
  const scanRef = useRef<{
    id: string;
    /** How many bytes the retained window had dropped when the scan last
     * ran (`state.dropped`). Once the 1 MB cap trims, the window's start
     * moves (`dropped` grows) while `output.length` stays at the cap; the
     * scan restarts then, because its carried tail sat at the old boundary. */
    dropped: number;
    /** How many bytes of the current retained window the scan has already
     * been fed (index into `state.output`). Normally the window's length. */
    fed: number;
    scan: (chunk: string) => LocalUrl | null;
    /** Persistent UTF-8 decoder for the scan: a multi-byte character split
     * across two PTY reads has to be decoded as one sequence, not as two
     * replacement characters (which would corrupt a non-ASCII URL path). */
    decoder: TextDecoder;
  } | null>(null);
  const termRef = useRef<{
    term: Terminal;
    fit: FitAddon;
    written: number;
    /** The retained bytes the terminal currently shows — the source the
     * natural-width layout measures to decide how wide the terminal must
     * be. */
    source: string;
    /** Persistent UTF-8 decoder for `source`, so a multi-byte character
     * split across two reads isn't turned into two replacement characters. */
    decoder: TextDecoder;
    /** Built by the resize effect below, not here: it needs the scroller
     * element that effect also observes. */
    layout: NaturalLog | null;
  } | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: seeds the per-worktree command map only on first view of `id`, not on every `commandByWtId`/`setCommand` identity change
  useEffect(() => {
    // Reattach: a panel mounted after navigating away and back has no
    // in-memory entry yet (the event listeners only ever append to an
    // existing one), so fetch the backend's retained state directly.
    //
    // Also refetch an entry that still *looks* running: the backend is the
    // authority on liveness, and a missed `run-exit` (a torn-down listener on
    // a dev reload, say) would otherwise leave the store stuck `running: true`
    // with nothing to clear it, since the entry already exists. A finished
    // entry with no exit code is fetched too — `reconcileReattach` heals the
    // code from the snapshot, and that is where "exited with code ?" comes
    // from. A finished entry that already knows its code is left alone.
    //
    // `reconcileReattach` takes the entry as it was when the fetch was issued,
    // so a run started while it was in flight is never clobbered by the older
    // answer (see its docs), and merges whatever else reached the store in
    // between. The command is `async` + `spawn_blocking` backend-side because
    // it copies up to 32MB of retained output; a blocking command would do
    // that on the GTK main thread. The snapshot's output is base64 (see
    // `decodeSnapshot`), so parsing megabytes of log numbers doesn't stall
    // the webview on every mount.
    loadRunOutput(id);
    // Always refetch (not just when the map lacks `id`), so a justfile or
    // package.json edited since this worktree was last viewed shows up. Guard
    // the shape: tests and older backends may resolve `undefined`/`null` for
    // this optional command.
    invoke("list_run_targets", { project: wt.project, feature: wt.feature })
      .then((list) => {
        setTargetsByWtId((prev) =>
          new Map(prev).set(
            id,
            list && Array.isArray(list.targets) ? list : EMPTY_TARGETS,
          ),
        );
      })
      .catch(() => {
        setTargetsByWtId((prev) => new Map(prev).set(id, EMPTY_TARGETS));
      });
    if (commandByWtId.has(id)) return;
    invoke("resolve_run_command", { project: wt.project, feature: wt.feature })
      .then((resolved) => {
        // Detection is a prompt *suggestion*, so only fill a field the user
        // hasn't typed into while it was in flight — otherwise a slow resolve
        // (git + manifest sniffing) overwrites the first few keystrokes.
        setCommandByWtId((prev) =>
          prev.get(id) ? prev : new Map(prev).set(id, resolved),
        );
      })
      .catch((err) =>
        reportPaneError("run", id, {
          kind: "warning",
          title: "Couldn't suggest a run command",
          detail: "Type the command to run instead.",
          output: err,
        }),
      );
  }, [id, wt.project, wt.feature]);

  // Create the terminal (once per worktree id) and write any newly-arrived
  // bytes in the same effect, same reasoning as `ProvisionPanel`'s
  // equivalent effect: keying only on `id` would miss writes that arrive
  // without a fresh mount, and keying only on `state.output` would miss
  // creating the terminal for a worktree that already has retained output
  // by the time this component first mounts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: id is in the deps on purpose — switching worktree must run this effect (to create the new terminal) before the resize effect below checks `termRef.current`, even when both worktrees have no state yet
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    if (!termRef.current) {
      const { term, fit } = createLinkedTerminal({
        fontFamily: resolveTerminalFontFamily(
          useStore.getState().settings.terminal_font_family,
        ),
        fontSize: useStore.getState().settings.terminal_font_size,
        cursorBlink: false,
        disableStdin: true,
        convertEol: true,
        theme: THEME,
      });
      term.open(container);
      attachCopyOnCtrlC(term);
      // No fit/resize here: the layout effect below (or the ResizeObserver,
      // once the pane is shown) applies the natural-width layout and is the
      // one that tells the PTY its size. Fitting to a hidden (`display:
      // none`) box here would measure 0×0 and tell the live run 2×1 for a
      // frame before the layout corrects it.
      // The retained bytes the terminal currently holds, so the natural-width
      // layout can measure them when it adds new output (see
      // `NaturalLog`).
      termRef.current = {
        term,
        fit,
        written: 0,
        source: "",
        decoder: new TextDecoder(),
        layout: null,
      };
    }

    const entry = termRef.current;
    if (!state) return;
    // Cursor-based, not length-based: the retained buffer is front-trimmed at
    // its cap (see `output-buffer.ts`), so its length stops growing even
    // while new output keeps arriving. `drainOutput` also reports a rewind
    // (a fresh Run replacing the buffer), which clears the terminal.
    const delta = drainOutput(state, entry.written);
    if (delta.reset) {
      entry.term.reset();
      entry.source = "";
      entry.decoder = new TextDecoder();
      entry.written = 0;
    }
    if (delta.data.length > 0) {
      entry.source += entry.decoder.decode(delta.data, { stream: true });
      entry.term.write(delta.data);
    }
    entry.written = delta.next;
    // New output may contain a line wider than anything seen so far; a pass
    // whose target is unchanged is an arithmetic early-out in `NaturalLog`.
    entry.layout?.apply();

    // URL scan, kept separate from the terminal's cursor: a rewind (a fresh
    // run's empty buffer replacing the old one), a different worktree, or a
    // front-trimmed buffer all restart it from the full retained text.
    // Otherwise only the newly-arrived tail goes through (the retained
    // buffer is append-only between trims, so the old prefix is unchanged).
    const dropped = state.dropped ?? 0;
    // How far into the retained window this render has already fed the scan.
    // Normally the window is append-only, so that's the carried offset; when
    // the buffer front-trimmed (`dropped` moved) the retained bytes are a
    // different span and the scan restarts on the whole window.
    const previous = scanRef.current;
    let scan = previous;
    const freshScan = () => {
      // A fresh scan gets a fresh decoder so a replayed prefix decodes as
      // one sequence (no stale partial character carried in). It has read
      // nothing yet, so the window prefix starts at 0.
      scan = {
        id,
        dropped,
        fed: 0,
        scan: incrementalLocalUrlScan(),
        decoder: new TextDecoder(),
      };
      scanRef.current = scan;
      setLocalUrl(null);
    };
    // The retained window's start moved since the last scan (front-trimmed
    // at the 1 MB cap): the scanner's carried tail sits at the old boundary.
    const trimmed = previous !== null && previous.dropped !== dropped;
    let scanText = "";
    if (delta.reset) {
      // A fresh run replaced the buffer with an empty one. `delta.data` may
      // carry that new run's first chunk, which belongs to the *new* scan.
      freshScan();
      scanText = scan?.decoder.decode(delta.data, { stream: true }) ?? "";
      if (scan) scan.fed = delta.data.length;
    } else if (!previous || previous.id !== id) {
      // A worktree switch (or the first render): replay the retained text
      // (bounded by the buffer cap) so a URL already in it is found.
      freshScan();
      scanText = scan?.decoder.decode(state.output, { stream: true }) ?? "";
      if (scan) scan.fed = state.output.length;
    } else if (trimmed && scan) {
      // Front-trimmed: the retained window is a fresh span the scanner hasn't
      // read from its new start. Restart on the whole window once; the tail
      // (this render's `delta.data`) is already part of `state.output`, and
      // `fed` remembers that so it isn't read twice.
      freshScan();
      scanText = scan?.decoder.decode(state.output, { stream: true }) ?? "";
      if (scan) scan.fed = state.output.length;
    } else if (scan) {
      // Only the bytes the scan hasn't read yet: normally just this render's
      // `delta.data` (the window is append-only); after a `drainOutput` that
      // skipped trimmed bytes, whatever tail the window holds past `fed`.
      const pending = state.output.subarray(
        Math.min(scan.fed, state.output.length),
      );
      if (pending.length > 0) {
        // The persistent decoder keeps a split multi-byte character intact.
        scanText = scan.decoder.decode(pending, { stream: true });
      }
      scan.fed = state.output.length;
    }
    if (scan && scanText) {
      const found = scan.scan(scanText);
      if (found) {
        setLocalUrl((prev) =>
          prev && prev.href === found.href && prev.label === found.label
            ? prev
            : found,
        );
      }
    }
    if (scan) scan.dropped = dropped;
  }, [id, state]);

  // A plain `window resize` listener misses the case that actually bit us:
  // this panel mounts (and does its first `fit()`) while the Run tab is
  // still `hidden` (`display: none`) behind whatever tab was active on
  // worktree switch, so the container measures 0×0 and the terminal falls
  // back to xterm's default 80×24 — producing the garbled, wide-spaced
  // rendering you get once the pane becomes visible without ever being
  // told to re-fit. `ResizeObserver` fires on *any* box-size change,
  // including a hidden→visible transition once the Run tab becomes active,
  // so it self-heals regardless of when that happens (same fix as
  // the setup panel's equivalent effect). Also disposes the terminal whenever
  // the worktree changes or the component unmounts.
  //
  // Observed on the scroller (the pane's own box), not on the terminal box:
  // the natural-width layout changes the terminal box's width itself, and
  // observing that would feed its own changes back as "the pane moved".
  //
  // This panel stays mounted while its tab is `hidden` (MainPane), where
  // the box measures 0×0 — `NaturalLog.apply()` declines then (it would
  // resize the live Run PTY to xterm's minimum for a frame). It lays out
  // when the tab is shown.
  useEffect(() => {
    const el = containerRef.current;
    const scroller = logRef.current;
    const entry = termRef.current;
    if (!el || !scroller || !entry) return;
    const layout = new NaturalLog({
      term: entry.term,
      fit: entry.fit,
      box: el,
      scroller,
      // From the ref, not a capture: the effect above grows `source` as
      // output arrives, and a re-layout has to measure what's in the
      // terminal *then*.
      source: () => termRef.current?.source ?? "",
      onResize: (rows, cols) => {
        invoke("resize_run", { key: id, rows, cols }).catch(() => {});
      },
    });
    entry.layout = layout;
    const onResize = () => {
      layout.apply();
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(scroller);
    // A visible tab gets its first layout now rather than waiting for the
    // observer's initial report (which never comes for a hidden tab — the
    // layout returns false until the pane is shown).
    layout.apply();
    return () => {
      observer.disconnect();
      layout.dispose();
      entry.layout = null;
      entry.term.dispose();
      termRef.current = null;
    };
  }, [id]);

  // Pick up terminal font setting changes while this panel is open. The
  // ResizeObserver above only fires on *box* changes; a font change alters
  // xterm's cell grid without touching the box, so this has to re-lay the
  // log out and re-send the PTY size itself. `applyTerminalFont` no-ops on
  // mount (the terminal was created with the current settings), and while
  // the tab is hidden the observer handles the layout once it's shown.
  useEffect(() => {
    const entry = termRef.current;
    if (!entry) return;
    if (!applyTerminalFont(entry.term, fontFamily, fontSize)) return;
    entry.layout?.apply();
  }, [fontFamily, fontSize]);

  const running = state?.running ?? false;
  const paneError = usePaneError("run", id);

  /** Clear the log before a fresh run, and rewind the replay cursor so new
   * bytes can't be skipped if they arrive before React re-renders. */
  function resetLog() {
    const entry = termRef.current;
    if (!entry) return;
    entry.term.reset();
    entry.source = "";
    entry.decoder = new TextDecoder();
    entry.written = 0;
    entry.layout?.apply();
  }

  // A finished entry for this key can be stale: `run-exit` lands async after
  // the child is gone, so the backend may already have no run at all (app
  // restart) or a newer one (started from another window, or by `corral
  // open`) while the store still says `running: true`. The reattach fetch
  // above fixes only the first case — `get_run_output` resolves `null` and
  // there is nothing to reconcile — so ask again before letting Start through.
  // The probe is unconditional: the store's `running: false` is exactly what a
  // missed `run-exit` leaves behind, so the store alone can't decide whether a
  // backend run is live.
  //
  // The reconcile is still worth running first: it heals an entry whose exit
  // code was lost, so the log above the button stops saying "unknown" as soon
  // as the panel knows better.
  async function reconcileStaleRun(): Promise<{ shouldStart: boolean }> {
    const before = useStore.getState().run.get(id);
    const wire = await invoke("get_run_output", { key: id });
    const fetched = decodeSnapshot(wire);
    const current = useStore.getState().run.get(id);
    const next = reconcileReattach(
      before,
      current,
      fetched,
      MAX_RUN_OUTPUT_BYTES,
    );
    if (next) {
      const run = new Map(useStore.getState().run);
      run.set(id, next);
      useStore.setState({ run });
    }
    // Liveness comes from the *store* as it stands now, cross-checked against
    // the snapshot. `next` only ever carries an exit code (see
    // `reconcileReattach`), so it can't resurrect a run the store has already
    // finished seeing; and a store entry that is still `running` is proof of a
    // live run that a superseded *finished* snapshot must not veto.
    const live = next ?? current;
    return { shouldStart: !live?.running && !fetched?.running };
  }

  async function startRun(cmd: string) {
    // A fresh try supersedes the last failure, whichever kind it was.
    clearPaneError("run", id);
    let probe: Awaited<ReturnType<typeof reconcileStaleRun>>;
    try {
      probe = await reconcileStaleRun();
    } catch (err) {
      // Fail closed: if the backend can't say whether a run is already alive,
      // starting anyway would hit `start_run`'s "already running" and report
      // that instead of the real problem.
      reportPaneError("run", id, {
        title: "Run didn't start",
        detail: "Couldn't tell whether a run is already going.",
        output: err,
        retry: "start",
        command: cmd,
      });
      return;
    }
    if (!probe.shouldStart) {
      // A run is already live. Its output reaches this panel through the
      // `run-output` listener, so there is nothing to replay here.
      return;
    }
    resetLog();
    const run = new Map(useStore.getState().run);
    run.set(id, { output: EMPTY_OUTPUT, running: true, exit_code: null });
    useStore.setState({ run });
    try {
      await invoke("start_run", {
        project: wt.project,
        feature: wt.feature,
        command: cmd,
      });
    } catch (err) {
      const rolledBack = new Map(useStore.getState().run);
      rolledBack.set(id, {
        output: EMPTY_OUTPUT,
        running: false,
        exit_code: null,
      });
      useStore.setState({ run: rolledBack });
      reportPaneError("run", id, {
        title: "Run didn't start",
        output: err,
        retry: "start",
        command: cmd,
      });
    }
  }

  /** Same entry point for the ▶ button and Enter in the command box, so
   * both go through `startRun`'s stale-run reconcile. */
  // Grow the command box to its content whenever the value changes from
  // anywhere but typing (the auto-detected prefill, a target chip).
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the box's own text sizes it
  useEffect(() => {
    if (inputRef.current) autoGrowCommand(inputRef.current);
  }, [command]);

  /** Enter submits (the form/▶ path, including the stale-run reconcile),
   * Shift+Enter is a newline, and Escape hands focus back to the log so a
   * stray Enter after reading a build error can't re-run the command. That's
   * a *focus move*, not a `blur()`: blurring drops focus on `<body>`, which
   * both loses the caret position and leaves Nothing focused for the next Tab
   * to start from. */
  function handleCommandKey(e: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleRun();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      logRef.current?.focus();
    }
  }

  async function handleRun() {
    // A blank command (or a live run) is a no-op rather than an error,
    // matching the button's `disabled={!command.trim()}` and the input's
    // `disabled={running}`. The command itself is passed through untrimmed,
    // exactly as the button always did.
    if (!command.trim() || running) return;
    await startRun(command);
  }

  /** One-click run target: run it with no arguments when possible. A recipe
   * with required parameters can't run bare, so prefill the command and put
   * the caret in the input for the user to finish (and press ▶). Package
   * scripts never have required parameters, so they always run immediately. */
  function handleTarget(target: RunTarget) {
    setLastTargetByWtId((prev) => new Map(prev).set(id, target.label));
    if (target.required_params.length > 0) {
      setCommand(`${target.command} `);
      inputRef.current?.focus();
      return;
    }
    setCommand(target.command);
    void startRun(target.command);
  }

  function targetTitle(target: RunTarget): string {
    const parts = [target.command];
    if (target.doc) parts.push(target.doc);
    if (target.required_params.length > 0) {
      parts.push(`needs: ${target.required_params.join(", ")}`);
    }
    return parts.join(" · ");
  }

  async function handleStop() {
    await stopRun(id);
  }

  /** Open a local URL the run printed in the system browser. `openUrl` is
   * the same Tauri opener the terminal's link clicks and the PR pane use. */
  function handleOpenUrl(url: LocalUrl) {
    clearPaneError("run", id);
    void openUrl(url.href).catch((err) =>
      reportPaneError("run", id, {
        kind: "warning",
        title: "Couldn't open the browser",
        detail: url.href,
        output: err,
      }),
    );
  }

  /** The banner's retry, matched to what failed. Resolved at render, so it
   * always runs this mount's handlers. */
  function retry(error: PaneError): (() => void) | undefined {
    switch (error.retry) {
      case "start":
        return () => void startRun(error.command ?? command);
      case "stop":
        return () => void handleStop();
      case "reload":
        return () => {
          clearPaneError("run", id);
          loadRunOutput(id);
        };
      default:
        return undefined;
    }
  }

  // The toolbar's left side: how the last run stands. The command shown is
  // the box's, which is what a run started from here ran.
  const shownCommand = command.trim() || null;
  const runState = running ? (
    <PaneState tone="running" text="Running" command={shownCommand} />
  ) : paneError?.retry === "start" ? (
    <PaneState
      tone="failed"
      text="Didn't start"
      command={paneError.command ?? shownCommand}
    />
  ) : outcomeUnknown(state) ? (
    <PaneState
      tone="idle"
      text="Exited, outcome unknown"
      command={shownCommand}
    />
  ) : state?.exit_code === 0 ? (
    <PaneState tone="ok" text="Finished" command={shownCommand} />
  ) : state?.exit_code != null ? (
    <PaneState
      tone="failed"
      text={`Exited (code ${state.exit_code})`}
      command={shownCommand}
    />
  ) : (
    <PaneState tone="idle" text="Nothing running" />
  );
  // Before anything has run, the recipes are the pane's content: each with
  // what it does, one click to start. After that they shrink to a row of
  // buttons over the log.
  // Not when the output failed to load, though: then the error is the
  // pane's content, and the recipes would cover it.
  const outputMissing = paneError?.retry === "reload";
  const recipesUpFront = !outputMissing && !state && targets.targets.length > 0;

  return (
    <div className="flex flex-col h-full">
      <PaneToolbar state={runState}>
        {localUrl && (
          <Tooltip label={`Open ${localUrl.href}`}>
            <Button
              variant="ghost"
              className={PANE_BUTTON}
              aria-label={`Open ${localUrl.label}`}
              onClick={() => handleOpenUrl(localUrl)}
            >
              <ExternalLink size={14} />
              Open {localUrl.label}
            </Button>
          </Tooltip>
        )}
        {running ? (
          <Button className={PANE_BUTTON} onClick={handleStop}>
            <Square size={14} />
            Stop run
          </Button>
        ) : (
          <Button
            variant="primary"
            className={PANE_BUTTON}
            disabled={!command.trim()}
            onClick={() => void handleRun()}
          >
            <Play size={14} />
            Run
          </Button>
        )}
      </PaneToolbar>
      {paneError && paneError.retry !== "reload" && (
        <PaneErrorBanner
          error={paneError}
          onRetry={retry(paneError)}
          retryLabel={paneError.retry === "stop" ? "Stop again" : undefined}
          onDismiss={() => clearPaneError("run", id)}
        />
      )}
      {/* Enter in the command box runs it and Shift+Enter adds a line:
          a `<textarea>` never submits its form on Enter, so
          `handleCommandKey` does it. The `<form>` stays for its `onSubmit`
          path. `items-start`: the command box grows with its content, and
          the icon sits on its first line. The Run button lives in the
          toolbar above; `handleRun` re-checks a blank command and
          `running`, and routes through `startRun` so the stale-run
          reconcile still runs. */}
      <form
        className="flex items-start gap-2 px-3 py-1.5 border-b border-border"
        onSubmit={(e) => {
          e.preventDefault();
          void handleRun();
        }}
      >
        <SquareTerminal
          size={14}
          aria-hidden
          className="mt-1.5 shrink-0 text-muted"
        />
        <textarea
          ref={inputRef}
          rows={1}
          className={clsx(
            "flex-1 min-w-0 resize-y bg-transparent border-none px-1 py-1 text-body font-mono focus:outline-none",
            styles.commandBox,
          )}
          placeholder="e.g. pnpm dev"
          aria-label="Run command"
          // A blank line at the end is deliberate while typing; Enter is
          // what submits, so only the button should see it trimmed.
          value={command}
          disabled={running}
          // Height from the content, up to `max-h` in the stylesheet: a
          // one-liner looks like the old input, a multi-line command doesn't
          // hide its own tail.
          onInput={(e) => autoGrowCommand(e.currentTarget)}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={(e) => handleCommandKey(e)}
        />
      </form>
      {targets.targets.length > 0 && !recipesUpFront && (
        <div className="flex flex-wrap items-center gap-1 px-3 py-1 border-b border-border max-h-24 overflow-y-auto">
          <span className="text-label font-mono text-muted shrink-0 mx-1">
            {targets.source}
          </span>
          {targets.targets.map((target) => (
            <Tooltip key={target.command} label={targetTitle(target)}>
              <Button
                variant="ghost"
                className={clsx(
                  "font-mono px-2 py-0.5",
                  target.label === lastTarget && styles.selected,
                )}
                disabled={running}
                onClick={() => handleTarget(target)}
              >
                {target.label}
              </Button>
            </Tooltip>
          ))}
        </div>
      )}
      {/* The log and, before anything has run, the recipe list over it, as
          siblings: inside the log's box the list would sit in the "Run log"
          group and catch the panning meant for a terminal nobody can see.
          While the list is up the log is `inert`, so it's no Tab stop and no
          Escape target either. */}
      <div className="relative flex-1 min-h-0">
        {paneError?.retry === "reload" && (
          <PaneErrorFill
            error={paneError}
            onRetry={retry(paneError)}
            onDismiss={() => clearPaneError("run", id)}
          />
        )}
        {/* biome-ignore lint/a11y/useSemanticElements: a <fieldset> would drag
            its own border, padding and min-inline-size into the layout; this
            is just the log's box, which Escape focuses so the next keystroke
            goes to the log rather than back into the command box. */}
        <div
          ref={logRef}
          role="group"
          aria-label="Run log"
          className="log-scroll absolute inset-0"
          tabIndex={-1}
          inert={recipesUpFront}
        >
          <div
            ref={containerRef}
            data-testid="run-terminal"
            className="min-h-full py-1.5 pl-2 xterm-fit"
          />
          {!recipesUpFront && !state && !outputMissing && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <p className="text-sub text-muted text-center max-w-64">
                Nothing running yet. Type a command above and press Enter.
              </p>
            </div>
          )}
        </div>
        {recipesUpFront && (
          <div className="absolute inset-0 overflow-y-auto bg-bg px-7 py-5">
            <p className="mb-3 text-sub text-muted">
              Recipes from{" "}
              <span className="font-mono text-text">{targets.source}</span>.
              Pick one, or type a command above.
            </p>
            <ul className="overflow-hidden rounded-md border border-border bg-surface">
              {targets.targets.map((target) => (
                <li
                  key={target.command}
                  className="border-t border-border first:border-t-0"
                >
                  <button
                    type="button"
                    aria-label={target.label}
                    className={clsx(
                      "flex w-full cursor-pointer items-center gap-3 border-none bg-transparent px-3 py-2 text-left text-inherit [font:inherit] hover:bg-surface-2",
                      target.label === lastTarget && styles.selected,
                    )}
                    onClick={() => handleTarget(target)}
                  >
                    <Play
                      size={12}
                      aria-hidden
                      className="shrink-0 text-muted"
                    />
                    <span className="w-36 shrink-0 truncate font-mono text-body">
                      {target.label}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sub text-muted">
                      {target.required_params.length > 0
                        ? `needs ${target.required_params.join(", ")}`
                        : (target.doc ?? target.command)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

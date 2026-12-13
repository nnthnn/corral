import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { clsx } from "clsx";
import { Play, Square, SquareTerminal } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { LogLayout } from "../lib/log-layout";
import {
  decodeSnapshot,
  drainOutput,
  EMPTY_OUTPUT,
  MAX_RUN_OUTPUT_BYTES,
  outcomeUnknown,
  reconcileReattach,
} from "../lib/output-buffer";
import { invoke } from "../lib/tauri";
import {
  applyTerminalFont,
  attachCopyOnCtrlC,
  attachHorizontalScroll,
  createLinkedTerminal,
  type HorizontalScroll,
  resolveTerminalFontFamily,
} from "../lib/terminal";
import { showError } from "../lib/toasts";
import { THEME } from "../session";
import { useStore } from "../store";
import type { RunTarget, RunTargets, Worktree } from "../types";
import { wtId } from "../utils";
import { Button } from "./Button";
import { PANE_BUTTON, PaneState, PaneToolbar } from "./PaneToolbar";
import styles from "./RunPanel.module.css";
import { Tooltip } from "./Tooltip";

/** Stable empty row for worktrees with no justfile/package scripts, so the
 * `targets` value doesn't get a new identity on every render. */
const EMPTY_TARGETS: RunTargets = { source: null, targets: [] };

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
  const termRef = useRef<{
    term: Terminal;
    fit: FitAddon;
    written: number;
    /** The retained bytes the terminal currently shows (the unshifted
     * source `hscroll` re-renders from). */
    source: string;
    /** Built by the resize effect below, not here: it needs the
     * {@link LogLayout} that effect also owns, so the two can share one
     * answer to "was this resize mine?". */
    hscroll: HorizontalScroll | null;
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
    const existing = useStore.getState().run.get(id);
    const needsFetch =
      !existing || existing.running || existing.exit_code === null;
    if (needsFetch) {
      const before = existing;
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
        .catch((err) => showError(`Run output wouldn't load: ${err}`));
    }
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
      .catch((err) => showError(`Couldn't resolve a run command: ${err}`));
  }, [id, wt.project, wt.feature]);

  // Create the terminal (once per worktree id) and write any newly-arrived
  // bytes in the same effect, same reasoning as `ProvisionPanel`'s
  // equivalent effect: keying only on `id` would miss writes that arrive
  // without a fresh mount, and keying only on `state.output` would miss
  // creating the terminal for a worktree that already has retained output
  // by the time this component first mounts.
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
      fit.fit();
      invoke("resize_run", { key: id, rows: term.rows, cols: term.cols }).catch(
        () => {},
      );
      // The retained bytes as the terminal was last told about them. `hscroll`
      // paints the shifted "scrolled right" view from here (see
      // `attachHorizontalScroll`); keeping it local means a shift re-renders
      // the log regardless of which worktree's state the store holds now.
      termRef.current = { term, fit, written: 0, source: "", hscroll: null };
    }

    const entry = termRef.current;
    if (!state) return;
    // Cursor-based, not length-based: the retained buffer is front-trimmed at
    // its cap (see `output-buffer.ts`), so its length stops growing even
    // while new output keeps arriving. `drainOutput` also reports a rewind
    // (a fresh Run replacing the buffer), which clears the terminal.
    const delta = drainOutput(state, entry.written);
    // Deliberately read *after* the reset: `hscroll` is built by the resize
    // effect, which may not have run yet on the render that mounts this panel
    // with retained output. By the time a later state arrives it exists, and
    // `null` here means the fitted layout (which has no shifted view and no
    // auto-wrap-off to keep).
    if (delta.reset) {
      entry.hscroll?.reset();
      if (!entry.hscroll) entry.term.reset();
      entry.written = 0;
    }
    if (entry.hscroll && !entry.hscroll.passthrough()) {
      // Reading the log scrolled right: the terminal shows a shifted copy, so
      // it has to be repainted from the retained bytes rather than appended to.
      entry.source = new TextDecoder().decode(state.output);
      entry.written = delta.next;
      entry.hscroll.rebuild();
      return;
    }
    if (delta.data.length > 0) {
      // Through `hscroll`, not `term.write` directly: it records what the
      // terminal holds, so a later shift re-renders the current bytes rather
      // than none.
      entry.source += new TextDecoder().decode(delta.data);
      entry.term.write(delta.data);
    }
    entry.written = delta.next;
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
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // Fitting is also what gives the fitted view something to fall back to:
    // a widened (`log-wide`) log would otherwise stay wider than the terminal
    // after the pane shrinks.
    const refit = () => {
      const entry = termRef.current;
      if (!entry) return;
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      el.classList.remove("log-wide");
      entry.hscroll?.rebuild();
      entry.fit.fit();
      invoke("resize_run", {
        key: id,
        rows: entry.term.rows,
        cols: entry.term.cols,
      }).catch(() => {});
    };
    // Whether a size change is the widened layout's own reflow or the pane
    // really moving — the answer `hscroll` vouches for and this observer asks
    // for, so Shift+click isn't undone by the reflow it just caused.
    const layout = new LogLayout();
    const onResize = () => {
      const entry = termRef.current;
      if (!entry) return;
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      const decision = layout.classify(entry.hscroll?.widened() ?? false);
      if (decision.kind === "leave-widened") refit();
      else refitInPlace(entry);
    };
    const refitInPlace = (entry: NonNullable<typeof termRef.current>) => {
      entry.fit.fit();
      invoke("resize_run", {
        key: id,
        rows: entry.term.rows,
        cols: entry.term.cols,
      }).catch(() => {});
    };
    if (termRef.current && !termRef.current.hscroll) {
      // Built here rather than with the terminal: it needs `layout`, and it
      // toggles `log-wide` on this same element.
      termRef.current.hscroll = attachHorizontalScroll(
        termRef.current.term,
        el,
        // From the ref, not a capture: the effect above grows the entry's
        // `source` as output arrives, and a shift re-renders what the
        // terminal is holding *then*.
        () => termRef.current?.source ?? "",
        () => {
          // About to widen: the box is about to stop being the pane's width,
          // and is whatever it becomes next — accept the first change (and
          // one more, if the browser reports the reflow twice) instead of
          // treating it as the pane moving.
          layout.vouch();
        },
        () => {
          layout.settle();
          if (termRef.current) refitInPlace(termRef.current);
        },
      );
    }
    // A plain `window resize` listener misses the case that actually bit us:
    // this panel mounts (and does its first `fit()`) while the Run tab is
    // still `hidden` (`display: none`) behind whatever tab was active on
    // worktree switch, so the container measures 0×0 and the terminal falls
    // back to xterm's default 80×24 — producing the garbled, wide-spaced
    // rendering you get once the pane becomes visible without ever being
    // told to re-fit. `ResizeObserver` fires on *any* box-size change,
    // including a hidden→visible transition once the Run tab becomes active,
    // so it self-heals regardless of when that happens (same fix as
    // the setup panel's equivalent effect).
    //
    // This panel stays mounted while its tab is `hidden` (MainPane), where
    // the box measures 0×0 — fitting then would resize the live Run PTY to
    // xterm's 1×1 minimum for a frame. It refits when the tab is shown.
    const observer = new ResizeObserver(onResize);
    observer.observe(el);
    return () => {
      observer.disconnect();
      termRef.current?.hscroll?.dispose();
      termRef.current?.term.dispose();
      termRef.current = null;
    };
  }, [id]);

  // Pick up terminal font setting changes while this panel is open. The
  // ResizeObserver above only fires on *box* changes; a font change alters
  // xterm's cell grid without touching the box, so this has to re-fit and
  // re-send the PTY size itself. `applyTerminalFont` no-ops on mount (the
  // terminal was created with the current settings), and while the tab is
  // hidden the observer handles the refit once it's shown.
  useEffect(() => {
    const entry = termRef.current;
    const el = containerRef.current;
    if (!entry || !el) return;
    if (!applyTerminalFont(entry.term, fontFamily, fontSize)) return;
    if (el.clientWidth === 0 || el.clientHeight === 0) return;
    entry.fit.fit();
    invoke("resize_run", {
      key: id,
      rows: entry.term.rows,
      cols: entry.term.cols,
    }).catch(() => {});
  }, [id, fontFamily, fontSize]);

  const running = state?.running ?? false;

  /** Clear the log before a fresh run, and rewind the replay cursor so new
   * bytes can't be skipped if they arrive before React re-renders. */
  function resetLog() {
    const entry = termRef.current;
    if (!entry) return;
    if (entry.hscroll) entry.hscroll.reset();
    else entry.term.reset();
    entry.source = "";
    entry.written = 0;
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
    let probe: Awaited<ReturnType<typeof reconcileStaleRun>>;
    try {
      probe = await reconcileStaleRun();
    } catch (err) {
      // Fail closed: if the backend can't say whether a run is already alive,
      // starting anyway would hit `start_run`'s "already running" and report
      // that instead of the real problem.
      showError(`Couldn't check the current run: ${err}`);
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
      showError(`Run wouldn't start: ${err}`);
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
    try {
      await invoke("stop_run", { key: id });
    } catch (err) {
      showError(`Run wouldn't stop: ${err}`);
    }
  }

  // The toolbar's left side: how the last run stands. The command shown is
  // the box's, which is what a run started from here ran.
  const shownCommand = command.trim() || null;
  const runState = running ? (
    <PaneState tone="running" text="Running" command={shownCommand} />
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
  const recipesUpFront = !state && targets.targets.length > 0;

  return (
    <div className="flex flex-col h-full">
      <PaneToolbar state={runState}>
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
          group and catch its horizontal-scroll gestures (Shift+wheel) meant
          for a terminal nobody can see. While the list is up the log is
          `inert`, so it's no Tab stop and no Escape target either. */}
      <div className="relative flex-1 min-h-0">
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
            className="absolute inset-0 py-1.5 px-2 xterm-fit"
          />
          {!recipesUpFront && !state && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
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

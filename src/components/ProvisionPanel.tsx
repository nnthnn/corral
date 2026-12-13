import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { RotateCw, SlidersHorizontal, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { LogLayout } from "../lib/log-layout";
import {
  decodeSnapshot,
  drainOutput,
  EMPTY_OUTPUT,
  MAX_PROVISION_OUTPUT_BYTES,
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
import { openProjectSettingsDialog } from "../lib/worktrees";
import { THEME } from "../session";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { Button } from "./Button";
import { PaneState, type PaneTone, PaneToolbar } from "./PaneToolbar";

/** The Setup tab's content for the currently selected worktree — a read-only
 * xterm.js terminal streaming the worktree's post-create setup command (e.g.
 * `pnpm install`), with Re-run/Stop controls. See
 * `src-tauri/src/commands/provision.rs` for the backend side.
 *
 * This used to be a strip docked at the bottom of the Agent pane, shown only
 * when a `provisioning` entry existed. That made it easy to lose: it was
 * invisible on every other tab, and because provisioning output is retained
 * only in memory, it vanished entirely after an app restart — taking the
 * re-run affordance with it. As an always-present tab (see
 * `worktreeTabIds`), the log is reachable this app-run and Re-run is always
 * available, even when there's nothing to replay yet. */
export function ProvisionPanel({ wt }: { wt: Worktree }) {
  const id = wtId(wt);
  const state = useStore((s) => s.provisioning.get(id));
  const fontFamily = useStore((s) => s.settings.terminal_font_family);
  const fontSize = useStore((s) => s.settings.terminal_font_size);
  const containerRef = useRef<HTMLDivElement | null>(null);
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

  // Whether the project has a setup command at all — drives whether Re-run is
  // offered. A worktree from before this field existed reads as `false`; the
  // only cost is a slightly conservative empty state, never a broken action
  // (the backend would reject a re-run with no command anyway).
  const hasCommand = wt.has_setup_command === true;

  useEffect(() => {
    // Reattach: a panel mounted after navigating away and back (or after an
    // app restart, for output still retained in the backend's in-memory
    // registry) has no in-memory entry yet — the event listeners only ever
    // append to an existing one — so fetch the backend's retained state
    // directly. An entry that still looks running — or has finished without
    // an exit code — is refetched too: the backend owns liveness, and a
    // missed `provision-exit` would otherwise leave it stuck, or leave
    // `setupTitle` guessing (see `RunPanel`'s identical guard, and
    // `reconcileReattach` for what the answer does to each case).
    //
    // `before` is the entry as it was when the fetch was issued, so a Re-run
    // that lands while it is in flight isn't settled by the older answer —
    // `reconcileReattach` drops the snapshot in that case. The snapshot's
    // output is base64 (see `decodeSnapshot`): the backend retains up to
    // 32 MB, which as JSON numbers would be a several-hundred-MB parse here.
    const before = useStore.getState().provisioning.get(id);
    const needsFetch = !before || before.running || before.exit_code === null;
    if (needsFetch) {
      invoke("get_provision_output", { key: id })
        .then((wire) => {
          const next = reconcileReattach(
            before,
            useStore.getState().provisioning.get(id),
            decodeSnapshot(wire),
            MAX_PROVISION_OUTPUT_BYTES,
          );
          if (!next) return;
          const provisioning = new Map(useStore.getState().provisioning);
          provisioning.set(id, next);
          useStore.setState({ provisioning });
        })
        .catch((err) => showError(`Setup output wouldn't load: ${err}`));
    }
  }, [id]);

  // Create the terminal (once per worktree id) and write any newly-arrived
  // bytes in the same effect — keying only on `id` would miss writes that
  // arrive without a fresh mount, and keying only on `state?.output` would
  // miss creating the terminal for a worktree that already has retained
  // output by the time this tab is first opened. Mirrors `RunPanel`.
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
      invoke("resize_provision", {
        key: id,
        rows: term.rows,
        cols: term.cols,
      }).catch(() => {});
      // Same horizontal-view handling as `RunPanel`: Shift+wheel shifts the
      // lines, Shift+click widens the log. See `attachHorizontalScroll`.
      termRef.current = { term, fit, written: 0, source: "", hscroll: null };
    }

    const entry = termRef.current;
    if (!state) return;
    // Cursor-based, not length-based: the retained buffer is front-trimmed at
    // its cap (see `output-buffer.ts`), so its length stops growing even
    // while new output keeps arriving. `drainOutput` also reports a rewind
    // (a fresh run replacing the buffer), which clears the terminal.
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
      // Reading the log scrolled right: repaint from the retained bytes
      // rather than appending to a shifted copy.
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

  // A plain `window resize` listener misses the case that actually bit the
  // Run panel: this tab's pane is mounted while hidden (`display: none`)
  // behind whatever tab was active on a worktree switch, so its first `fit()`
  // measures 0×0 and xterm falls back to 80×24 — the garbled, wide-spaced
  // rendering you get once the pane becomes visible. `ResizeObserver` fires on
  // *any* box-size change, including a hidden→visible transition, so it
  // self-heals. Also disposes the terminal whenever the worktree changes or
  // the component unmounts.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // Same shape as `RunPanel`'s resize effect: `LogLayout` decides whether a
    // size change is the widened log's own reflow or the pane really moving,
    // so Shift+click isn't undone by the reflow it just caused.
    const refit = () => {
      const entry = termRef.current;
      if (!entry) return;
      // The Setup tab's pane is `display: none` while inactive, so its
      // container measures 0×0. Skip rather than shrink the live PTY to
      // xterm's 1×1 minimum — the observer refires once it's shown again.
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      el.classList.remove("log-wide");
      entry.hscroll?.rebuild();
      refitInPlace(entry);
    };
    const refitInPlace = (entry: NonNullable<typeof termRef.current>) => {
      entry.fit.fit();
      invoke("resize_provision", {
        key: id,
        rows: entry.term.rows,
        cols: entry.term.cols,
      }).catch(() => {});
    };
    const layout = new LogLayout();
    const onResize = () => {
      const entry = termRef.current;
      if (!entry) return;
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      const decision = layout.classify(entry.hscroll?.widened() ?? false);
      if (decision.kind === "leave-widened") refit();
      else refitInPlace(entry);
    };
    if (termRef.current && !termRef.current.hscroll) {
      // Built here, not with the terminal: it needs `layout` and toggles
      // `log-wide` on this same element.
      termRef.current.hscroll = attachHorizontalScroll(
        termRef.current.term,
        el,
        () => termRef.current?.source ?? "",
        () => layout.vouch(),
        () => {
          layout.settle();
          if (termRef.current) refitInPlace(termRef.current);
        },
      );
    }
    const observer = new ResizeObserver(onResize);
    observer.observe(el);
    return () => {
      observer.disconnect();
      termRef.current?.hscroll?.dispose();
      termRef.current?.term.dispose();
      termRef.current = null;
    };
  }, [id]);

  // Pick up terminal font setting changes while this tab is open — see the
  // matching effect in `RunPanel` for why the ResizeObserver above can't
  // cover this (a font change alters the cell grid without changing the
  // container's box).
  useEffect(() => {
    const entry = termRef.current;
    const el = containerRef.current;
    if (!entry || !el) return;
    if (!applyTerminalFont(entry.term, fontFamily, fontSize)) return;
    if (el.clientWidth === 0 || el.clientHeight === 0) return;
    entry.fit.fit();
    invoke("resize_provision", {
      key: id,
      rows: entry.term.rows,
      cols: entry.term.cols,
    }).catch(() => {});
  }, [id, fontFamily, fontSize]);

  const title = setupTitle(hasCommand, state);

  /** Clear the log before a fresh run. Resetting the cursor here (rather than
   * only reacting to the empty state) means the replay effect writes the new
   * run's first output from the beginning even if bytes arrive before React
   * re-renders. */
  function resetLog() {
    const entry = termRef.current;
    if (!entry) return;
    if (entry.hscroll) entry.hscroll.reset();
    else entry.term.reset();
    entry.source = "";
    entry.written = 0;
  }

  async function handleRerun() {
    resetLog();
    const provisioning = new Map(useStore.getState().provisioning);
    provisioning.set(id, {
      output: EMPTY_OUTPUT,
      running: true,
      exit_code: null,
    });
    useStore.setState({ provisioning });
    try {
      await invoke("rerun_provision", {
        project: wt.project,
        feature: wt.feature,
      });
    } catch (err) {
      const rolledBack = new Map(useStore.getState().provisioning);
      rolledBack.set(id, {
        output: EMPTY_OUTPUT,
        running: false,
        exit_code: null,
      });
      useStore.setState({ provisioning: rolledBack });
      showError(`Setup wouldn't restart: ${err}`);
    }
  }

  async function handleStop() {
    try {
      await invoke("stop_provision", { key: id });
    } catch (err) {
      showError(`Setup wouldn't stop: ${err}`);
    }
  }

  // The command itself, for the toolbar: `has_setup_command` only says one
  // exists. Re-read when the project settings dialog closes, so an edit there
  // shows up here.
  const [setupCommand, setSetupCommand] = useState<string | null>(null);
  const settingsOpenFor = useStore((s) => s.projectSettingsTarget);
  useEffect(() => {
    if (!hasCommand || settingsOpenFor) return;
    let cancelled = false;
    invoke("get_project_settings", { project: wt.project })
      .then((settings) => {
        if (!cancelled)
          setSetupCommand(settings?.setup_command?.trim() || null);
      })
      .catch(() => {
        if (!cancelled) setSetupCommand(null);
      });
    return () => {
      cancelled = true;
    };
  }, [hasCommand, wt.project, settingsOpenFor]);

  const tone = setupTone(hasCommand, state);
  // Never run, or it failed: running it is the thing to do, so it's the
  // pane's primary action. After a clean run it steps back to an outline.
  const runIsPrimary = !state || tone === "failed";

  return (
    <div className="flex flex-col h-full">
      <PaneToolbar
        className="setup-toolbar"
        state={
          <PaneState
            tone={tone}
            text={title}
            detail={hasCommand ? setupCommand : null}
          />
        }
      >
        {!hasCommand ? (
          <Button
            variant="primary"
            className="gap-1.5 px-2.5 py-1 text-sub"
            onClick={() => openProjectSettingsDialog(wt.project)}
          >
            <SlidersHorizontal size={14} />
            Add setup command
          </Button>
        ) : state?.running ? (
          <Button
            className="gap-1.5 px-2.5 py-1 text-sub"
            aria-label="Stop setup"
            onClick={handleStop}
          >
            <Square size={14} />
            Stop
          </Button>
        ) : (
          <>
            <Button
              variant="ghost"
              className="gap-1.5 px-2.5 py-1 text-sub"
              onClick={() => openProjectSettingsDialog(wt.project)}
            >
              <SlidersHorizontal size={14} />
              Edit command
            </Button>
            <Button
              variant={runIsPrimary ? "primary" : undefined}
              className="gap-1.5 px-2.5 py-1 text-sub"
              onClick={handleRerun}
            >
              <RotateCw size={14} />
              {state ? "Run again" : "Run setup"}
            </Button>
          </>
        )}
      </PaneToolbar>
      <div className="log-scroll relative flex-1 min-h-0">
        <div
          ref={containerRef}
          data-testid="provision-terminal"
          className="absolute inset-0 py-1.5 px-2 xterm-fit"
        />
        {(!state || state.output.length === 0) && (
          <div
            data-testid="provision-empty"
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
          >
            <p className="text-sub text-muted text-center max-w-64">
              {hasCommand
                ? "No setup output yet. Run setup to see it here."
                : `No setup command configured for ${wt.project}. Add one to run it here whenever a worktree is created.`}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

/** How the toolbar marks the setup state — the same reading `setupTitle`
 * words. */
function setupTone(
  hasCommand: boolean,
  state: { running: boolean; exit_code: number | null } | undefined,
): PaneTone {
  if (!hasCommand || !state) return "idle";
  if (state.running) return "running";
  if (state.exit_code === 0) return "ok";
  if (outcomeUnknown(state)) return "idle";
  return "failed";
}

function setupTitle(
  hasCommand: boolean,
  state: { running: boolean; exit_code: number | null } | undefined,
): string {
  if (!hasCommand) return "No setup command configured";
  if (!state) return "Setup hasn't run";
  if (state.running) return "Running setup…";
  if (state.exit_code === 0) return "Setup finished";
  // `running: false` with no code is settled by `reconcileReattach` as "the
  // backend holds no run for this key" — the outcome is genuinely unknown
  // (it may have failed, or finished cleanly and lost its `-exit`), so don't
  // claim it "went down".
  if (outcomeUnknown(state)) return "Setup ended, outcome unknown";
  return `Setup failed (exit ${state.exit_code})`;
}

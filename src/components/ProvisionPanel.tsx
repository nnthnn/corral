import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { RotateCw, SlidersHorizontal, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { NaturalLog } from "../lib/log-scroll";
import {
  decodeSnapshot,
  drainOutput,
  EMPTY_OUTPUT,
  MAX_PROVISION_OUTPUT_BYTES,
  outcomeUnknown,
  reconcileReattach,
} from "../lib/output-buffer";
import {
  clearPaneError,
  reportPaneError,
  usePaneError,
} from "../lib/pane-errors";
import { missingLogDetail } from "../lib/run";
import { invoke } from "../lib/tauri";
import {
  applyTerminalFont,
  attachCopyOnCtrlC,
  createLinkedTerminal,
  resolveTerminalFontFamily,
} from "../lib/terminal";
import { openProjectSettingsDialog } from "../lib/worktrees";
import { THEME } from "../session";
import { type PaneError, useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { Button } from "./Button";
import { PaneErrorBanner, PaneErrorFill } from "./PaneError";
import {
  PANE_BUTTON,
  PaneState,
  type PaneTone,
  PaneToolbar,
} from "./PaneToolbar";

/** Fetch `id`'s retained setup output when the store's entry is missing or
 * may be stale (see the reattach effect's comment), and report a failure in
 * the Setup pane. Module-level, so the pane's retry runs the same code as
 * the mount. */
function loadSetupOutput(id: string): void {
  const before = useStore.getState().provisioning.get(id);
  const needsFetch = !before || before.running || before.exit_code === null;
  if (!needsFetch) return;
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
    .catch((err) =>
      reportPaneError("setup", id, {
        title: "Setup output didn't load",
        detail: missingLogDetail("Setup", before),
        output: err,
        retry: "reload",
      }),
    );
}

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
  const paneError = usePaneError("setup", id);
  const fontFamily = useStore((s) => s.settings.terminal_font_family);
  const fontSize = useStore((s) => s.settings.terminal_font_size);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<{
    term: Terminal;
    fit: FitAddon;
    written: number;
    /** The retained bytes the terminal currently shows — the source the
     * natural-width layout measures to decide how wide the terminal must
     * be. */
    source: string;
    /** Built by the resize effect below, not here: it needs the scroller
     * element that effect also observes. */
    layout: NaturalLog | null;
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
    // `setupState` guessing (see `RunPanel`'s identical guard, and
    // `reconcileReattach` for what the answer does to each case).
    //
    // `before` is the entry as it was when the fetch was issued, so a Re-run
    // that lands while it is in flight isn't settled by the older answer —
    // `reconcileReattach` drops the snapshot in that case. The snapshot's
    // output is base64 (see `decodeSnapshot`): the backend retains up to
    // 32 MB, which as JSON numbers would be a several-hundred-MB parse here.
    loadSetupOutput(id);
  }, [id]);

  // Create the terminal (once per worktree id) and write any newly-arrived
  // bytes in the same effect — keying only on `id` would miss writes that
  // arrive without a fresh mount, and keying only on `state?.output` would
  // miss creating the terminal for a worktree that already has retained
  // output by the time this tab is first opened. Mirrors `RunPanel`.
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
      termRef.current = { term, fit, written: 0, source: "", layout: null };
    }

    const entry = termRef.current;
    if (!state) return;
    // Cursor-based, not length-based: the retained buffer is front-trimmed at
    // its cap (see `output-buffer.ts`), so its length stops growing even
    // while new output keeps arriving. `drainOutput` also reports a rewind
    // (a fresh run replacing the buffer), which clears the terminal.
    const delta = drainOutput(state, entry.written);
    if (delta.reset) {
      entry.term.reset();
      entry.source = "";
      entry.written = 0;
    }
    if (delta.data.length > 0) {
      entry.source += new TextDecoder().decode(delta.data);
      entry.term.write(delta.data);
    }
    entry.written = delta.next;
    // New output may contain a line wider than anything seen so far; a pass
    // whose target is unchanged is an arithmetic early-out in `NaturalLog`.
    entry.layout?.apply();
  }, [id, state]);

  // A plain `window resize` listener misses the case that actually bit the
  // Run panel: this tab's pane is mounted while hidden (`display: none`)
  // behind whatever tab was active on a worktree switch, so its first layout
  // measures 0×0 and skips — the garbled, wide-spaced rendering you get once
  // the pane becomes visible. `ResizeObserver` fires on *any* box-size
  // change, including a hidden→visible transition, so it self-heals. Also
  // disposes the terminal whenever the worktree changes or the component
  // unmounts.
  //
  // Observed on the scroller (the pane's own box), not on the terminal box:
  // the natural-width layout changes the terminal box's width itself, and
  // observing that would feed its own changes back as "the pane moved".
  useEffect(() => {
    const el = containerRef.current;
    const scroller = scrollerRef.current;
    const entry = termRef.current;
    if (!el || !scroller || !entry) return;
    const layout = new NaturalLog({
      term: entry.term,
      fit: entry.fit,
      box: el,
      scroller,
      source: () => termRef.current?.source ?? "",
      onResize: (rows, cols) => {
        invoke("resize_provision", { key: id, rows, cols }).catch(() => {});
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

  // Pick up terminal font setting changes while this tab is open — see the
  // matching effect in `RunPanel` for why the ResizeObserver above can't
  // cover this (a font change alters the cell grid without changing the
  // container's box).
  useEffect(() => {
    const entry = termRef.current;
    if (!entry) return;
    if (!applyTerminalFont(entry.term, fontFamily, fontSize)) return;
    entry.layout?.apply();
  }, [fontFamily, fontSize]);

  /** Clear the log before a fresh run. Resetting the cursor here (rather than
   * only reacting to the empty state) means the replay effect writes the new
   * run's first output from the beginning even if bytes arrive before React
   * re-renders. */
  function resetLog() {
    const entry = termRef.current;
    if (!entry) return;
    entry.term.reset();
    entry.source = "";
    entry.written = 0;
    entry.layout?.apply();
  }

  async function handleRerun() {
    clearPaneError("setup", id);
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
      reportPaneError("setup", id, {
        title: "Setup didn't start",
        output: err,
        retry: "restart",
      });
    }
  }

  async function handleStop() {
    clearPaneError("setup", id);
    try {
      await invoke("stop_provision", { key: id });
    } catch (err) {
      reportPaneError("setup", id, {
        title: "Setup didn't stop",
        detail: "It's still running.",
        output: err,
        retry: "stop",
      });
    }
  }

  /** The banner's retry, matched to what failed; resolved at render. */
  function retry(error: PaneError): (() => void) | undefined {
    switch (error.retry) {
      case "restart":
        return () => void handleRerun();
      case "stop":
        return () => void handleStop();
      case "reload":
        return () => {
          clearPaneError("setup", id);
          loadSetupOutput(id);
        };
      default:
        return undefined;
    }
  }

  // The command itself, for the toolbar: `has_setup_command` only says one
  // exists. Re-read when the backend announces a project-settings save
  // (`projectSettingsVersion`), so an edit shows up in every open Setup tab
  // without a restart, even while its dialog is still up.
  const [setupCommand, setSetupCommand] = useState<string | null>(null);
  const settingsVersion = useStore((s) => s.projectSettingsVersion);
  // biome-ignore lint/correctness/useExhaustiveDependencies: settingsVersion is deliberately in the deps — it bumps when the backend announces a save so an already-open tab re-reads the command, even though the effect body doesn't reference it
  useEffect(() => {
    if (!hasCommand) return;
    let cancelled = false;
    invoke("get_project_settings", { project: wt.project })
      .then((settings) => {
        if (cancelled) return;
        // Anything but a non-blank string reads as "no command to name":
        // a throw in here would land past the `.catch` below.
        const cmd = settings?.setup_command;
        setSetupCommand(
          typeof cmd === "string" && cmd.trim() ? cmd.trim() : null,
        );
      })
      .catch(() => {
        if (!cancelled) setSetupCommand(null);
      });
    return () => {
      cancelled = true;
    };
  }, [hasCommand, wt.project, settingsVersion]);

  const { tone, text: title } =
    paneError?.retry === "restart" && !state?.running
      ? { tone: "failed" as const, text: "Setup didn't start" }
      : setupState(hasCommand, state);
  // Never run, or it failed: running it is the thing to do, so it's the
  // pane's primary action. After a clean run it steps back to an outline.
  const runIsPrimary = !state || tone === "failed";

  return (
    <div className="flex flex-col h-full">
      <PaneToolbar
        state={
          <PaneState
            tone={tone}
            text={title}
            command={hasCommand ? setupCommand : null}
          />
        }
      >
        {!hasCommand ? (
          <Button
            variant="primary"
            className={PANE_BUTTON}
            onClick={() => openProjectSettingsDialog(wt.project)}
          >
            <SlidersHorizontal size={14} />
            Add setup command
          </Button>
        ) : state?.running ? (
          <Button className={PANE_BUTTON} onClick={handleStop}>
            <Square size={14} />
            Stop setup
          </Button>
        ) : (
          <>
            <Button
              variant="ghost"
              className={PANE_BUTTON}
              onClick={() => openProjectSettingsDialog(wt.project)}
            >
              <SlidersHorizontal size={14} />
              Edit command
            </Button>
            <Button
              variant={runIsPrimary ? "primary" : undefined}
              className={PANE_BUTTON}
              onClick={handleRerun}
            >
              <RotateCw size={14} />
              {state ? "Run again" : "Run setup"}
            </Button>
          </>
        )}
      </PaneToolbar>
      {paneError && paneError.retry !== "reload" && (
        <PaneErrorBanner
          error={paneError}
          onRetry={retry(paneError)}
          retryLabel={paneError.retry === "stop" ? "Stop again" : undefined}
          onDismiss={() => clearPaneError("setup", id)}
        />
      )}
      <div ref={scrollerRef} className="log-scroll relative flex-1 min-h-0">
        {paneError?.retry === "reload" && (
          <PaneErrorFill
            error={paneError}
            onRetry={retry(paneError)}
            onDismiss={() => clearPaneError("setup", id)}
          />
        )}
        <div
          ref={containerRef}
          data-testid="provision-terminal"
          className="relative min-h-full py-1.5 px-2 xterm-fit"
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

/** How setup stands, as the toolbar shows it: one reading, so the mark and
 * the words can't disagree (about an unknown outcome, say). */
function setupState(
  hasCommand: boolean,
  state: { running: boolean; exit_code: number | null } | undefined,
): { tone: PaneTone; text: string } {
  if (!hasCommand) return { tone: "idle", text: "No setup command configured" };
  if (!state) return { tone: "idle", text: "Setup hasn't run" };
  if (state.running) return { tone: "running", text: "Running setup…" };
  if (state.exit_code === 0) return { tone: "ok", text: "Setup finished" };
  if (outcomeUnknown(state))
    return { tone: "idle", text: "Setup ended, outcome unknown" };
  return { tone: "failed", text: `Setup failed (exit ${state.exit_code})` };
}

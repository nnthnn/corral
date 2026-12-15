import { clearPaneError, reportPaneError } from "./pane-errors";
import { invoke } from "./tauri";

/** Stop `id`'s run, reporting a failure in its Run pane (and as a toast when
 * that pane isn't on screen). Shared with the command palette's Stop run.
 *
 * Owns the pane's error too: a stop, from wherever, supersedes whatever the
 * pane was showing (a failed start, a failed earlier stop). */
export async function stopRun(id: string): Promise<void> {
  clearPaneError("run", id);
  try {
    await invoke("stop_run", { key: id });
  } catch (err) {
    reportPaneError("run", id, {
      title: "Run didn't stop",
      detail: "It's still running.",
      output: err,
      retry: "stop",
    });
  }
}

/** The line under "… output didn't load": what's known about the process
 * whose log is missing, from the store's entry before the fetch. */
export function missingLogDetail(
  what: "The run" | "Setup",
  before: { running: boolean } | undefined,
): string | undefined {
  if (!before) return undefined;
  return before.running
    ? `${what} is still going. Only its log is missing.`
    : `${what} finished. Only its log is missing.`;
}

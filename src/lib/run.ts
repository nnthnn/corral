import { reportPaneError } from "./pane-errors";
import { invoke } from "./tauri";

/** Stop `id`'s run, reporting a failure in its Run pane (and as a toast when
 * that pane isn't on screen). Shared with the command palette's Stop run. */
export async function stopRun(id: string): Promise<void> {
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

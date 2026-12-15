import {
  type ErrorPane,
  type PaneError,
  type PaneRetry,
  useStore,
} from "../store";
import { selectWorktree } from "./actions";
import { errorText, showError, showWarning } from "./toasts";

export interface PaneErrorInput {
  kind?: "error" | "warning";
  title: string;
  detail?: string;
  /** Whatever the `catch` got; shown behind "Show details". */
  output?: unknown;
  retry?: PaneRetry;
  command?: string;
}

const PANE_LABEL: Record<ErrorPane, string> = { run: "Run", setup: "Setup" };

/** Report a Run or Setup failure where it happened: in that pane, which
 * shows it until dismissed or retried. If the pane isn't on screen (another
 * tab or worktree, or the command palette's Stop run from elsewhere), also
 * toast it, with a button that goes to the pane. */
export function reportPaneError(
  pane: ErrorPane,
  id: string,
  input: PaneErrorInput,
): void {
  const error: PaneError = { kind: input.kind ?? "error", title: input.title };
  if (input.detail) error.detail = input.detail;
  if (input.output !== undefined) error.output = errorText(input.output);
  if (input.retry) error.retry = input.retry;
  if (input.command) error.command = input.command;
  useStore.setState((s) => {
    const paneErrors = new Map(s.paneErrors);
    paneErrors.set(id, { ...paneErrors.get(id), [pane]: error });
    return { paneErrors };
  });
  const s = useStore.getState();
  if (s.selectedId === id && s.activeTab === pane) return;
  const toast = error.kind === "warning" ? showWarning : showError;
  toast({
    title: error.title,
    detail: error.detail,
    subject: id,
    output: error.output,
    action: {
      label: `Show ${PANE_LABEL[pane]}`,
      run: () => {
        selectWorktree(id);
        useStore.setState({ activeTab: pane });
      },
    },
  });
}

/** Drop a pane's error: dismissed, retried, or superseded by a fresh try. */
export function clearPaneError(pane: ErrorPane, id: string): void {
  const errors = useStore.getState().paneErrors.get(id);
  if (!errors?.[pane]) return;
  useStore.setState((s) => {
    const paneErrors = new Map(s.paneErrors);
    const rest = { ...paneErrors.get(id) };
    delete rest[pane];
    if (Object.keys(rest).length > 0) paneErrors.set(id, rest);
    else paneErrors.delete(id);
    return { paneErrors };
  });
}

/** The pane's current error, for its banner. */
export function usePaneError(
  pane: ErrorPane,
  id: string,
): PaneError | undefined {
  return useStore((s) => s.paneErrors.get(id)?.[pane]);
}

import { listen } from "@tauri-apps/api/event";
import { useStore } from "../store";
import type { RunState } from "../types";
import { decodeBase64 } from "./base64";
import {
  appendBoundedOutput,
  EMPTY_OUTPUT,
  MAX_RUN_OUTPUT_BYTES,
} from "./output-buffer";

interface OutputEvent {
  key: string;
  /** Base64-encoded PTY bytes — see `base64_bytes` in the backend. */
  data: string;
}

interface ExitEvent {
  key: string;
  code: number | null;
}

function appendOutput(prev: RunState | undefined, data: Uint8Array): RunState {
  return {
    ...appendBoundedOutput(prev, data, MAX_RUN_OUTPUT_BYTES),
    // Output only arrives from a live process, so this is a safe liveness
    // signal — and a live process has no exit code *yet*. Leaving one here
    // (inherited from a previous run whose exit event was missed, or kept by
    // `reconcileReattach`) would label this run's output with another run's
    // outcome. A missing code renders as "outcome unknown" (see
    // `outcomeUnknown`), so a stale code is worse than none. The previous
    // run's code also isn't lost by this: the reattach guard refetches
    // whenever `running` is true, and `reconcileReattach` keeps the backend
    // snapshot's `exit_code` for a finished entry.
    running: true,
    exit_code: null,
  };
}

/** Backend streams the Run tab's dev-server output over these events (see
 * `src-tauri/src/commands/run.rs`) — mirror them into the store so
 * `RunPanel` can render live without polling. Called once from
 * `bootstrap.ts`. */
export async function initRun(): Promise<void> {
  await listen<OutputEvent>("run-output", (event) => {
    const { key, data } = event.payload;
    const run = new Map(useStore.getState().run);
    run.set(key, appendOutput(run.get(key), decodeBase64(data)));
    useStore.setState({ run });
  });

  await listen<ExitEvent>("run-exit", (event) => {
    const { key, code } = event.payload;
    const run = new Map(useStore.getState().run);
    const prev = run.get(key);
    run.set(key, {
      output: prev?.output ?? EMPTY_OUTPUT,
      dropped: prev?.dropped ?? 0,
      running: false,
      exit_code: code,
    });
    useStore.setState({ run });
  });
}

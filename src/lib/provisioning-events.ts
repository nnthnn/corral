import { listen } from "@tauri-apps/api/event";
import { useStore } from "../store";
import type { ProvisionState } from "../types";
import { decodeBase64 } from "./base64";
import { loadAll } from "./data";
import {
  appendBoundedOutput,
  EMPTY_OUTPUT,
  MAX_PROVISION_OUTPUT_BYTES,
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

function appendOutput(
  prev: ProvisionState | undefined,
  data: Uint8Array,
): ProvisionState {
  return {
    ...appendBoundedOutput(prev, data, MAX_PROVISION_OUTPUT_BYTES),
    // See `run-events.ts`'s `appendOutput` — same reasoning: a live process
    // has no exit code yet, so a stale one from a previous run must not
    // survive into this one.
    running: true,
    exit_code: null,
  };
}

/** Backend streams a post-create setup command's output over these events
 * (see `src-tauri/src/commands/provision.rs`) — mirror them into the store
 * so `ProvisionPanel` can render live without polling. Also listens for
 * `project-settings-changed` (emitted by `save_project_settings`) so every
 * open Setup tab — and each worktree's `has_setup_command` flag — sees a
 * newly edited project setup command without an app restart. Called once
 * from `bootstrap.ts`. */
export async function initProvisioning(): Promise<void> {
  await listen<OutputEvent>("provision-output", (event) => {
    const { key, data } = event.payload;
    const provisioning = new Map(useStore.getState().provisioning);
    provisioning.set(
      key,
      appendOutput(provisioning.get(key), decodeBase64(data)),
    );
    useStore.setState({ provisioning });
  });

  await listen<ExitEvent>("provision-exit", (event) => {
    const { key, code } = event.payload;
    const provisioning = new Map(useStore.getState().provisioning);
    const prev = provisioning.get(key);
    provisioning.set(key, {
      output: prev?.output ?? EMPTY_OUTPUT,
      dropped: prev?.dropped ?? 0,
      running: false,
      exit_code: code,
    });
    useStore.setState({ provisioning });
  });

  await listen("project-settings-changed", () => {
    // Bump first so a mounted Setup tab re-reads its command at once, then
    // reload the worktrees so `has_setup_command` (which drives Run vs. Add)
    // follows the edit too.
    useStore.setState((s) => ({
      projectSettingsVersion: s.projectSettingsVersion + 1,
    }));
    void loadAll();
  });
}

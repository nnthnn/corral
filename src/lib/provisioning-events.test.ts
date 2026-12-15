import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import { initProvisioning } from "./provisioning-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const bytes = (...values: number[]) => Uint8Array.from(values);

const listeners = new Map<string, (event: { payload: unknown }) => void>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((name: string, cb: (event: { payload: unknown }) => void) => {
    listeners.set(name, cb);
    return Promise.resolve(() => {});
  }),
}));

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  listeners.clear();
  vi.mocked(invoke).mockReset().mockResolvedValue([]);
});

describe("initProvisioning", () => {
  it("appends output chunks for a key across multiple events", async () => {
    await initProvisioning();
    listeners.get("provision-output")?.({
      payload: { key: "corral/weeding", data: "aGk=" },
    });
    listeners.get("provision-output")?.({
      payload: { key: "corral/weeding", data: "IQ==" },
    });

    const state = useStore.getState().provisioning.get("corral/weeding");
    expect(Array.from(state?.output ?? [])).toEqual([104, 105, 33]);
    expect(state?.running).toBe(true);
    expect(state?.exit_code).toBeNull();
  });

  it("marks a run finished on provision-exit, keeping its output", async () => {
    await initProvisioning();
    listeners.get("provision-output")?.({
      payload: { key: "corral/weeding", data: "aA==" },
    });
    listeners.get("provision-exit")?.({
      payload: { key: "corral/weeding", code: 0 },
    });

    const state = useStore.getState().provisioning.get("corral/weeding");
    expect(Array.from(state?.output ?? [])).toEqual([104]);
    expect(state?.running).toBe(false);
    expect(state?.exit_code).toBe(0);
  });

  it("writes a fresh run's output without a previous run's exit code", async () => {
    await initProvisioning();
    useStore.setState({
      provisioning: new Map([
        ["corral/weeding", { output: bytes(104), running: true, exit_code: 1 }],
      ]),
    });
    listeners.get("provision-output")?.({
      payload: { key: "corral/weeding", data: "IQ==" },
    });

    const state = useStore.getState().provisioning.get("corral/weeding");
    expect(Array.from(state?.output ?? [])).toEqual([104, 33]);
    expect(state?.running).toBe(true);
    expect(state?.exit_code).toBeNull();
  });

  it("caps retained output instead of growing unbounded", async () => {
    await initProvisioning();
    const cap = 256 * 1024;
    listeners.get("provision-output")?.({
      // 256KB of 0x01 bytes, base64-encoded.
      payload: { key: "corral/weeding", data: btoa("\x01".repeat(cap)) },
    });
    listeners.get("provision-output")?.({
      payload: { key: "corral/weeding", data: "AgM=" },
    });

    const state = useStore.getState().provisioning.get("corral/weeding");
    expect(state?.output.length).toBe(cap);
    expect(state?.dropped).toBe(2);
    // The oldest bytes were trimmed, so the tail is the most recent chunk.
    expect(Array.from(state?.output ?? []).slice(-2)).toEqual([2, 3]);
  });

  it("re-reads the worktrees when the backend announces a project-settings save", async () => {
    await initProvisioning();
    const before = useStore.getState().projectSettingsVersion;
    expect(listeners.has("project-settings-changed")).toBe(true);

    listeners.get("project-settings-changed")?.({ payload: undefined });

    expect(useStore.getState().projectSettingsVersion).toBe(before + 1);
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("list_worktrees", undefined);
    });
  });
});

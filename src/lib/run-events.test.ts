import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import { initRun } from "./run-events";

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
});

describe("initRun", () => {
  it("appends output chunks for a key across multiple events", async () => {
    await initRun();
    listeners.get("run-output")?.({
      payload: { key: "corral/weeding", data: "aGk=" },
    });
    listeners.get("run-output")?.({
      payload: { key: "corral/weeding", data: "IQ==" },
    });

    const state = useStore.getState().run.get("corral/weeding");
    expect(Array.from(state?.output ?? [])).toEqual([104, 105, 33]);
    expect(state?.running).toBe(true);
    expect(state?.exit_code).toBeNull();
  });

  it("marks a run finished on run-exit, keeping its output", async () => {
    await initRun();
    listeners.get("run-output")?.({
      payload: { key: "corral/weeding", data: "aA==" },
    });
    listeners.get("run-exit")?.({
      payload: { key: "corral/weeding", code: 0 },
    });

    const state = useStore.getState().run.get("corral/weeding");
    expect(Array.from(state?.output ?? [])).toEqual([104]);
    expect(state?.running).toBe(false);
    expect(state?.exit_code).toBe(0);
  });

  it("writes the current run's output even after a previous run exited", async () => {
    // The reattach guard refetches whenever `running` is true, so a missed
    // `run-exit` leaves the *previous* run's exit code on the entry while the
    // new run streams into it (see `reconcileReattach`, which deliberately
    // keeps the snapshot's code). A live append must not therefore inherit
    // that stale code — it would mislabel the new run's output as a finished
    // process's.
    await initRun();
    listeners.get("run-output")?.({
      payload: { key: "corral/weeding", data: "aA==" },
    });
    listeners.get("run-exit")?.({
      payload: { key: "corral/weeding", code: 0 },
    });
    // The store then still reads `running: true` (a missed exit, or a
    // reattach snapshot that kept the code) while the new run's output
    // arrives.
    useStore.setState({
      run: new Map([
        ["corral/weeding", { output: bytes(104), running: true, exit_code: 0 }],
      ]),
    });
    listeners.get("run-output")?.({
      payload: { key: "corral/weeding", data: "IQ==" },
    });

    const state = useStore.getState().run.get("corral/weeding");
    expect(Array.from(state?.output ?? [])).toEqual([104, 33]);
    expect(state?.running).toBe(true);
    expect(state?.exit_code).toBeNull();
  });

  it("caps retained output instead of growing unbounded", async () => {
    await initRun();
    const cap = 1024 * 1024;
    listeners.get("run-output")?.({
      // 1MB of 0x01 bytes, base64-encoded.
      payload: { key: "corral/weeding", data: btoa("\x01".repeat(cap)) },
    });
    listeners.get("run-output")?.({
      payload: { key: "corral/weeding", data: "AgM=" },
    });

    const state = useStore.getState().run.get("corral/weeding");
    expect(state?.output.length).toBe(cap);
    expect(state?.dropped).toBe(2);
    expect(Array.from(state?.output ?? []).slice(-2)).toEqual([2, 3]);
  });
});

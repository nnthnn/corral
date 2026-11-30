import { describe, expect, it } from "vitest";
import {
  appendBoundedOutput,
  drainOutput,
  reconcileReattach,
} from "./output-buffer";

describe("appendBoundedOutput", () => {
  it("appends without trimming below the cap", () => {
    expect(appendBoundedOutput(undefined, [1, 2], 10)).toEqual({
      output: [1, 2],
      dropped: 0,
    });
    expect(
      appendBoundedOutput({ output: [1, 2], dropped: 0 }, [3], 10),
    ).toEqual({ output: [1, 2, 3], dropped: 0 });
  });

  it("trims the oldest bytes and records how many were dropped", () => {
    const first = appendBoundedOutput(undefined, [1, 2, 3, 4], 4);
    const second = appendBoundedOutput(first, [5, 6], 4);
    expect(second).toEqual({ output: [3, 4, 5, 6], dropped: 2 });
  });
});

describe("drainOutput", () => {
  it("returns everything after the cursor", () => {
    const state = { output: [1, 2, 3, 4], dropped: 0 };
    expect(drainOutput(state, 0)).toEqual({
      data: [1, 2, 3, 4],
      next: 4,
      reset: false,
    });
    expect(drainOutput(state, 2)).toEqual({
      data: [3, 4],
      next: 4,
      reset: false,
    });
  });

  it("returns nothing once the cursor has caught up", () => {
    expect(drainOutput({ output: [1, 2], dropped: 0 }, 2)).toEqual({
      data: [],
      next: 2,
      reset: false,
    });
  });

  it("returns only new bytes after the buffer front-trimmed at its cap", () => {
    // Capped at 4: [1,2,3,4] was fully drained, then 5 and 6 arrived and
    // pushed 1 and 2 off the front. The length is unchanged (4), which is
    // exactly why a length-based cursor froze the terminal here.
    const state = { output: [3, 4, 5, 6], dropped: 2 };
    expect(drainOutput(state, 4)).toEqual({
      data: [5, 6],
      next: 6,
      reset: false,
    });
  });

  it("skips bytes trimmed before the cursor could catch up", () => {
    // The renderer last saw byte 1, but five bytes were trimmed since; the
    // oldest retained byte is all it can be shown.
    const state = { output: [6, 7, 8, 9], dropped: 5 };
    expect(drainOutput(state, 1)).toEqual({
      data: [6, 7, 8, 9],
      next: 9,
      reset: false,
    });
  });

  it("reports a reset when the stream rewinds for a fresh run", () => {
    // A fresh run reset the buffer; the cursor still points at the old run's
    // end, so the caller must clear before replaying.
    expect(drainOutput({ output: [], dropped: 0 }, 500)).toEqual({
      data: [],
      next: 0,
      reset: true,
    });
    expect(drainOutput({ output: [7, 8], dropped: 0 }, 500)).toEqual({
      data: [7, 8],
      next: 2,
      reset: true,
    });
  });
});

describe("reconcileReattach", () => {
  it("keeps the backend's exit code for an entry that still looks running", () => {
    // The missed-exit case this exists for: setup finished with 0, the exit
    // event never landed, and the snapshot has the real code.
    const next = reconcileReattach(
      { output: [1], dropped: 0, running: true, exit_code: null },
      { output: [1], dropped: 0, running: false, exit_code: 0 },
    );
    expect(next).toEqual({
      output: [1],
      dropped: 0,
      running: false,
      exit_code: 0,
    });
  });

  it("discards a snapshot the store has already moved past", () => {
    expect(
      reconcileReattach(
        { output: [1], dropped: 0, running: false, exit_code: 3 },
        { output: [1], dropped: 0, running: true, exit_code: null },
      ),
    ).toBeUndefined();
  });

  it("heals a finished entry whose exit event was missed", () => {
    // The store already says `running: false` (a `run-exit` landed, or the
    // panel restored a finished entry) but never got the code. The snapshot
    // is the only place the real value can come from, so discarding it — the
    // old behaviour — left the entry showing "exited, code unknown" forever.
    expect(
      reconcileReattach(
        { output: [1], dropped: 0, running: false, exit_code: null },
        { output: [1], dropped: 0, running: false, exit_code: 7 },
      ),
    ).toEqual({ output: [1], dropped: 0, running: false, exit_code: 7 });
  });

  it("leaves a finished entry with a known exit code alone", () => {
    // Nothing to heal, and the store's bytes are newer than the snapshot's.
    expect(
      reconcileReattach(
        { output: [1, 2], dropped: 0, running: false, exit_code: 0 },
        { output: [1], dropped: 0, running: false, exit_code: 0 },
      ),
    ).toBeUndefined();
  });

  it("keeps an unknown exit code when the snapshot has none either", () => {
    // A killed run reports `None` for its code; that isn't a value to adopt.
    expect(
      reconcileReattach(
        { output: [1], dropped: 0, running: false, exit_code: null },
        { output: [1], dropped: 0, running: false, exit_code: null },
      ),
    ).toBeUndefined();
  });

  it("merges output that arrived after the snapshot was taken", () => {
    const next = reconcileReattach(
      { output: [1, 2, 3], dropped: 0, running: true, exit_code: null },
      { output: [1, 2], dropped: 0, running: true, exit_code: null },
    );
    expect(next).toEqual({
      output: [1, 2, 3],
      dropped: 0,
      running: true,
      exit_code: null,
    });
  });

  it("keeps the store's dropped count when the backend buffer is shorter", () => {
    // The store has already trimmed past its cap (so it holds the newest
    // bytes of a stream starting at absolute offset `dropped`), and the
    // backend's snapshot is a *shorter, older* window. Adopting its `dropped`
    // would rewind the absolute cursor the terminal writes from, replaying
    // bytes it already rendered.
    const next = reconcileReattach(
      { output: [2, 3, 4], dropped: 2, running: true, exit_code: null },
      { output: [1, 2], dropped: 0, running: true, exit_code: null },
    );
    expect(next).toEqual({
      output: [2, 3, 4],
      dropped: 2,
      running: true,
      exit_code: null,
    });
  });

  it("installs a snapshot over no entry at all", () => {
    const fetched = { output: [9], dropped: 0, running: true, exit_code: null };
    expect(reconcileReattach(undefined, fetched)).toEqual(fetched);
  });
});

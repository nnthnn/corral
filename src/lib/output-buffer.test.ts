import { describe, expect, it } from "vitest";
import {
  appendBoundedOutput,
  decodeSnapshot,
  drainOutput,
  type OutputEntry,
  reconcileReattach,
} from "./output-buffer";

describe("appendBoundedOutput", () => {
  it("appends without trimming below the cap", () => {
    expect(appendBoundedOutput(undefined, [1, 2], 10)).toEqual({
      output: [1, 2],
      dropped: 0,
      unsynced: 2,
    });
    expect(
      appendBoundedOutput({ output: [1, 2], dropped: 0 }, [3], 10),
    ).toEqual({ output: [1, 2, 3], dropped: 0, unsynced: 1 });
  });

  it("trims the oldest bytes and records how many were dropped", () => {
    const first = appendBoundedOutput(undefined, [1, 2, 3, 4], 4);
    const second = appendBoundedOutput(first, [5, 6], 4);
    expect(second).toEqual({ output: [3, 4, 5, 6], dropped: 2, unsynced: 2 });
  });

  it("counts the whole chunk as unsynced even when trimming ate into it", () => {
    // The event pushed all four bytes; an older snapshot is missing the last
    // two of them no matter how much the trim kept.
    expect(appendBoundedOutput(undefined, [1, 2, 3, 4], 2)).toEqual({
      output: [3, 4],
      dropped: 2,
      unsynced: 4,
    });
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
  /** Generous cap for the cases that aren't about trimming. */
  const CAP = 1024;

  /** Most cases here are "nothing landed between issuing the fetch and its
   * answer", so the store entry at answer time is `before` itself. */
  const same = (before: OutputEntry, fetched: OutputEntry | null) =>
    reconcileReattach(before, before, fetched, CAP);

  it("keeps the backend's exit code for an entry that still looks running", () => {
    // The missed-exit case this exists for: setup finished with 0, the exit
    // event never landed, and the snapshot has the real code. Annotated so
    // `exit_code` is `number | null` on both sides.
    const entry: OutputEntry = {
      output: [1],
      dropped: 0,
      running: true,
      exit_code: null,
    };
    expect(
      same(entry, { output: [1], dropped: 0, running: false, exit_code: 0 }),
    ).toEqual({
      output: [1],
      dropped: 0,
      running: false,
      exit_code: 0,
    });
  });

  it("discards a snapshot the store has already moved past", () => {
    // Something replaced the entry after the fetch was issued.
    const before: OutputEntry = {
      output: [1],
      dropped: 0,
      running: true,
      exit_code: null,
    };
    const current: OutputEntry = {
      output: [1],
      dropped: 0,
      running: false,
      exit_code: 3,
    };
    expect(reconcileReattach(before, current, current, CAP)).toBeUndefined();
  });

  it("never settles a run that started while the fetch was in flight", () => {
    // Start seeds a brand-new entry while the mount-time fetch (issued when
    // the store had nothing) is still in flight; the backend read its answer
    // before `start_run` registered the process, so it says `None`. Applying
    // that would mark the live run exited.
    const fresh = { output: [], dropped: 0, running: true, exit_code: null };
    expect(reconcileReattach(undefined, fresh, null, CAP)).toBeUndefined();
  });

  it("heals a finished entry whose exit event was missed", () => {
    // The store already says `running: false` (a `run-exit` landed, or the
    // panel restored a finished entry) but never got the code. The snapshot
    // is the only place the real value can come from, so discarding it — the
    // old behaviour — left the entry showing "exited, code unknown" forever.
    const entry = { output: [1], dropped: 0, running: false, exit_code: null };
    expect(
      same(entry, { output: [1], dropped: 0, running: false, exit_code: 7 }),
    ).toEqual({ output: [1], dropped: 0, running: false, exit_code: 7 });
  });

  it("leaves a finished entry with a known exit code alone", () => {
    // Nothing to heal, and the store's bytes are newer than the snapshot's.
    const entry = { output: [1, 2], dropped: 0, running: false, exit_code: 0 };
    expect(
      same(entry, { output: [1], dropped: 0, running: false, exit_code: 0 }),
    ).toBeUndefined();
  });

  it("keeps an unknown exit code when the snapshot has none either", () => {
    // A killed run reports `None` for its code; that isn't a value to adopt.
    const entry = { output: [1], dropped: 0, running: false, exit_code: null };
    expect(
      same(entry, { output: [1], dropped: 0, running: false, exit_code: null }),
    ).toBeUndefined();
  });

  it("leaves the store alone when it is ahead of the snapshot", () => {
    // Both are the same stream, the store one chunk ahead of the snapshot;
    // the store's bytes win and nothing is re-copied from the snapshot.
    const entry = {
      output: [1, 2, 3],
      dropped: 4,
      running: true,
      exit_code: null,
    };
    expect(
      same(entry, {
        output: [1, 2],
        dropped: 4,
        running: true,
        exit_code: null,
      }),
    ).toBeUndefined();
  });

  it("still takes the exit code when a snapshot lags the last live event", () => {
    // The event for "hi" landed in the store, but the snapshot was read just
    // before the backend appended those bytes — its buffer is the *previous*
    // command's. The store's current state is at least as finished as the
    // snapshot's, so the exit code still has to be adopted.
    const entry = {
      output: [104, 105],
      dropped: 0,
      running: false,
      exit_code: null,
      unsynced: 2,
    };
    expect(
      same(entry, {
        output: [104],
        dropped: 0,
        running: false,
        exit_code: 7,
      }),
    ).toEqual({
      output: [104, 105],
      dropped: 0,
      running: false,
      exit_code: 7,
      unsynced: 2,
    });
  });

  it("appends past a trimmed store's absolute end, not its length", () => {
    // The store trimmed its first 2 bytes, so it holds [3, 4] while its
    // stream ends at absolute offset 4. A snapshot carrying [1, 2, 3, 4, 5]
    // has exactly one byte the store lacks — "5" — and nothing before it may
    // be re-appended.
    const entry = {
      output: [3, 4],
      dropped: 2,
      running: true,
      exit_code: null,
    };
    expect(
      same(entry, {
        output: [1, 2, 3, 4, 5],
        dropped: 0,
        running: true,
        exit_code: null,
      }),
    ).toEqual({
      output: [3, 4, 5],
      dropped: 2,
      running: true,
      exit_code: null,
    });
  });

  it("appends the snapshot bytes the store is missing", () => {
    // A store that hasn't seen the newest chunk (the listener was attached
    // after the fetch was issued) still ends up with it.
    const entry = {
      output: [1, 2],
      dropped: 0,
      running: true,
      exit_code: null,
    };
    expect(
      same(entry, {
        output: [1, 2, 3],
        dropped: 0,
        running: true,
        exit_code: null,
      }),
    ).toEqual({
      output: [1, 2, 3],
      dropped: 0,
      running: true,
      exit_code: null,
    });
  });

  it("leaves the store alone when the snapshot adds nothing", () => {
    // The whole stream is already in the store and liveness agrees: no reason
    // to copy a possibly megabyte-long array into an identical entry.
    const entry = {
      output: [1, 2],
      dropped: 0,
      running: true,
      exit_code: null,
    };
    expect(
      same(entry, { output: [1], dropped: 0, running: true, exit_code: null }),
    ).toBeUndefined();
    expect(
      same(entry, {
        output: [1, 2],
        dropped: 0,
        running: true,
        exit_code: null,
      }),
    ).toBeUndefined();
  });

  it("promotes a running entry the snapshot says has finished", () => {
    const entry = {
      output: [1, 2],
      dropped: 0,
      running: true,
      exit_code: null,
    };
    expect(
      same(entry, { output: [1, 2], dropped: 0, running: false, exit_code: 4 }),
    ).toEqual({ output: [1, 2], dropped: 0, running: false, exit_code: 4 });
  });

  it("settles a brand-new entry the backend has no run for", () => {
    // Seeded optimistically by Start/Re-run, but the backend's snapshot — the
    // only evidence of a live process — says it had written nothing. Nothing
    // else would ever clear `running`, so the panel would offer a Stop button
    // for a process that doesn't exist.
    //
    // `has_output: false` comes from a real snapshot: the panel refetches
    // whenever an entry has no output and no exit code, and the decoded
    // snapshot for a silent run carries the flag.
    const entry = {
      output: [],
      dropped: 0,
      running: true,
      exit_code: null,
      has_output: false,
    };
    expect(same(entry, null)).toEqual({
      output: [],
      dropped: 0,
      running: false,
      exit_code: null,
      has_output: false,
    });
  });

  it("doesn't settle a running entry that already has bytes", () => {
    // A flushed-then-registered run can legitimately resolve `None` while
    // output is still streaming; that entry is mid-run, not gone.
    const entry = { output: [1], dropped: 0, running: true, exit_code: null };
    expect(same(entry, null)).toBeUndefined();
  });

  it("doesn't settle a running entry whose snapshot had written nothing yet", () => {
    // The store knows a run is live (`has_output: true` — a chunk already
    // arrived), while a second snapshot being reconciled says the backend held
    // nothing: that is `pty_process::start`'s spawn-to-register window, not a
    // process that is gone, so `running` must stand.
    const entry = {
      output: [],
      dropped: 0,
      running: true,
      exit_code: null,
      has_output: true,
    };
    expect(
      reconcileReattach(
        entry,
        entry,
        {
          output: [],
          dropped: 0,
          running: true,
          exit_code: null,
          has_output: false,
        },
        CAP,
      ),
    ).toBeUndefined();
  });

  it("ignores a null snapshot for an entry that already finished", () => {
    const entry = { output: [], dropped: 0, running: false, exit_code: 0 };
    expect(same(entry, null)).toBeUndefined();
  });

  it("installs nothing for a null snapshot over no entry at all", () => {
    expect(reconcileReattach(undefined, undefined, null, CAP)).toBeUndefined();
  });

  it("never rewinds the store's dropped count to a shorter snapshot's", () => {
    // The store has already trimmed past its cap (so it holds the newest
    // bytes of a stream starting at absolute offset `dropped`), and the
    // backend's snapshot is a *shorter, older* window. It adds nothing past
    // the store's absolute end, so it is discarded — adopting its `dropped`
    // would rewind the absolute cursor the terminal writes from, replaying
    // bytes it already rendered.
    const entry = {
      output: [2, 3, 4],
      dropped: 2,
      running: true,
      exit_code: null,
    };
    expect(
      same(entry, {
        output: [1, 2],
        dropped: 0,
        running: true,
        exit_code: null,
      }),
    ).toBeUndefined();
  });

  it("installs a snapshot over no entry at all", () => {
    const fetched = { output: [9], dropped: 0, running: true, exit_code: null };
    expect(reconcileReattach(undefined, undefined, fetched, CAP)).toEqual(
      fetched,
    );
  });

  it("caps a first install over no entry at all", () => {
    // A silent run's first reconcile installs the whole 32 MB backend buffer
    // unless it is capped like a merge is; appends never trim back under
    // `max` once it has been exceeded.
    expect(
      reconcileReattach(
        undefined,
        undefined,
        { output: [1, 2, 3, 4], dropped: 0, running: true, exit_code: null },
        2,
      ),
    ).toEqual({
      output: [3, 4],
      dropped: 2,
      running: true,
      exit_code: null,
    });
  });

  it("doesn't replay the last live chunk from a later snapshot", () => {
    // Two reconciles against the same backend stream: a mount-time fetch and
    // then the Start probe, or two panel mounts. The live event already
    // carried bytes 3-4, and the snapshot was read *before* those reached the
    // backend's buffer, so it stops at the start of that chunk. Re-appending
    // them would print the tail of the log twice.
    const live = {
      output: [1, 2, 3, 4],
      dropped: 0,
      running: true,
      exit_code: null,
      unsynced: 2,
    };
    const stale = {
      output: [1, 2],
      dropped: 0,
      running: true,
      exit_code: null,
    };
    // The store already holds those bytes, so a snapshot that only reaches
    // their start must not append them a second time.
    expect(reconcileReattach(live, live, stale, CAP)).toBeUndefined();
  });

  it("caps the merged entry at the caller's limit", () => {
    // The snapshot is the backend's 32 MB buffer, the store's cap is far
    // smaller. Installing it whole would hand the panel an entry bigger than
    // any live append could keep — and appends never trim back under the cap
    // once it's exceeded. The trim advances the absolute cursor like an
    // append would, so the terminal doesn't lose its place.
    const entry = {
      output: [1, 2],
      dropped: 0,
      running: true,
      exit_code: null,
    };
    expect(
      reconcileReattach(
        entry,
        entry,
        { output: [1, 2, 3, 4, 5], dropped: 0, running: true, exit_code: null },
        3,
      ),
    ).toEqual({
      output: [3, 4, 5],
      dropped: 2,
      running: true,
      exit_code: null,
    });
  });
});

describe("decodeSnapshot", () => {
  it("turns the base64 output back into bytes with a zero dropped offset", () => {
    expect(
      decodeSnapshot({
        output: "aGk=",
        running: false,
        exit_code: 0,
        has_output: true,
      }),
    ).toEqual({
      output: [104, 105],
      dropped: 0,
      running: false,
      exit_code: 0,
      has_output: true,
    });
  });

  it("keeps a missing run as null", () => {
    expect(decodeSnapshot(null)).toBeNull();
    expect(decodeSnapshot(undefined)).toBeNull();
  });
});

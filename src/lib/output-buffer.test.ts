import { describe, expect, it } from "vitest";
import {
  appendBoundedOutput,
  decodeSnapshot,
  drainOutput,
  EMPTY_OUTPUT,
  type OutputEntry,
  reconcileReattach,
} from "./output-buffer";

/** `output` is a `Uint8Array` — these tests assert on its contents, so this
 * reads it back as a plain array for readable expectations. */
const arr = (u: Uint8Array) => Array.from(u);

describe("appendBoundedOutput", () => {
  it("appends without trimming below the cap", () => {
    const a = appendBoundedOutput(undefined, Uint8Array.of(1, 2), 10);
    expect(arr(a.output)).toEqual([1, 2]);
    expect(a.dropped).toBe(0);

    const b = appendBoundedOutput(a, Uint8Array.of(3), 10);
    expect(arr(b.output)).toEqual([1, 2, 3]);
    expect(b.dropped).toBe(0);
  });

  it("trims the oldest bytes and records how many were dropped", () => {
    const first = appendBoundedOutput(undefined, Uint8Array.of(1, 2, 3, 4), 4);
    const second = appendBoundedOutput(first, Uint8Array.of(5, 6), 4);
    expect(arr(second.output)).toEqual([3, 4, 5, 6]);
    expect(second.dropped).toBe(2);
  });

  it("keeps only the tail of a chunk larger than the cap", () => {
    const out = appendBoundedOutput(undefined, Uint8Array.of(1, 2, 3, 4), 2);
    expect(arr(out.output)).toEqual([3, 4]);
    expect(out.dropped).toBe(2);
  });

  it("counts the dropped bytes when both the retained window and the chunk overflow", () => {
    // Retained 3 bytes, chunk 4, cap 5: the result is the newest 5 of 7, so 2
    // are dropped — one from the retained front, one from the chunk's head.
    const prev = appendBoundedOutput(undefined, Uint8Array.of(1, 2, 3), 5);
    const out = appendBoundedOutput(prev, Uint8Array.of(4, 5, 6, 7), 5);
    expect(arr(out.output)).toEqual([3, 4, 5, 6, 7]);
    expect(out.dropped).toBe(2);
  });
});

describe("drainOutput", () => {
  it("returns everything after the cursor", () => {
    const state = { output: Uint8Array.of(1, 2, 3, 4), dropped: 0 };
    const all = drainOutput(state, 0);
    expect(arr(all.data)).toEqual([1, 2, 3, 4]);
    expect(all.next).toBe(4);
    expect(all.reset).toBe(false);

    const some = drainOutput(state, 2);
    expect(arr(some.data)).toEqual([3, 4]);
    expect(some.next).toBe(4);
  });

  it("returns nothing once the cursor has caught up", () => {
    const out = drainOutput({ output: Uint8Array.of(1, 2), dropped: 0 }, 2);
    expect(out.data.length).toBe(0);
    expect(out.next).toBe(2);
    expect(out.reset).toBe(false);
  });

  it("returns only new bytes after the buffer front-trimmed at its cap", () => {
    // Capped at 4: [1,2,3,4] was fully drained, then 5 and 6 arrived and
    // pushed 1 and 2 off the front. The length is unchanged (4), which is
    // exactly why a length-based cursor froze the terminal here.
    const state = { output: Uint8Array.of(3, 4, 5, 6), dropped: 2 };
    const out = drainOutput(state, 4);
    expect(arr(out.data)).toEqual([5, 6]);
    expect(out.next).toBe(6);
    expect(out.reset).toBe(false);
  });

  it("skips bytes trimmed before the cursor could catch up", () => {
    // The renderer last saw byte 1, but five bytes were trimmed since; the
    // oldest retained byte is all it can be shown.
    const state = { output: Uint8Array.of(6, 7, 8, 9), dropped: 5 };
    const out = drainOutput(state, 1);
    expect(arr(out.data)).toEqual([6, 7, 8, 9]);
    expect(out.next).toBe(9);
    expect(out.reset).toBe(false);
  });

  it("reports a reset when the stream rewinds for a fresh run", () => {
    // A fresh run reset the buffer; the cursor still points at the old run's
    // end, so the caller must clear before replaying.
    const empty = drainOutput({ output: EMPTY_OUTPUT, dropped: 0 }, 500);
    expect(empty.data.length).toBe(0);
    expect(empty.next).toBe(0);
    expect(empty.reset).toBe(true);

    const seeded = drainOutput(
      { output: Uint8Array.of(7, 8), dropped: 0 },
      500,
    );
    expect(arr(seeded.data)).toEqual([7, 8]);
    expect(seeded.next).toBe(2);
    expect(seeded.reset).toBe(true);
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
    // event never landed, and the snapshot has the real code.
    const entry: OutputEntry = {
      output: Uint8Array.of(1),
      dropped: 0,
      running: true,
      exit_code: null,
    };
    const out = same(entry, {
      output: Uint8Array.of(1),
      dropped: 0,
      running: false,
      exit_code: 0,
    });
    expect(arr(out?.output ?? EMPTY_OUTPUT)).toEqual([1]);
    expect(out).toMatchObject({ dropped: 0, running: false, exit_code: 0 });
  });

  it("discards a snapshot the store has already moved past", () => {
    // Something replaced the entry after the fetch was issued.
    const before: OutputEntry = {
      output: Uint8Array.of(1),
      dropped: 0,
      running: true,
      exit_code: null,
    };
    const current: OutputEntry = {
      output: Uint8Array.of(1),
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
    const fresh = {
      output: EMPTY_OUTPUT,
      dropped: 0,
      running: true,
      exit_code: null,
    };
    expect(reconcileReattach(undefined, fresh, null, CAP)).toBeUndefined();
  });

  it("heals a finished entry whose exit event was missed", () => {
    // The store already says `running: false` (a `run-exit` landed, or the
    // panel restored a finished entry) but never got the code. The snapshot
    // is the only place the real value can come from, so discarding it — the
    // old behaviour — left the entry showing "exited, code unknown" forever.
    const entry = {
      output: Uint8Array.of(1),
      dropped: 0,
      running: false,
      exit_code: null,
    };
    const out = same(entry, {
      output: Uint8Array.of(1),
      dropped: 0,
      running: false,
      exit_code: 7,
    });
    expect(arr(out?.output ?? EMPTY_OUTPUT)).toEqual([1]);
    expect(out).toMatchObject({ dropped: 0, running: false, exit_code: 7 });
  });

  it("leaves a finished entry with a known exit code alone", () => {
    // Nothing to heal, and the store's bytes are newer than the snapshot's.
    const entry = {
      output: Uint8Array.of(1, 2),
      dropped: 0,
      running: false,
      exit_code: 0,
    };
    expect(
      same(entry, {
        output: Uint8Array.of(1),
        dropped: 0,
        running: false,
        exit_code: 0,
      }),
    ).toBeUndefined();
  });

  it("keeps an unknown exit code when the snapshot has none either", () => {
    // A killed run reports `None` for its code; that isn't a value to adopt.
    const entry = {
      output: Uint8Array.of(1),
      dropped: 0,
      running: false,
      exit_code: null,
    };
    expect(
      same(entry, {
        output: Uint8Array.of(1),
        dropped: 0,
        running: false,
        exit_code: null,
      }),
    ).toBeUndefined();
  });

  it("leaves the store alone when it is ahead of the snapshot", () => {
    // Both are the same stream, the store one chunk ahead of the snapshot;
    // the store's bytes win and nothing is re-copied from the snapshot.
    const entry = {
      output: Uint8Array.of(1, 2, 3),
      dropped: 4,
      running: true,
      exit_code: null,
    };
    expect(
      same(entry, {
        output: Uint8Array.of(1, 2),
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
      output: Uint8Array.of(104, 105),
      dropped: 0,
      running: false,
      exit_code: null,
    };
    const out = same(entry, {
      output: Uint8Array.of(104),
      dropped: 0,
      running: false,
      exit_code: 7,
    });
    expect(arr(out?.output ?? EMPTY_OUTPUT)).toEqual([104, 105]);
    expect(out).toMatchObject({ dropped: 0, running: false, exit_code: 7 });
  });

  it("never adds bytes to an entry the store already has", () => {
    // An existing entry and a live running snapshot are both windows into the
    // same stream, but they're trimmed independently and nothing records
    // where each one starts — so merging them would sometimes append bytes
    // the terminal already wrote. The snapshot's bytes reach the store through
    // live `-output` events instead.
    const entry = {
      output: Uint8Array.of(1, 2),
      dropped: 0,
      running: true,
      exit_code: null,
    };
    expect(
      reconcileReattach(
        entry,
        entry,
        {
          output: Uint8Array.of(1, 2, 3, 4),
          dropped: 0,
          running: true,
          exit_code: null,
        },
        CAP,
      ),
    ).toBeUndefined();
  });

  it("never merges even when the store is ahead of a trimmed snapshot", () => {
    // The case that made merging unsafe: the store trimmed 2 bytes and holds
    // [3, 4], the snapshot holds the same content from a different offset.
    const entry = {
      output: Uint8Array.of(3, 4),
      dropped: 2,
      running: true,
      exit_code: null,
    };
    expect(
      reconcileReattach(
        entry,
        entry,
        {
          output: Uint8Array.of(1, 2, 3, 4, 5),
          dropped: 0,
          running: true,
          exit_code: null,
        },
        CAP,
      ),
    ).toBeUndefined();
  });

  it("leaves the store alone when the snapshot adds nothing", () => {
    // The whole stream is already in the store and liveness agrees: no reason
    // to copy a possibly megabyte-long array into an identical entry.
    const entry = {
      output: Uint8Array.of(1, 2),
      dropped: 0,
      running: true,
      exit_code: null,
    };
    expect(
      same(entry, {
        output: Uint8Array.of(1),
        dropped: 0,
        running: true,
        exit_code: null,
      }),
    ).toBeUndefined();
    expect(
      same(entry, {
        output: Uint8Array.of(1, 2),
        dropped: 0,
        running: true,
        exit_code: null,
      }),
    ).toBeUndefined();
  });

  it("promotes a running entry the snapshot says has finished", () => {
    const entry = {
      output: Uint8Array.of(1, 2),
      dropped: 0,
      running: true,
      exit_code: null,
    };
    const out = same(entry, {
      output: Uint8Array.of(1, 2),
      dropped: 0,
      running: false,
      exit_code: 4,
    });
    expect(arr(out?.output ?? EMPTY_OUTPUT)).toEqual([1, 2]);
    expect(out).toMatchObject({ dropped: 0, running: false, exit_code: 4 });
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
      output: EMPTY_OUTPUT,
      dropped: 0,
      running: true,
      exit_code: null,
      has_output: false,
    };
    expect(same(entry, null)).toMatchObject({
      dropped: 0,
      running: false,
      exit_code: null,
      has_output: false,
    });
  });

  it("doesn't settle a running entry that already has bytes", () => {
    // A flushed-then-registered run can legitimately resolve `None` while
    // output is still streaming; that entry is mid-run, not gone.
    const entry = {
      output: Uint8Array.of(1),
      dropped: 0,
      running: true,
      exit_code: null,
    };
    expect(same(entry, null)).toBeUndefined();
  });

  it("doesn't settle a running entry whose snapshot had written nothing yet", () => {
    // The store knows a run is live (`has_output: true` — a chunk already
    // arrived), while a second snapshot being reconciled says the backend held
    // nothing: that is `pty_process::start`'s spawn-to-register window, not a
    // process that is gone, so `running` must stand.
    const entry = {
      output: EMPTY_OUTPUT,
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
          output: EMPTY_OUTPUT,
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
    const entry = {
      output: EMPTY_OUTPUT,
      dropped: 0,
      running: false,
      exit_code: 0,
    };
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
      output: Uint8Array.of(2, 3, 4),
      dropped: 2,
      running: true,
      exit_code: null,
    };
    expect(
      same(entry, {
        output: Uint8Array.of(1, 2),
        dropped: 0,
        running: true,
        exit_code: null,
      }),
    ).toBeUndefined();
  });

  it("installs a snapshot over no entry at all", () => {
    const fetched = {
      output: Uint8Array.of(9),
      dropped: 0,
      running: true,
      exit_code: null,
    };
    const out = reconcileReattach(undefined, undefined, fetched, CAP);
    // Installed as-is (same reference) when it fits under the cap.
    expect(out).toBe(fetched);
  });

  it("caps a first install over no entry at all", () => {
    // A silent run's first reconcile installs the whole backend buffer
    // unless it is capped like a merge is; appends never trim back under
    // `max` once it has been exceeded.
    const out = reconcileReattach(
      undefined,
      undefined,
      {
        output: Uint8Array.of(1, 2, 3, 4),
        dropped: 0,
        running: true,
        exit_code: null,
      },
      2,
    );
    expect(arr(out?.output ?? EMPTY_OUTPUT)).toEqual([3, 4]);
    expect(out).toMatchObject({ dropped: 2, running: true, exit_code: null });
  });

  it("does not alias the snapshot's buffer in a capped first install", () => {
    // A later append must not be able to disturb the installed window through
    // shared memory: the retained buffer has to be a copy, not a view into the
    // decoded snapshot.
    const snapshot = Uint8Array.of(1, 2, 3, 4);
    const out = reconcileReattach(
      undefined,
      undefined,
      { output: snapshot, dropped: 0, running: true, exit_code: null },
      2,
    );
    // Mutating the source stands in for anything that reuses the snapshot
    // buffer; the installed window must be unaffected.
    snapshot[2] = 99;
    snapshot[3] = 99;
    expect(arr(out?.output ?? EMPTY_OUTPUT)).toEqual([3, 4]);
  });

  it("replaces a stale entry with the snapshot when it was replaced mid-flight", () => {
    // Something other than `before` is in the store now (a run started from
    // another window), so the answer has nothing to say about it.
    const before: OutputEntry = {
      output: Uint8Array.of(1),
      dropped: 0,
      running: true,
      exit_code: null,
    };
    const current: OutputEntry = {
      output: Uint8Array.of(9),
      dropped: 0,
      running: true,
      exit_code: null,
    };
    expect(
      reconcileReattach(
        before,
        current,
        {
          output: Uint8Array.of(1, 2),
          dropped: 0,
          running: true,
          exit_code: null,
        },
        CAP,
      ),
    ).toBeUndefined();
  });
});

describe("decodeSnapshot", () => {
  it("turns the base64 output back into bytes with a zero dropped offset", () => {
    const out = decodeSnapshot({
      output: "aGk=",
      running: false,
      exit_code: 0,
      has_output: true,
    });
    expect(arr(out?.output ?? EMPTY_OUTPUT)).toEqual([104, 105]);
    expect(out).toMatchObject({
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

import { decodeBase64 } from "./base64";

/** Capped, append-only byte stream for a long-lived process whose output is
 * mirrored into the store (the Setup tab's provisioning command, the Run
 * tab's dev server).
 *
 * `output` is trimmed from the front once it grows past the cap, so it can't
 * grow unbounded for a chatty process. But a front-trimmed buffer alone leaves
 * a renderer unable to tell *which* bytes it has already written — once the
 * cap is hit the length stops changing, and a length-based cursor freezes the
 * terminal even though new output keeps arriving.
 *
 * `dropped` counts the bytes trimmed off the front so far, which makes
 * `dropped + output.length` a monotonically increasing absolute cursor. A
 * renderer keeps that cursor and asks `drainOutput` for everything after it.
 *
 * `output` is a `Uint8Array`, not a `number[]`: a chunk arrives as a
 * `Uint8Array` and the retained window can be a megabyte, so keeping it as
 * numbers paid a per-byte widening on every chunk plus a full `concat` copy of
 * the whole retained window (DEV-112). Appending now allocates one array of
 * `retained + chunk` and bulk-copies into it, which is O(chunk + one byte per
 * retained byte) in native memory instead of O(retained) boxed numbers. */
export interface BoundedOutput {
  output: Uint8Array;
  /** Bytes trimmed from the front of `output` so far. */
  dropped?: number;
}

/** Cap for the Setup tab's retained output. */
export const MAX_PROVISION_OUTPUT_BYTES = 256 * 1024;

/** What `get_run_output` / `get_provision_output` serialize: the backend's
 * `PtyProcessState`, whose output is base64 rather than a number array — the
 * buffer it copies is capped per consumer (`run.rs`/`provision.rs`) but still
 * large, and as JSON numbers would reach the webview several times its size on
 * every panel mount. Live `-output` events are base64 for the same reason;
 * pass both through `decodeSnapshot`/`decodeBase64`. */
export interface SnapshotWire {
  output: string;
  running: boolean;
  exit_code: number | null;
  /** Whether the process had written anything — see `has_output` on
   * `PtyProcessState`. */
  has_output: boolean;
}

/** The liveness half of a Run/Setup entry — what a reattach fetch must
 * reconcile with whatever the store holds by the time it resolves. */
export interface RunLiveness {
  running: boolean;
  exit_code: number | null;
  /** Whether the process has written anything when the snapshot was taken —
   * set by `decodeSnapshot`, which preserves it across reconciles. */
  has_output?: boolean;
}

/** A Run/Setup store entry: the byte stream plus its liveness. */
export type OutputEntry = BoundedOutput & RunLiveness;

/** `running: false` with no exit code is *not* a failure: it's an entry
 * `reconcileReattach` settled as "the backend has no run for this key", which
 * says nothing about whether that run failed or finished cleanly. Run and
 * Setup each word that themselves; this is the shared predicate so they can't
 * disagree with `reconcileReattach` about what the state means. */
export function outcomeUnknown(
  entry: { running: boolean; exit_code: number | null } | undefined,
): boolean {
  return !!entry && !entry.running && entry.exit_code === null;
}

/** Reconcile a backend reattach snapshot (`get_run_output` /
 * `get_provision_output`) with the store entry, returning the entry to
 * install, or `undefined` when the snapshot should be discarded.
 *
 * `before` is what the store held when the fetch was *issued* (the caller
 * captures it at effect time), not when it resolved. A run started while the
 * fetch was in flight replaces the entry wholesale, so a snapshot answering
 * for the older state must not be applied over it: without the baseline a
 * `None` snapshot resolving just after Start would settle the fresh run as
 * exited. So a store entry that differs from `before` — by identity, which
 * every writer in `run-events.ts` / `provisioning-events.ts` gives it — means
 * something newer already won, and the snapshot is dropped.
 *
 * With nothing newer having landed, four orderings matter:
 *
 * - A snapshot that says `running: false` carries the exit code whenever the
 *   backend could produce one, and it was read from the finished process — so
 *   its `exit_code` is the truth, and the store's `null` (an initial
 *   "not yet exited" value that no `-exit` event ever replaced) must not win.
 *   That's the missed-exit case this function exists for: without it the
 *   reattach fetch, whose whole purpose is recovering a lost `-exit` event,
 *   would discard the answer exactly when the entry already looks finished.
 *   Consumers render a missing exit code as "outcome unknown", never as a
 *   failure — see `outcomeUnknown`.
 * - A `running: true` snapshot with no bytes the store lacks says nothing
 *   new; the store's liveness already stands.
 * - A *brand-new* entry (no bytes retained, nothing dropped, no
 *   `has_output`) whose fetch resolves `null` has no backend run behind it:
 *   the entry was seeded optimistically by Start/Re-run, the backend never had
 *   it (app restart), or its process is gone. Left `running`, nothing would
 *   ever clear it — an empty-output command produces no event to do so, and
 *   the panel would sit on a Stop button for a process that doesn't exist. So
 *   that entry is settled as *unknown*: `running: false` with a `null` exit
 *   code, which every consumer must render as "outcome unknown", never as a
 *   failure. "Exited with code ?" is a claim this snapshot can't make — and on
 *   the Setup tab the entry that reaches here is a genuine failure case
 *   (`pty_process::start` replaces a run it couldn't spawn with a synthetic
 *   one, so a reload after its `-exit` lost the message and left only "?").
 *   `setupTitle` says so in words.
 *   An entry with bytes, or whose snapshot says the process had written
 *   anything, is *not* settled: it may be mid-stream, or inside
 *   `pty_process::start`'s window between spawning the PTY and registering it
 *   in the registry, where a snapshot legitimately resolves `None` and the
 *   run's first chunk is still on its way.
 * - Otherwise the snapshot is discarded: an entry the store already has is
 *   not re-seeded from the backend's buffer (see the branch itself for why
 *   merging the two was removed).
 *
 * `fetched` is `null` when the backend answered for the key but holds nothing
 * (a `Result<Option<_>>` command that resolved `None`). A `null` snapshot is
 * never something to install: it answers "there is no run", not "a run with
 * no output".
 *
 * `max` is the callers' `appendBoundedOutput` cap. The snapshot is the
 * backend's buffer while the store's is trimmed at `max`, so installing it
 * uncapped would hand `RunPanel` an entry bigger than any live event could
 * produce — appends trim against `max` and nothing ever gets back under it by
 * itself. A first install is therefore capped the same way an append would
 * be: a run that has been silent for a long time is exactly the case whose
 * fetch hands over the whole backend buffer. */
export function reconcileReattach(
  before: OutputEntry | undefined,
  current: OutputEntry | undefined,
  fetched: OutputEntry | null,
  max: number,
): OutputEntry | undefined {
  // A writer replaced the entry after the fetch was issued: that state is
  // newer than anything the snapshot can say.
  if (current !== before) return undefined;
  if (!before) {
    if (!fetched) return undefined;
    // Nothing to keep on a first install, and the snapshot is the backend's
    // whole buffer — trim it down to what an append would have kept, so a
    // silent run's first reconcile doesn't park the whole thing in the store.
    // `slice`, not `subarray`: the retained window is installed into the store
    // and outlives this call, so it must not remain a view into the decoded
    // snapshot's buffer. (Nothing in this module writes to a retained buffer in
    // place today, so `subarray` would work — but the copy is once per
    // reattach, and a view here makes the entry's memory lifetime depend on
    // the caller's buffer by a rule nobody would notice breaking.)
    const overflow = Math.max(0, fetched.output.length - max);
    return overflow > 0
      ? {
          ...fetched,
          output: fetched.output.slice(overflow),
          dropped: (fetched.dropped ?? 0) + overflow,
        }
      : fetched;
  }
  if (!fetched) {
    const untouched =
      (before.dropped ?? 0) === 0 &&
      before.output.length === 0 &&
      before.has_output !== true;
    return before.running && untouched
      ? { ...before, running: false, exit_code: null }
      : undefined;
  }
  if (!fetched.running) {
    // A finished snapshot only ever supplies the exit code — it never touches
    // `output`, so there is nothing here to mis-align. That's the missed-exit
    // case this function exists for: the `-exit` event was lost, and the
    // backend is the only thing that still knows how the run ended.
    //
    // The code is adopted even when the store already looks finished, because
    // the store's `null` means "no code yet", not "no code exists": it's what
    // an entry carries from the moment its run starts until an `-exit` lands.
    // A snapshot with `null` of its own (a killed process has no code to
    // report) adds nothing.
    if (fetched.exit_code === null) return undefined;
    return before.exit_code === null || before.running
      ? { ...before, running: false, exit_code: fetched.exit_code }
      : undefined;
  }
  // A running snapshot over an existing entry is discarded, never merged.
  //
  // Merging was tried and removed: the store's buffer is trimmed at `max`
  // while the backend's is trimmed at its own, much larger cap, and neither
  // records the absolute offset where its retained window starts. Once either
  // has trimmed, the two can only be compared by content, and no bookkeeping
  // the frontend can do locally (a `dropped` count, the size of the last live
  // chunk) recovers the alignment — every rule that fixed one interleaving
  // re-appended bytes under another, printing a stretch of the log twice.
  //
  // Dropping it costs only what the store already has or will get: the fetch
  // is issued for a worktree whose entry the panel did not create this
  // app-run (`before` is undefined, handled above) or whose entry is already
  // complete for that frame. Output that arrives while the fetch is in flight
  // still reaches the store through its own `-output` event.
  return undefined;
}

/** Turn a backend snapshot into a store entry. `null` stays `null`: the
 * command resolved `None`, i.e. the backend holds no run for this key. */
export function decodeSnapshot(wire: SnapshotWire | null | undefined) {
  if (!wire) return null;
  return {
    // `decodeBase64` already widens `atob`'s binary string into a
    // `Uint8Array`, so there is no per-byte `Array.from` here anymore.
    output: decodeBase64(wire.output),
    // Nothing was trimmed backend-side: its buffer is a plain prefix of the
    // stream, and no cursor for it has been tracked yet.
    dropped: 0,
    running: wire.running,
    exit_code: wire.exit_code,
    has_output: wire.has_output,
  } satisfies OutputEntry;
}

/** Cap for the Run tab's retained output. Larger than Setup's: a dev server's
 * log is the thing you scroll back through after an error, and the backend's
 * own PTY buffer is bigger — this only bounds the
 * replayed-on-reattach copy held in the store. */
export const MAX_RUN_OUTPUT_BYTES = 1024 * 1024;

/** No bytes retained yet — a shared zero-length view so the first append
 * doesn't allocate an empty array just to `set` nothing into the result, and
 * an exit handler can reset an entry's buffer without allocating one. This is
 * frozen-size and never written to, so sharing it is safe. */
export const EMPTY_OUTPUT = new Uint8Array(0);

/** Append a chunk, trimming the oldest bytes if the result would exceed
 * `max`. One new `Uint8Array` of the retained window plus the chunk, filled
 * with two bulk copies: a `number[]` version had to widen every incoming byte
 * and `concat` the whole retained window per chunk, which a chatty dev server
 * made continuous (DEV-112). The old bytes already in the window are still
 * copied once per append — that part is inherent to a front-trimmed ring
 * without a head cursor — but it is now a `set` into a typed array rather than
 * a boxed-number copy. */
export function appendBoundedOutput(
  prev: BoundedOutput | undefined,
  data: Uint8Array,
  max: number,
): BoundedOutput {
  const kept = prev?.output ?? EMPTY_OUTPUT;
  const dropped = prev?.dropped ?? 0;
  const combined = kept.length + data.length;
  if (combined <= max) {
    const output = new Uint8Array(combined);
    output.set(kept, 0);
    output.set(data, kept.length);
    return { output, dropped };
  }
  // Over the cap: keep the newest `max` bytes. When the chunk alone exceeds it
  // everything before its tail is already gone, so nothing retained survives.
  const keepData = Math.min(data.length, max);
  const keepKept = max - keepData;
  const output = new Uint8Array(keepData + keepKept);
  if (keepKept > 0) output.set(kept.subarray(kept.length - keepKept), 0);
  if (keepData > 0) output.set(data.subarray(data.length - keepData), keepKept);
  return { output, dropped: dropped + (combined - output.length) };
}

export interface OutputDelta {
  /** Bytes the renderer hasn't written yet. A view into the buffer for the
   * partial-drain case, so draining is O(1) in the retained window instead of
   * copying it (the caller widens to what `term.write` wants anyway). */
  data: Uint8Array;
  /** The cursor to store for the next call. */
  next: number;
  /** The stream rewound (a fresh run replaced the buffer), so the renderer
   * must clear its terminal before writing `data`. */
  reset: boolean;
}

/** Everything emitted after `cursor` (an absolute byte offset into the same
 * stream). Bytes trimmed before the cursor was caught up are skipped rather
 * than replayed out of order — losing the very oldest output of a run whose
 * buffer overflowed is preferable to corrupting the terminal's current lines. */
export function drainOutput(
  state: BoundedOutput | undefined,
  cursor: number,
): OutputDelta {
  const output = state?.output ?? EMPTY_OUTPUT;
  const dropped = state?.dropped ?? 0;
  const next = dropped + output.length;
  if (next < cursor) {
    // Everything the renderer had is gone — replay the new run's buffer from
    // the start of what's retained.
    return { data: output, next, reset: true };
  }
  if (next === cursor) return { data: EMPTY_OUTPUT, next, reset: false };
  return {
    data: output.subarray(Math.max(0, cursor - dropped)),
    next,
    reset: false,
  };
}

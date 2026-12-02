import { decodeBase64 } from "./base64";

/** Capped, append-only byte stream for a long-lived process whose output is
 * mirrored into the store (the Setup tab's provisioning command, the Run
 * tab's dev server).
 *
 * `output` is trimmed from the front once it grows past the cap, so it can't
 * grow unbounded for a chatty process. But a front-trimmed array alone leaves
 * a renderer unable to tell *which* bytes it has already written — once the
 * cap is hit the array length stops changing, and a length-based cursor
 * freezes the terminal even though new output keeps arriving.
 *
 * `dropped` counts the bytes trimmed off the front so far, which makes
 * `dropped + output.length` a monotonically increasing absolute cursor. A
 * renderer keeps that cursor and asks `drainOutput` for everything after it. */
export interface BoundedOutput {
  output: number[];
  /** Bytes trimmed from the front of `output` so far. */
  dropped?: number;
}

/** Cap for the Setup tab's retained output. */
export const MAX_PROVISION_OUTPUT_BYTES = 256 * 1024;

/** What `get_run_output` / `get_provision_output` serialize: the backend's
 * `PtyProcessState`, whose output is base64 rather than a number array — the
 * buffer it copies is capped at 32 MB, which as JSON numbers would reach the
 * webview as several hundred MB per panel mount. Live `-output` events are
 * base64 for the same reason; pass both through `decodeSnapshot`/
 * `decodeBase64`. */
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
  /** How many bytes of `output` came from the most recent live `-output`
   * event. Those were broadcast by the backend after its buffer was updated,
   * so a snapshot read at the same moment may or may not include them;
   * `reconcileReattach` subtracts them so the comparison starts from state
   * both sides agree on. Absent means "not from a live event". */
  unsynced?: number;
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
 * - Otherwise the snapshot's bytes are merged in (see below), or installed
 *   whole when the store had no entry for this key at all.
 *
 * `fetched` is `null` when the backend answered for the key but holds nothing
 * (a `Result<Option<_>>` command that resolved `None`). A `null` snapshot is
 * never something to install: it answers "there is no run", not "a run with
 * no output".
 *
 * `max` is the callers' `appendBoundedOutput` cap. The snapshot is the
 * backend's much larger buffer (32 MB) while the store's is trimmed at
 * `max`, so installing it uncapped would hand `RunPanel` an entry bigger than
 * any live event could produce — merging it into the baseline also *keeps*
 * those extra bytes, because appends trim against `max` and nothing ever gets
 * back under it by itself. Every snapshot installed or merged here is
 * therefore capped the same way an append would be, first install included:
 * a run that has been silent for a long time is exactly the case whose first
 * reconcile hands over the whole backend buffer. */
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
    // 32 MB buffer — trim it down to what an append would have kept, so a
    // silent run's first reconcile doesn't park the whole thing in the store.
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
  // Absolute offset where the store's stream ends. It shares a coordinate
  // system with the snapshot, whose stream starts at 0 (nothing is trimmed
  // backend-side). Subtracting what the last `-output` event added (see
  // `RunLiveness.unsynced`) leaves the store's state as of before that push,
  // which is the state the snapshot was taken in: the snapshot's bytes past
  // *that* are the ones the store hasn't applied yet. A comparable length
  // would have to assume `dropped === 0` and an empty `unsynced`.
  const dropped = before.dropped ?? 0;
  const end = dropped + before.output.length;
  const known = end - (before.unsynced ?? 0);
  if (!fetched.running) {
    // Finished snapshot: its exit code is the only thing the store might lack
    // (its bytes are a prefix of the store's, or exactly its).
    if (fetched.exit_code === null) return undefined;
    return before.exit_code === null || before.running
      ? { ...before, running: false, exit_code: fetched.exit_code }
      : undefined;
  }
  // Running snapshot. Only the suffix past the store's agreed prefix (see
  // `known`) is worth appending: bytes the store already trimmed away can
  // never be shown again, so they are skipped rather than replayed out of
  // order, same as `drainOutput`. A snapshot no longer than `known` adds
  // nothing — if the store was trimmed, everything past its start is already
  // present, and the last live chunk is present by definition (an entry with
  // no `unsynced` has nothing discounted).
  if (fetched.output.length <= known) return undefined;
  const added = fetched.output.slice(known);
  const merged = before.output.concat(added);
  // Same trim `appendBoundedOutput` applies, so the store never holds more
  // than a live append would keep (the snapshot is the backend's 32 MB
  // buffer, the store's cap is orders of magnitude smaller).
  const overflow = Math.max(0, merged.length - max);
  return {
    ...before,
    // This is the most recent live chunk, so it is still the only part of
    // `output` that a snapshot read now may or may not include — whatever
    // `before.unsynced` was, a *different* snapshot cannot have caught up to
    // a chunk it never saw. Clearing it here (the old behaviour) claimed every
    // merged byte was agreed on, so the next reconcile counted the last live
    // chunk again and re-`slice`d it in from whatever snapshot came along.
    unsynced: before.unsynced,
    running: true,
    output: overflow > 0 ? merged.slice(overflow) : merged,
    // Keep the store's absolute offset, never the snapshot's: `drainOutput`'s
    // cursor is `dropped + output.length`, and the terminal has already
    // written up to `before`'s. Adopting a shorter snapshot's `dropped` would
    // rewind that cursor and replay bytes already on screen. What the trim
    // above drops still advances that same absolute cursor.
    dropped: dropped + overflow,
  };
}

/** Turn a backend snapshot into a store entry. `null` stays `null`: the
 * command resolved `None`, i.e. the backend holds no run for this key. */
export function decodeSnapshot(wire: SnapshotWire | null | undefined) {
  if (!wire) return null;
  return {
    output: Array.from(decodeBase64(wire.output)),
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
 * own PTY buffer is far bigger (32 MB) — this only bounds the
 * replayed-on-reattach copy held in the store. */
export const MAX_RUN_OUTPUT_BYTES = 1024 * 1024;

/** Append a chunk, trimming the oldest bytes if the result would exceed
 * `max`. `concat` rather than spread: the retained array can be hundreds of
 * kilobytes, and spreading it element-by-element per chunk is measurably
 * slower than a single bulk copy. */
export function appendBoundedOutput(
  prev: BoundedOutput | undefined,
  data: number[],
  max: number,
): BoundedOutput & { unsynced: number } {
  const output = (prev?.output ?? []).concat(data);
  const dropped = prev?.dropped ?? 0;
  const overflow = output.length - max;
  return {
    output: overflow > 0 ? output.slice(overflow) : output,
    dropped: overflow > 0 ? dropped + overflow : dropped,
    // Spread into the caller's entry rather than returned alone — see
    // `RunLiveness.unsynced`. This chunk is the newest part of the stream, so
    // all of it counts even when trimming ate into it: an older snapshot is
    // still missing those bytes.
    unsynced: data.length,
  };
}

export interface OutputDelta {
  /** Bytes the renderer hasn't written yet. */
  data: number[];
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
  const output = state?.output ?? [];
  const dropped = state?.dropped ?? 0;
  const next = dropped + output.length;
  if (next < cursor) {
    // Everything the renderer had is gone — replay the new run's buffer from
    // the start of what's retained.
    return { data: output, next, reset: true };
  }
  if (next === cursor) return { data: [], next, reset: false };
  return {
    data: output.slice(Math.max(0, cursor - dropped)),
    next,
    reset: false,
  };
}

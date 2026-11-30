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

/** The liveness half of a Run/Setup entry — what a reattach fetch must
 * reconcile with whatever the store holds by the time it resolves. */
export interface RunLiveness {
  running: boolean;
  exit_code: number | null;
}

/** Reconcile a backend reattach snapshot (`get_run_output` /
 * `get_provision_output`) with the entry live events may have written while
 * the fetch was in flight, returning the entry to install, or `undefined`
 * when the snapshot should be discarded.
 *
 * Three orderings matter:
 *
 * - An entry that finished while the fetch was in flight is *newer* than a
 *   snapshot that still says `running: true` (it was serialized earlier), so
 *   installing it would resurrect the old state. Discard that snapshot.
 * - A snapshot that says `running: false` carries the exit code whenever the
 *   backend could produce one, and it was read from the finished process — so
 *   its `exit_code` is the truth, and the store's `null` (an initial
 *   "not yet exited" value that no `-exit` event ever replaced) must not win.
 *   That's the missed-exit case this function exists for: without it the
 *   reattach fetch, whose whole purpose is recovering a lost `-exit` event,
 *   would discard the answer exactly when the entry already looks finished.
 *   `RunPanel` treats a missing exit code as "exited", and `setupTitle`
 *   renders it as "Setup went down (exit ?)", i.e. a failure that never
 *   happened.
 * - Otherwise the store's liveness wins (see the merge below).
 *
 * Output is merged rather than replaced, for the same reason the callers
 * originally refused to install a snapshot over an existing entry: chunks
 * streamed after the snapshot was taken aren't in it. */
export function reconcileReattach<T extends BoundedOutput & RunLiveness>(
  current: T | undefined,
  fetched: T,
): T | undefined {
  if (!current) return fetched;
  if (!current.running) {
    // Finished already: only a finished snapshot has anything to add (the
    // exit code a missed `-exit` event never delivered). A `running: true`
    // snapshot is older than this entry's own exit.
    if (fetched.running) return undefined;
    return current.exit_code === null && fetched.exit_code !== null
      ? { ...current, exit_code: fetched.exit_code }
      : undefined;
  }
  // Events append to `current`; the snapshot's bytes are a prefix of that
  // same stream, so the suffix past the store's length is what's new.
  const known = current.output.length;
  // The snapshot may also lag `current` (it was serialized earlier), so only
  // append the part of it the store hasn't seen.
  const added = fetched.output.slice(known);
  return {
    ...fetched,
    output: added.length > 0 ? current.output.concat(added) : current.output,
    // Keep the store's absolute offset, never the snapshot's: `drainOutput`'s
    // cursor is `dropped + output.length`, and the terminal has already
    // written up to `current`'s. Adopting a shorter snapshot's `dropped` would
    // rewind that cursor and replay bytes already on screen.
    dropped: current.dropped ?? 0,
  };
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
): BoundedOutput {
  const output = (prev?.output ?? []).concat(data);
  const dropped = prev?.dropped ?? 0;
  const overflow = output.length - max;
  return overflow > 0
    ? { output: output.slice(overflow), dropped: dropped + overflow }
    : { output, dropped };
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

import {
  type Toast,
  type ToastAction,
  type ToastKind,
  useStore,
} from "../store";

/** How long each kind stays, in ms. Errors stay until dismissed: they say
 * something failed, and the user may be reading or acting on them. */
export const TOAST_MS: Record<ToastKind, number | null> = {
  error: null,
  warning: 8000,
  info: 6000,
  success: 4000,
};

export interface ToastInput {
  /** What happened, in a few words: "Couldn't push main to origin". */
  title: string;
  /** One line on what it means or what to do: "Origin has commits that
   * main doesn't." */
  detail?: string;
  /** Worktree id the toast is about. Shown above the title whenever it isn't
   * the selected worktree, which is most of the time for background work. */
  subject?: string;
  /** The raw error or tool output, kept out of the sentence and shown on
   * request. Takes whatever a `catch` got. */
  output?: unknown;
  /** The obvious next step, if there is one. */
  action?: ToastAction;
}

/** Text for a caught error: an `Error`'s message, otherwise the value as is
 * (Tauri commands reject with plain strings). */
export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

let nextId = 0;

interface Timer {
  handle: number | null;
  /** ms left; `started` is when the current run of it began. */
  remaining: number;
  started: number;
}

const timers = new Map<string, Timer>();
let paused = false;

function startTimer(id: string, ms: number): void {
  clearTimer(id);
  const t: Timer = { handle: null, remaining: ms, started: Date.now() };
  timers.set(id, t);
  if (!paused) t.handle = window.setTimeout(() => dismissToast(id), ms);
}

function clearTimer(id: string): void {
  const t = timers.get(id);
  if (t?.handle != null) window.clearTimeout(t.handle);
  timers.delete(id);
}

/** Hold every toast's timer, so nothing leaves while the pointer is over the
 * stack (the user is reading it). */
export function pauseToasts(): void {
  if (paused) return;
  paused = true;
  const now = Date.now();
  for (const t of timers.values()) {
    if (t.handle == null) continue;
    window.clearTimeout(t.handle);
    t.handle = null;
    t.remaining = Math.max(0, t.remaining - (now - t.started));
  }
}

export function resumeToasts(): void {
  if (!paused) return;
  paused = false;
  const now = Date.now();
  for (const [id, t] of timers) {
    t.started = now;
    t.handle = window.setTimeout(() => dismissToast(id), t.remaining);
  }
}

function sameToast(t: Toast, kind: ToastKind, input: ToastInput): boolean {
  return (
    t.kind === kind &&
    t.title === input.title &&
    t.detail === input.detail &&
    t.subject === input.subject
  );
}

function push(kind: ToastKind, input: ToastInput | string): void {
  const i = typeof input === "string" ? { title: input } : input;
  const output = i.output === undefined ? undefined : errorText(i.output);
  const existing = useStore
    .getState()
    .toasts.find((t) => sameToast(t, kind, i));
  const ms = TOAST_MS[kind];
  if (existing) {
    // The same thing again (a poll failing each round, a double click):
    // count it and restart its clock rather than stacking a copy. It moves
    // to the newest place, since it is news again. Output and action are the
    // latest call's, so a repeat never offers a step from an earlier one.
    const bumped: Toast = { ...existing, count: existing.count + 1 };
    delete bumped.output;
    delete bumped.action;
    if (output) bumped.output = output;
    if (i.action) bumped.action = i.action;
    useStore.setState((s) => ({
      toasts: [...s.toasts.filter((t) => t.id !== existing.id), bumped],
    }));
    if (ms != null) startTimer(existing.id, ms);
    return;
  }
  const id = `${Date.now()}-${nextId++}`;
  const toast: Toast = { id, kind, title: i.title, count: 1 };
  if (i.detail) toast.detail = i.detail;
  if (i.subject) toast.subject = i.subject;
  if (output) toast.output = output;
  if (i.action) toast.action = i.action;
  useStore.setState((s) => ({ toasts: [...s.toasts, toast] }));
  if (ms != null) startTimer(id, ms);
}

/** Something we tried failed. The single place any failed command, event
 * listener or background task reports a failure the user needs to know
 * about. Stays until dismissed. */
export function showError(input: ToastInput | string): void {
  push("error", input);
}

/** It worked, with a catch worth knowing. */
export function showWarning(input: ToastInput | string): void {
  push("warning", input);
}

/** Nothing failed; something needs doing first ("Start the agent first"). */
export function showInfo(input: ToastInput | string): void {
  push("info", input);
}

/** Confirms work that finished out of sight. Skip it when the screen
 * already shows the result. */
export function showSuccess(input: ToastInput | string): void {
  push("success", input);
}

export function dismissToast(id: string): void {
  clearTimer(id);
  useStore.setState((s) => ({
    toasts: s.toasts.filter((t) => t.id !== id),
  }));
}

export function clearToasts(): void {
  for (const id of [...timers.keys()]) clearTimer(id);
  useStore.setState({ toasts: [] });
}

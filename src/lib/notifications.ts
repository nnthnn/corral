import {
  isPermissionGranted,
  requestPermission,
} from "@tauri-apps/plugin-notification";
import { type AppState, useStore } from "../store";
import type { SoundChoice } from "../types";
import { worktreeTitle } from "../utils";
import { invoke } from "./tauri";

export async function initNotifications(): Promise<void> {
  // Best-effort: trigger the permission prompt on platforms that have one.
  // We don't gate sends on the result — Linux desktop reports "not granted"
  // even though the DBus notification works.
  try {
    if (!(await isPermissionGranted())) await requestPermission();
  } catch {
    /* ignore */
  }
  try {
    const icon = (await invoke("notify_icon")) ?? undefined;
    useStore.setState({ notifyIcon: icon });
  } catch {
    /* icon optional */
  }
  watchFocus();
}

/** Whether the app icon is showing a dot.
 *
 * A boolean, not a counter or a worktree id: the badge means "a notification
 * went out while you were away", one dot exists to make you look, and the
 * notification itself says which agent. Nothing reads which worktree it was
 * about — the dot is resolved by *returning to the app*, not by which row is
 * selected. */
let badged = false;

/** Push `label` to the app icon (macOS: the Dock tile's red badge). */
function setBadge(label: string | null): void {
  try {
    const sent = invoke("set_dock_badge", { label });
    void sent.then(undefined, () => {
      /* the next notification (or focus) will try again */
    });
  } catch {
    /* backend unavailable (dev tooling, tests) */
  }
}

/**
 * Badge the app icon because a notification went out.
 *
 * **A badge tracks notifications, not session state.** Whatever caused the
 * ping, if one went out the badge says so; nothing recomputes it from
 * `sessions` or `worktrees`, so no visibility rule (selected worktree,
 * acknowledgement cue, attention filter) can suppress it.
 *
 * If the app is focused right now, nothing is badged: you're already looking,
 * so the dot would be lit and extinguished in the same instant (a needless
 * flicker, and on a slow IPC two calls). Clearing here rather than skipping is
 * what keeps an *earlier* notification from leaving the icon lit after this
 * one — the dot only ever reflects "you haven't come back since".
 */
function markNotified(): void {
  if (!useStore.getState().settings.dock_badge_enabled) {
    // Turning the setting off is itself a request for no dot — and the clear
    // is only otherwise driven by a focus event, which may never come for a
    // dot lit while the app was in the foreground. Idempotent, so this can't
    // undo anything that isn't showing.
    clearNotificationBadge();
    return;
  }
  if (document.hasFocus()) {
    clearNotificationBadge();
    return;
  }
  badged = true;
  setBadge("1");
}

/** Clear the badge because you are back in the app — any return resolves it,
 * whichever worktree is selected. A dot means "something happened while you
 * were elsewhere", and coming back is answering it. Idempotent. */
export function clearNotificationBadge(): void {
  if (!badged) return;
  badged = false;
  setBadge(null);
}

/** Test-only: forget the badged notification. */
export function resetDockBadgeForTests(): void {
  badged = false;
}

/** Send an OS notification about an agent and badge the app icon for it, so
 * the badge is exactly "a notification went out and you haven't been back to
 * the app since". The popup can be switched off (`notifications_enabled`)
 * while the badge stays on (its own `dock_badge_enabled`), which is why the
 * badge is recorded even when the popup isn't sent.
 *
 * This is the raw single-post path — **everything about an agent goes through
 * `alertWorktree` instead**, which collapses a burst onto one banner. Calling
 * this directly for an agent would stack a second banner beside the one the
 * latch is managing, so it stays exported only for one-off callers and tests. */
export function notify(title: string, body: string): void {
  markNotified();
  if (!useStore.getState().settings.notifications_enabled) return;
  try {
    void invoke("send_notification", {
      title,
      body,
      icon: useStore.getState().notifyIcon ?? null,
      // A one-off alert is never part of a worktree's collapsed banner, so it
      // neither replaces one nor offers itself to be replaced.
      replaceKey: null,
    });
  } catch {
    /* notifications unavailable */
  }
}

/**
 * "You looked at the app, then looked away" is the signal that you're ready
 * to hear about the same worktree again (`alertWorktree`'s latch). Only a
 * real look counts: the window coming back into focus after a blur. An
 * in-app dialog (the ones `useDialogRef` drives, or a `confirm()` the webview
 * handles itself) doesn't blur the window, so it can't quietly re-arm every
 * latch just by being dismissed.
 *
 * Hooked here rather than from a React effect so it can't be installed twice
 * (StrictMode's double-mount) or torn down by a re-render.
 */
function watchFocus(): void {
  window.removeEventListener("focus", onWindowFocus);
  window.addEventListener("focus", onWindowFocus);
}

function onWindowFocus(): void {
  resetAllAlertLatches();
}

/**
 * Post an alert. Resolves to the banner's id on platforms where that id can
 * replace it later (`send_notification`'s `replace_key`), or to `null` where
 * it can't (macOS), where nothing has been posted yet (no icon fetched, app
 * just started), or when notifications are off or unavailable. Callers never
 * need to wait on it to keep their own state moving.
 */
function postNotification(
  title: string,
  body: string,
  replaceKey: string | null,
): Promise<string | null> {
  if (!useStore.getState().settings.notifications_enabled) {
    return Promise.resolve(null);
  }
  return Promise.resolve(
    invoke("send_notification", {
      title,
      body,
      icon: useStore.getState().notifyIcon ?? null,
      replaceKey,
    }),
  )
    .then((key) => (typeof key === "string" ? key : null))
    .catch(() => null);
}

// Lazily-created and reused across calls: browsers cap the number of live
// AudioContext instances per page (Chromium: ~6), so a long-running session
// with many "agent is waiting" notifications must not create a new one
// every time.
let audioContext: AudioContext | null = null;

/** Test-only: clears the cached AudioContext so tests can stub a fresh one. */
export function resetAudioContextForTests(): void {
  audioContext = null;
}

function playChime(ctx: AudioContext): void {
  const now = ctx.currentTime;
  for (const [freq, start] of [
    [880, 0],
    [1320, 0.09],
  ] as const) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq;
    osc.connect(gain);
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.0001, now + start);
    gain.gain.exponentialRampToValueAtTime(0.2, now + start + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + start + 0.15);
    osc.start(now + start);
    osc.stop(now + start + 0.16);
  }
}

function playWhistle(ctx: AudioContext): void {
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.setValueAtTime(600, now);
  osc.frequency.linearRampToValueAtTime(950, now + 0.12);
  osc.frequency.linearRampToValueAtTime(700, now + 0.3);
  osc.connect(gain);
  gain.connect(ctx.destination);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.18, now + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
  osc.start(now);
  osc.stop(now + 0.36);
}

function playHoller(ctx: AudioContext): void {
  const now = ctx.currentTime;
  // Two quick rising "yip"s — a triangle wave carries more harmonic
  // content than the sine used by chime/whistle, so it stays audible on
  // small/tinny laptop speakers despite the low base frequency (a plain
  // sine down at 220-440Hz was previously landing below what most laptop
  // speakers reproduce at a perceptible volume).
  for (const [start, from, to] of [
    [0, 330, 660],
    [0.16, 260, 520],
  ] as const) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(from, now + start);
    osc.frequency.exponentialRampToValueAtTime(to, now + start + 0.1);
    osc.connect(gain);
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.0001, now + start);
    gain.gain.exponentialRampToValueAtTime(0.28, now + start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + start + 0.16);
    osc.start(now + start);
    osc.stop(now + start + 0.18);
  }
}

function playMoo(ctx: AudioContext): void {
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  osc.type = "sawtooth";
  osc.frequency.setValueAtTime(110, now);
  osc.frequency.linearRampToValueAtTime(135, now + 0.15);
  osc.frequency.linearRampToValueAtTime(90, now + 0.75);

  // Slow pitch wobble — a beeline sine, not a synthesized moo, without it.
  const lfo = ctx.createOscillator();
  lfo.frequency.value = 6;
  const lfoGain = ctx.createGain();
  lfoGain.gain.value = 6;
  lfo.connect(lfoGain);
  lfoGain.connect(osc.frequency);

  // Bandpass formant gives the raw sawtooth its nasal "moo" timbre instead
  // of a flat buzz.
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = 600;
  filter.Q.value = 4;

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.3, now + 0.08);
  gain.gain.setValueAtTime(0.3, now + 0.4);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.8);

  osc.connect(filter);
  filter.connect(gain);
  gain.connect(ctx.destination);

  osc.start(now);
  lfo.start(now);
  osc.stop(now + 0.85);
  lfo.stop(now + 0.85);
}

const SOUND_PLAYERS: Record<SoundChoice, (ctx: AudioContext) => void> = {
  chime: playChime,
  whistle: playWhistle,
  holler: playHoller,
  moo: playMoo,
};

/** Options for the sound-choice dropdown in Settings, in display order. */
export const SOUND_OPTIONS: { id: SoundChoice; label: string }[] = [
  { id: "chime", label: "Chime" },
  { id: "whistle", label: "Whistle" },
  { id: "holler", label: "Holler" },
  { id: "moo", label: "Moo" },
];

/**
 * Play one of `SOUND_PLAYERS` via the Web Audio API — no bundled audio
 * asset needed. Bypasses the `sound_enabled` setting, so it also serves as
 * the Settings "Test" button's preview.
 */
export function playSoundChoice(choice: SoundChoice): void {
  try {
    audioContext ??= new AudioContext();
    (SOUND_PLAYERS[choice] ?? playChime)(audioContext);
  } catch {
    /* Web Audio unavailable (e.g. headless test env) */
  }
}

/** Independent of `notifications_enabled`: can be on with or without the OS
 * popup. Gated on `sound_enabled` — use `playSoundChoice` directly to
 * preview a sound regardless of that setting. */
export function playSound(): void {
  const settings = useStore.getState().settings;
  if (!settings.sound_enabled) return;
  playSoundChoice(settings.sound_choice);
}

const WAITING_HOLLERS = [
  "This one needs you. Don't leave it standing there.",
  "Needs you. Waiting at the gate.",
  "One's waiting on you. Don't let it drift.",
  "Standing at the prompt. Go see to it.",
  "It's waiting. Get over there.",
  "Needs your hand. Won't move without it.",
  "One's idle, waiting on you.",
];

function holler(): string {
  return WAITING_HOLLERS[Math.floor(Math.random() * WAITING_HOLLERS.length)];
}

/** The worktree's display name — its renamed title when one is known (that's
 * what the sidebar shows), falling back to the feature slug for a worktree
 * that hasn't been renamed or has already left the store by the time the
 * notification fires. The project is used only to find the worktree; it isn't
 * shown, since the app icon already identifies Corral. */
function notificationSubject(project: string, feature: string): string {
  const wt = useStore
    .getState()
    .worktrees.find((w) => w.project === project && w.feature === feature);
  return wt ? worktreeTitle(wt) : feature;
}

/** Whether an alert for `id` would only interrupt what you're already doing:
 * the window has focus *and* that worktree is the one selected. Both halves
 * matter — focusing the app while looking at some other worktree still
 * warrants the nudge, and selecting it while the window is elsewhere does
 * too. */
export function isWatching(s: AppState, id: string): boolean {
  return document.hasFocus() && id === s.selectedId;
}

/** How long a `working` period must last before it counts as a new turn. */
export const ALERT_REARM_DELAY_MS = 5000;

/** Pending `armAlertRearm` timers, per worktree. */
const rearmTimers = new Map<string, number>();

/** The banner posted for each worktree since it was last reset, and the
 * headline it leads with, so a later alert can rewrite it in place instead of
 * stacking a second one (`postNotification`'s `replace_key`). Not store state:
 * it's an implementation detail of how one burst is collapsed. */
const alertBanners = new Map<
  string,
  { id: string | null; headline: string; about: string }
>();

/** Forget the banner and any pending re-arm timer for a single worktree —
 * its next alert starts fresh, with its own sound and its own banner. */
function forgetAlert(id: string): void {
  const timer = rearmTimers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    rearmTimers.delete(id);
  }
  alertBanners.delete(id);
}

/** Drop this worktree's latch and banner, so the next alert is a fresh one.
 * Called when its session starts a new turn, when a fresh session starts, and
 * (via `actions.ts::finishRowExit`) when the worktree goes away. */
export function resetAlertLatch(ids: Iterable<string>): void {
  const s = useStore.getState();
  const drop = new Set(ids);
  const kept = [...s.alertedWorktrees].filter((id) => !drop.has(id));
  if (kept.length !== s.alertedWorktrees.size) {
    useStore.setState({ alertedWorktrees: new Set(kept) });
  }
  for (const id of drop) forgetAlert(id);
}

/** Reset every worktree's latch — "you looked at the app, now you've looked
 * away again." */
export function resetAllAlertLatches(): void {
  if (useStore.getState().alertedWorktrees.size > 0) {
    useStore.setState({ alertedWorktrees: new Set() });
  }
  const ids = [...alertBanners.keys(), ...rearmTimers.keys()];
  for (const id of ids) forgetAlert(id);
}

/**
 * Re-arm a worktree's alert **once**, `delayMs` after its status changes —
 * unless it settles back to waiting in the meantime, or is re-armed again
 * before then. Called on any working→ status change.
 *
 * Why a timer and not the edge itself: Claude Code's `Stop` hook alone reports
 * working when the turn paused with a background shell/subagent still running
 * (`background_tasks`), and an `idle_prompt` / `agent_needs_input`
 * notification can arrive moments later for the *same* pause. Re-arming
 * immediately on that `working` would let the idle hook post a whole second
 * banner and chime — the noise this all exists to remove. Clearing the timer
 * on the next `waiting` keeps a same-burst pair folded; a real new turn keeps
 * working for longer than the delay, so it still gets its own alert.
 */
export function armAlertRearm(id: string, delayMs: number): void {
  const existing = rearmTimers.get(id);
  if (existing !== undefined) window.clearTimeout(existing);
  rearmTimers.set(
    id,
    window.setTimeout(() => {
      rearmTimers.delete(id);
      if (useStore.getState().sessions.get(id)?.waiting) return;
      resetAlertLatch([id]);
    }, delayMs),
  );
}

/**
 * Alert for a worktree, at most once per focus period.
 *
 * One worktree can produce several alerts in a row — most often the
 * `Stop`-then-idle pair, sometimes an exit arriving right after a waiting
 * transition. Each is a separate, legitimate event, but hearing about all of
 * them is noise. So the first one for a worktree you aren't looking at sounds
 * and posts; every further one rewrites the same banner in place, silently,
 * keeping both the original headline and the worktree name so it still says
 * what it's about. (A worktree you *are* watching — focused, and the one
 * selected — gets neither, since its sidebar row is already the alert.)
 * Everything opens up again once you've focused the app and then looked away
 * (`resetAllAlertLatches`), once a new turn has started
 * (`armAlertRearm`), or for a different worktree.
 *
 * Keyed on the worktree id, not the session: the exiting session is often
 * replaced by a `--resume` a moment later, and that isn't a new thing to
 * report.
 *
 * - `title`: the alert itself — the leading line of the banner.
 * - `about`: what it's about (the worktree name) — always shown.
 * - `status`: the current state, shown under the worktree name when this
 *   alert replaces an earlier one.
 */
export function alertWorktree(
  id: string,
  title: string,
  about: string,
  status: string,
): void {
  const s = useStore.getState();
  if (isWatching(s, id)) return;

  const existing = alertBanners.get(id);
  if (existing) {
    // You already heard about this one. Update the banner it left behind
    // where the platform allows it; where it doesn't (`id: null` — macOS'
    // notification API has no replace), stay silent rather than stack a
    // second banner on top of the first.
    //
    // Either way the app icon still gets its dot: `markNotified` is what
    // records "something happened while you were away", and a collapsed alert
    // is still one.
    markNotified();
    if (existing.id) {
      void postNotification(
        existing.headline,
        `${about}. ${status}`,
        existing.id,
      );
    }
    return;
  }

  const alertedWorktrees = new Set(s.alertedWorktrees);
  alertedWorktrees.add(id);
  useStore.setState({ alertedWorktrees });
  const banner = { id: null as string | null, headline: title, about };
  alertBanners.set(id, banner);
  markNotified();
  void postNotification(title, about, null).then((key) => {
    // Only keep the id if this is still the same banner — a reset in between
    // means the one on screen no longer belongs to this worktree.
    if (key && alertBanners.get(id) === banner) banner.id = key;
  });
  playSound();
}

/** Alert that a backgrounded agent went quiet at its prompt. */
export function maybeNotifyWaiting(id: string): void {
  const s = useStore.getState();
  const sess = s.sessions.get(id);
  if (!sess?.running) return;
  // The collapse (and the "not already looking at it" rule) is `alertWorktree`'s
  // now. Its latch is what stops the trailing-render burst from pinging twice,
  // which is what `notifiedWaiting` used to do — so the badge is set at most
  // once per waiting period instead of re-lighting on every render.
  alertWorktree(
    id,
    holler(),
    notificationSubject(sess.project, sess.feature),
    "Waiting on you.",
  );
}

/** Alert that a backgrounded agent's process exited — cleanly, by crash, or
 * by a deliberate stop. */
export function notifyExit(
  id: string,
  project: string,
  feature: string,
  code: number | null,
  killed: boolean,
): void {
  const title = killed
    ? "Reined in."
    : code === 0
      ? "Done. Moving on."
      : "Went down hard. Check the logs.";
  alertWorktree(
    id,
    title,
    notificationSubject(project, feature),
    killed ? "Stopped." : code === 0 ? "Finished." : "Exited with an error.",
  );
  // The session is gone, so there is no "next turn" to wait for: a later
  // alert for this worktree (a resumed agent crashing, say) is a new thing to
  // say, not an update to the one just posted. Deliberately not part of
  // `forgetAlert`, which must leave the banner this call just posted in place.
  const timer = rearmTimers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    rearmTimers.delete(id);
  }
}

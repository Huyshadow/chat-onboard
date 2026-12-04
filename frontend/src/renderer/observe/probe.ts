// A tiny seam between the Page's observer (built in the chat-access factories) and presentation hooks that have no access object to
// carry it: `useOpenConvObserve` asks it to time a conversation switch. Set only when observing is on; unset, every call is a no-op.
import type { ReactObserver } from '@shared/observe/event';

let observer: ReactObserver | undefined;
// performance.now() of the last click the sampler saw (capture phase, before the page's own handlers ran).
let lastClickAt: number | undefined;

export function notePageClick(at: number): void {
  lastClickAt = at;
}

/** The page's observer, or undefined while observing is off. Called by the factory that builds it. */
export function setPageProbe(next: ReactObserver | undefined): void {
  observer = next;
  if (!next) {
    effectSignals.clear();
    convSignals.clear();
  }
}

/** The page's observer for the pieces that are built lazily and have no access object (the reaction renderer); undefined while observing is off. */
export function pageProbe(): ReactObserver | undefined {
  return observer;
}

// When a SIGNAL reached the chat process (wall clock, the same device as this page), kept until the play or the list row it caused is
// reported, so those events can say `ms_since_signal`. Only filled while observing. A play can wait for its pill to be seen, so the by-message
// map keeps its time (capped in size); the by-chat one is dropped after SIGNAL_KEEP_MS, so a SIGNAL that changed nothing on the list never
// leaves a stale time behind for a later, unrelated list update.
const SIGNAL_KEEP_MS = 30_000;
const SIGNAL_MSGS_MAX = 200;
const effectSignals = new Map<string, number>();
const convSignals = new Map<number, number>();

/** A pull applied a change that a SIGNAL (received at `at`) announced; `effect` says its big effect rides along. Observing off: nothing is kept. */
export function noteSignalAt(conv: number, msg: number, at: number, effect: boolean): void {
  if (!observer) return;
  // The oldest SIGNAL not reported yet is the one timed, unless it is stale (a SIGNAL that changed nothing visible): then this one replaces it.
  const held = convSignals.get(conv);
  convSignals.set(conv, held !== undefined && at - held <= SIGNAL_KEEP_MS ? Math.min(at, held) : at);
  if (!effect) return;
  effectSignals.set(`${conv}:${msg}`, at);
  if (effectSignals.size > SIGNAL_MSGS_MAX) effectSignals.delete(effectSignals.keys().next().value!);
}

/** The recv time noted for a chat (the oldest SIGNAL not reported yet), or undefined when none or too old; asking removes it. */
export function takeConvSignalAt(conv: number, now = Date.now()): number | undefined {
  const at = convSignals.get(conv);
  convSignals.delete(conv);
  return at !== undefined && now - at <= SIGNAL_KEEP_MS ? at : undefined;
}

/**
 * A reaction's BIG effect (the long press's effect.json layer) started on a surface: `react.effect_play {conv_id, msg_id, react_key,
 * source, ms_since_signal?}`. `source` is `local` for my own long press and `signal` for another member's, pulled; `ms_since_signal` is the
 * time from that SIGNAL reaching this device, left out when it is not known. Distinct from `anim.start`, which every animation emits.
 */
export function pageEffectPlay(f: { convId: number; msgId: number | null; reactKey: string; source: 'local' | 'signal' }): void {
  const obs = observer;
  if (!obs) return;
  const key = `${f.convId}:${f.msgId}`;
  const at = f.source === 'signal' && f.msgId !== null ? effectSignals.get(key) : undefined;
  effectSignals.delete(key);
  const since = at !== undefined ? Date.now() - at : undefined;
  obs.emit('react.effect_play', {
    conv_id: f.convId, msg_id: f.msgId, react_key: f.reactKey, source: f.source,
    ...(since !== undefined && since >= 0 && { ms_since_signal: since }),
  });
}

/**
 * A conversation was opened: `ui.open_conv {conv_id, switch_ms}`, where switch_ms runs from the click that chose it (when it was
 * within the last 2 s; else from now) to the next paint of the switched view. The messages load after it; this is the switch.
 * Returns a canceller for the effect's cleanup.
 */
export function pageConvOpened(convId: number): () => void {
  const obs = observer;
  if (!obs) return () => undefined;
  const perf = globalThis.performance;
  const now = perf.now();
  const from = lastClickAt !== undefined && now - lastClickAt < 2000 ? lastClickAt : now;
  let cancelled = false;
  const done = () => { if (!cancelled) obs.emit('ui.open_conv', { conv_id: convId, switch_ms: Math.round((perf.now() - from) * 10) / 10 }); };
  const raf = (globalThis as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame;
  if (raf) raf(() => { setTimeout(done, 0); });
  else setTimeout(done, 0);
  return () => { cancelled = true; };
}

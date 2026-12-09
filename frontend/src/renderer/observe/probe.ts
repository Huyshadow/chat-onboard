// The page's observation probe: a seam between the Page's observer (built in the chat-access factories) and the presentation hooks and
// reaction renderer that have no access object to carry it. The page entry makes one probe and hands it down (adapters, UI context);
// there is no module-level state here. Set only when observing is on; unset, every call is a no-op.
import type { ReactObserver } from '@shared/observe/event';
import type { PageProbe } from '@renderer/features/chat/ports/page-probe';

// When a SIGNAL reached the chat process (wall clock, the same device as this page), kept until the play or the list row it caused is
// reported, so those events can say `ms_since_signal`. Only filled while observing. A play can wait for its pill to be seen, so the by-message
// map keeps its time (capped in size); the by-chat one is dropped after SIGNAL_KEEP_MS, so a SIGNAL that changed nothing on the list never
// leaves a stale time behind for a later, unrelated list update.
const SIGNAL_KEEP_MS = 30_000;
const SIGNAL_MSGS_MAX = 200;

export function createPageProbe(): PageProbe {
  let observer: ReactObserver | undefined;
  // performance.now() of the last click the sampler saw (capture phase, before the page's own handlers ran).
  let lastClickAt: number | undefined;
  const effectSignals = new Map<string, number>();
  const convSignals = new Map<number, number>();

  return {
    observer: () => observer,

    setObserver(next) {
      observer = next;
      if (!next) {
        effectSignals.clear();
        convSignals.clear();
      }
    },

    notePageClick(at) {
      lastClickAt = at;
    },

    noteSignalAt(conv, msg, at, effect) {
      if (!observer) return;
      // The oldest SIGNAL not reported yet is the one timed, unless it is stale (a SIGNAL that changed nothing visible): then this one replaces it.
      const held = convSignals.get(conv);
      convSignals.set(conv, held !== undefined && at - held <= SIGNAL_KEEP_MS ? Math.min(at, held) : at);
      if (!effect) return;
      effectSignals.set(`${conv}:${msg}`, at);
      if (effectSignals.size > SIGNAL_MSGS_MAX) effectSignals.delete(effectSignals.keys().next().value!);
    },

    takeConvSignalAt(conv, now = Date.now()) {
      const at = convSignals.get(conv);
      convSignals.delete(conv);
      return at !== undefined && now - at <= SIGNAL_KEEP_MS ? at : undefined;
    },

    /**
     * A reaction's BIG effect (the long press's effect.json layer) started on a surface: `react.effect_play {conv_id, msg_id, react_key,
     * source, ms_since_signal?}`. `source` is `local` for my own long press and `signal` for another member's, pulled; `ms_since_signal` is the
     * time from that SIGNAL reaching this device, left out when it is not known. Distinct from `anim.start`, which every animation emits.
     */
    effectPlay(f) {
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
    },

    /**
     * A conversation was opened: `ui.open_conv {conv_id, switch_ms}`, where switch_ms runs from the click that chose it (when it was
     * within the last 2 s; else from now) to the next paint of the switched view. The messages load after it; this is the switch.
     * Returns a canceller for the effect's cleanup.
     */
    convOpened(convId) {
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
    },
  };
}

import type { ReactObserver } from '@shared/observe/event';

/**
 * The page's observation probe: what presentation hooks and the reaction library read to time a conversation switch, a received effect
 * and a chat-list update. One per page, made by the page entry (observe/probe.ts) and handed to the adapters that build the observer and to
 * the UI through context. With observing off, `observer()` is undefined and every call is a no-op.
 */
export interface PageProbe {
  /** The page's observer, or undefined while observing is off. */
  observer(): ReactObserver | undefined;
  /** Set by the adapter that builds the observer; `undefined` (observing off) also drops the kept SIGNAL times. */
  setObserver(next: ReactObserver | undefined): void;
  /** performance.now() of the last click the sampler saw (capture phase, before the page's own handlers ran). */
  notePageClick(at: number): void;
  /** A pull applied a change that a SIGNAL (received at `at`) announced; `effect` says its big effect rides along. Observing off: nothing is kept. */
  noteSignalAt(conv: number, msg: number, at: number, effect: boolean): void;
  /** The recv time noted for a chat (the oldest SIGNAL not reported yet), or undefined when none or too old; asking removes it. */
  takeConvSignalAt(conv: number, now?: number): number | undefined;
  /** A reaction's BIG effect started on a surface: `react.effect_play`. `source` is `local` for my own long press, `signal` for another member's. */
  effectPlay(f: { convId: number; msgId: number | null; reactKey: string; source: 'local' | 'signal' }): void;
  /** A conversation was opened: `ui.open_conv`. Returns a canceller for the effect's cleanup. */
  convOpened(convId: number): () => void;
}

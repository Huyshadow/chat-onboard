import type { ViewMessage } from './model';

/** Messages kept in the DOM while reading the latest; older ones are re-fetched in pages on scroll-up. */
export const MAX_RENDERED = 150;
export const BOTTOM_THRESHOLD_PX = 48;

export interface ScrollBox {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export function isNearBottom(box: ScrollBox, threshold = BOTTOM_THRESHOLD_PX): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= threshold;
}

/** After prepending, move down by exactly what was added above, so the reader's line doesn't jump. */
export function anchoredScrollTop(before: Pick<ScrollBox, 'scrollTop' | 'scrollHeight'>, scrollHeightAfter: number): number {
  return before.scrollTop + (scrollHeightAfter - before.scrollHeight);
}

/**
 * While the reader is at the bottom, a long conversation keeps only the newest MAX_RENDERED sent
 * messages (plus every pending one). `trimmed` turns "Load older" back on: nothing is lost, it's in
 * the chat process and comes back a page at a time.
 */
export function trimOldest(messages: readonly ViewMessage[], max = MAX_RENDERED): { messages: ViewMessage[]; trimmed: boolean } {
  const sent = messages.filter((m) => m.seq !== null);
  if (sent.length <= max) return { messages: [...messages], trimmed: false };
  const floor = sent[sent.length - max]!.seq!;
  return { messages: messages.filter((m) => m.seq === null || m.seq >= floor), trimmed: true };
}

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

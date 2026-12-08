import type { ChatViewReacts } from '@shared/domain/chat-view';

// What the reaction pill (ReactChip), its "who reacted" dialog (ReactionsDialog) and the picker (FramePicker) share.

export const labelOf = (key: string) => key.charAt(0).toUpperCase() + key.slice(1);

/** Per react key, the taps of everyone, most tapped first (ties by key): the order the chip and the dialog use. */
export function totalsOf(reacts: ChatViewReacts): { key: string; count: number }[] {
  const totals = new Map<string, number>();
  for (const r of reacts.rows) totals.set(r.reactKey, (totals.get(r.reactKey) ?? 0) + r.count);
  return [...totals].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
}

/** The user of the view's unnamed row: the taps of members the device cannot name (reactViewRows' remainder). */
export const OTHERS = '';

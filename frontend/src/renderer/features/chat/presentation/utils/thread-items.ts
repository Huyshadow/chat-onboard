import { continuesGroup } from './model';
import type { ThreadMessage } from './thread-message';

const DAY_MS = 86_400_000;

/** The local calendar day of a time, `YYYY-MM-DD`. */
export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);

/** What a day separator says: "Today", "Yesterday", the weekday for the 5 days before that, else the date (with the
 * year when it is not this year). A time after now reads "Today". */
export function dayLabel(ts: number, now: number = Date.now()): string {
  const days = Math.round((startOfDay(now) - startOfDay(ts)) / DAY_MS);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return new Date(ts).toLocaleDateString([], { weekday: 'long' });
  const sameYear = new Date(ts).getFullYear() === new Date(now).getFullYear();
  return new Date(ts).toLocaleDateString([], sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

export type ThreadItem =
  | { kind: 'day'; key: string; label: string }
  | { kind: 'message'; message: ThreadMessage; first: boolean; last: boolean };

/** The thread as it is drawn: a day separator before the first message and wherever the day changes, and each message
 * told where its run starts and ends. A run is `continuesGroup` within one day. */
export function threadItems(messages: readonly ThreadMessage[], now: number = Date.now()): ThreadItem[] {
  const items: ThreadItem[] = [];
  const keys = messages.map((m) => dayKey(m.ts));
  // Whether message i continues the run of i - 1: the group rule, and the same day.
  const joins = (i: number) => i > 0 && i < messages.length && continuesGroup(messages, i) && keys[i] === keys[i - 1];
  messages.forEach((message, i) => {
    if (i === 0 || keys[i] !== keys[i - 1]) items.push({ kind: 'day', key: keys[i]!, label: dayLabel(message.ts, now) });
    items.push({ kind: 'message', message, first: !joins(i), last: !joins(i + 1) });
  });
  return items;
}

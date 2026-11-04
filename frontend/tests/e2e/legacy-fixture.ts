import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface LegacyMessage {
  seq: number;
  body: string;
}

export interface LegacyOutboxEntry {
  clientMsgId: string;
  convId: number;
  body: string;
  ts: number;
}

export interface LegacyStoreSpec {
  perConversation: number[];
  outbox?: LegacyOutboxEntry[];
  /** A conversation whose file ends in a line with no newline, as a crash mid-append leaves it. */
  tornIn?: number;
}

export const bodyOf = (convId: number, seq: number) => `legacy c${convId} #${seq} xin chào`;

export function legacyLines(convId: number, count: number): string[] {
  return Array.from({ length: count }, (_, i) =>
    JSON.stringify({ convId, seq: i + 1, serverMsgId: `s${i + 1}`, sender: 'alice', body: bodyOf(convId, i + 1), ts: i + 1 }),
  );
}

export async function writeLegacyConversations(dir: string, spec: LegacyStoreSpec): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const [index, count] of spec.perConversation.entries()) {
    const convId = index + 1;
    const text = `${legacyLines(convId, count).join('\n')}\n`;
    const torn = spec.tornIn === convId ? `{"convId":${convId},"seq":${count + 1},"serverMsgId":"s` : '';
    await writeFile(path.join(dir, `conv-${convId}.jsonl`), text + torn, { mode: 0o600 });
  }
}

export function serverHistory(spec: LegacyStoreSpec): Map<number, LegacyMessage[]> {
  return new Map(
    spec.perConversation.map((count, index) => [index + 1, Array.from({ length: count }, (_, i) => ({ seq: i + 1, body: bodyOf(index + 1, i + 1) }))]),
  );
}

export const LEGACY_USER = 'bob';
export const LEGACY_DEVICE = 'deskflow-0a0a0a0a';

export async function writeLegacyStore(userDataDir: string, server: string, spec: LegacyStoreSpec): Promise<{ chatDir: string }> {
  const chatDir = path.join(userDataDir, 'chat', `${LEGACY_USER}@${LEGACY_DEVICE}`);
  await mkdir(userDataDir, { recursive: true });
  await writeFile(
    path.join(userDataDir, 'settings.json'),
    `${JSON.stringify({ version: 3, appearance: { theme: 'system' }, chat: { user: LEGACY_USER, server, device: LEGACY_DEVICE } }, null, 2)}\n`,
  );
  await writeLegacyConversations(chatDir, spec);
  const convs = Object.fromEntries(spec.perConversation.map((count, index) => [String(index + 1), { lastSeq: count, readSeq: 0 }]));
  const outbox = (spec.outbox ?? []).map((entry) => ({ ...entry, state: 'pending' as const }));
  const lastClientId = Math.max(0, ...outbox.map((entry) => Number(entry.clientMsgId)));
  await writeFile(path.join(chatDir, 'state.json'), `${JSON.stringify({ version: 3, convs, outbox, lastClientId, recentRequests: [] }, null, 2)}\n`, { mode: 0o600 });
  return { chatDir };
}

// The offline chat list on the desktop (spec step 4): titles kept in the SQLite `conversations` table over window DAL ports.
// The renderer side is tests/web/desktop-offline-titles.test.ts.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { chatKeepTitles, chatKeptTitles, type ConversationTitle } from '../../../src/shared/ipc/channels/chat';
import { createPortClient, type PortClient } from '../../../src/shared/ipc/port-client';
import { openDalLink, type DalLink } from '../../helpers/dal-link';

const titles: ConversationTitle[] = [
  { convId: 1, kind: 'direct', title: null, peer: 'bob', memberCount: 2, members: [{ userId: 'alice', name: 'Alice A' }, { userId: 'bob', name: 'Bob B' }] },
  // cy left the team: still named, so an old reaction of theirs keeps a name.
  { convId: 2, kind: 'group', title: 'Team', peer: null, memberCount: 2, members: [{ userId: 'alice', name: 'Alice A' }, { userId: 'bob', name: 'Bob B' }, { userId: 'cy', name: 'Cy C' }] },
];

function windowClient(link: DalLink): PortClient {
  const client = createPortClient({ requestPort: async () => true, unavailable: { code: 'E_CHAT_UNAVAILABLE', message: 'Chat is not responding' } });
  client.attach(link.openPort('window').end);
  return client;
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('desktop offline titles: window DAL channels', () => {
  it('keeps the latest titles and their members in SQLite and answers them in the next session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-titles-'));
    dirs.push(dir);
    const key = randomBytes(32);
    let link = openDalLink(dir, key);
    let win = windowClient(link);
    expect(await win.call(chatKeptTitles, undefined, crypto.randomUUID())).toMatchObject({ ok: true, data: { items: [] } });
    expect(await win.call(chatKeepTitles, { items: titles }, crypto.randomUUID())).toMatchObject({ ok: true, data: { saved: true } });
    win.detach();
    link.shutdown();

    link = openDalLink(dir, key);
    win = windowClient(link);
    expect(await win.call(chatKeptTitles, undefined, crypto.randomUUID())).toMatchObject({ ok: true, data: { items: titles } });
    win.detach();
    link.shutdown();
  });
});

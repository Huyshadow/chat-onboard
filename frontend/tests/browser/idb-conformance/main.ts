// Runs the framework-free conformance cases against the browser's real IndexedDB; the Playwright spec reads the results.
import { CASES, type Check } from '../../contract/chat-persistence/cases';
import { IDB_UPGRADE_CASES } from '../../contract/chat-persistence/idb-upgrade-cases';
import { createIndexedDbBackend } from '../../contract/chat-persistence/indexeddb-backend';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { CHAT_DB_VERSION } from '../../../src/chat/adapters/storage/indexeddb-schema';
import { openIndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { createLogger } from '../../../src/platform/logger';

interface CaseResult {
  name: string;
  ok: boolean;
  error?: string;
}

declare global {
  interface Window {
    __idbConformance: { done: boolean; total: number; results: CaseResult[] };
  }
}

const check: Check = {
  equal(actual, expected, label) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: ${JSON.stringify({ actual, expected })}`);
  },
  ok(value, label) {
    if (!value) throw new Error(label);
  },
};

// Needs a real second connection, which the SQLite backends in the shared CASES do not have.
const BROWSER_ONLY: { name: string; run(): Promise<void> }[] = [
  {
    name: 'a version upgrade from another connection closes the store and fires onClosed',
    async run() {
      const dbName = `chat-onclosed-${crypto.randomUUID()}`;
      const store = await openIndexedDbStore({ idb: indexedDB, keyRange: IDBKeyRange, dbName, sources: createBlobSourceRegistry(), log: createLogger([]), user: 'alice' });
      let closed = false;
      store.onClosed(() => { closed = true; });
      const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(dbName, CHAT_DB_VERSION + 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('upgrade blocked: the store did not close on versionchange'));
      });
      upgraded.close();
      indexedDB.deleteDatabase(dbName);
      check.ok(closed, 'onClosed was not called');
    },
  },
];

const state: Window['__idbConformance'] = { done: false, total: CASES.length + IDB_UPGRADE_CASES.length + BROWSER_ONLY.length, results: [] };
window.__idbConformance = state;

async function runAll(): Promise<void> {
  for (const c of CASES) {
    const backend = createIndexedDbBackend({ idb: indexedDB, keyRange: IDBKeyRange });
    try {
      await c.run(backend, check);
      state.results.push({ name: c.name, ok: true });
    } catch (error) {
      state.results.push({ name: c.name, ok: false, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    } finally {
      await backend.dispose();
    }
  }
  for (const c of IDB_UPGRADE_CASES) {
    try {
      await c.run(indexedDB, IDBKeyRange, check);
      state.results.push({ name: `upgrade: ${c.name}`, ok: true });
    } catch (error) {
      state.results.push({ name: `upgrade: ${c.name}`, ok: false, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    }
  }
  for (const c of BROWSER_ONLY) {
    try {
      await c.run();
      state.results.push({ name: c.name, ok: true });
    } catch (error) {
      state.results.push({ name: c.name, ok: false, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    }
  }
  state.done = true;
}

void runAll();

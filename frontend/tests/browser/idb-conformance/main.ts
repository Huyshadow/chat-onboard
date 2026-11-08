// Runs the framework-free conformance cases against the browser's real IndexedDB; the Playwright spec reads the results.
import { CASES, type Check } from '../../contract/chat-persistence/cases';
import { createIndexedDbBackend } from '../../contract/chat-persistence/indexeddb-backend';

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

const state: Window['__idbConformance'] = { done: false, total: CASES.length, results: [] };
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
  state.done = true;
}

void runAll();

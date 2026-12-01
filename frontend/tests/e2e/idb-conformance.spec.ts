import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, expect, test } from '@playwright/test';
import { listen } from '../helpers/listen';

interface ConformanceState {
  done: boolean;
  total: number;
  results: { name: string; ok: boolean; error?: string }[];
}
type ConformanceWindow = Window & { __idbConformance?: ConformanceState };

const root = path.resolve('.run/idb-conformance');
const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json' };

function staticServer(): Server {
  return createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const file = path.join(root, pathname === '/' ? 'index.html' : pathname);
    if (path.relative(root, file).startsWith('..')) {
      res.writeHead(403).end();
      return;
    }
    readFile(file).then(
      (body) => res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' }).end(body),
      () => res.writeHead(404).end(),
    );
  });
}

test('the chat persistence cases pass on real Chromium IndexedDB', async () => {
  test.setTimeout(90_000);
  if (!existsSync(path.join(root, 'index.html'))) {
    throw new Error('The conformance page is not built: run `pnpm test:idb-browser` (or `vite build --config vite.idb-conformance.config.ts`) first.');
  }
  const server = staticServer();
  await listen(server);
  try {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      await expect.poll(() => page.evaluate(() => (window as ConformanceWindow).__idbConformance?.done), { timeout: 60_000 }).toBe(true);
      const { results, total } = await page.evaluate(() => (window as ConformanceWindow).__idbConformance!);
      expect(pageErrors).toEqual([]);
      expect(results.filter((r) => !r.ok)).toEqual([]);
      expect(results.length).toBe(total);
      // v1 added the sync cases (C22–C31) and v1/2 the unsent-row cases (C32–C38), v1/3 the receipts cases (C39–C41), v1/4 the reaction-set cases (C42–C47): every one runs here too.
      expect(results.length).toBe(47);
    } finally {
      await browser.close();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

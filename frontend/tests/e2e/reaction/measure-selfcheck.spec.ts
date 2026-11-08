import fs from 'node:fs';
import path from 'node:path';
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { fpsWindows, shareAtLeast } from '../../helpers/reaction/stats';
import { installProbes, readProbes } from './probes';
import { requireHarness } from './target';

const ORIGIN = 'http://fixture.test';
const html = fs.readFileSync(path.join(__dirname, 'fixtures/probe.html'), 'utf8');

let browser: Browser;
test.beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
test.afterAll(async () => { await browser.close(); });

async function open(query: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await installProbes(context);
  await context.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: 'text/html', body: html }));
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/${query}`);
  return page;
}

test.describe('measurement self-check', () => {
  test('idle page: no long tasks and >= 95% of windows at 50 fps', async () => {
    const page = await open('?idle');
    await page.waitForTimeout(3200);
    const { frames, longTasks, longTaskSupported } = await readProbes(page);
    const start = frames[0] ?? 0;
    const rel = frames.map((t) => t - start);
    expect(longTaskSupported).toBe(true);
    expect(longTasks).toHaveLength(0);
    expect(shareAtLeast(fpsWindows(rel, 0, 3000), 50)).toBeGreaterThanOrEqual(0.95);
  });

  test('busy loop is reported as a long task over 50 ms', async () => {
    const page = await open('?busy');
    await expect.poll(async () => (await readProbes(page)).longTasks.some((t) => t.duration > 50)).toBe(true);
  });

  test('requireHarness resolves once the seam appears', async () => {
    const page = await open('?seam');
    await requireHarness(page);
  });

  test('requireHarness rejects with a pointer to the spec when the seam is missing', async () => {
    const page = await open('?none');
    await expect(requireHarness(page)).rejects.toThrow(/^harness seam missing: window\.__reactionHarness is undefined.*2026-11-05-reaction-kr1-harness-design\.md section 5/s);
  });
});

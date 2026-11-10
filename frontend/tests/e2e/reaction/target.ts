import fs from 'node:fs';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import type { E2EBootstrap, ReactionHarnessClient } from '../../helpers/reaction/contract';
import { startWebServer } from '../../../scripts/web/server';
import { installProbes } from './probes';
import { webOptions } from '../../helpers/web-accounts';

declare global {
  interface Window {
    __REACTION_E2E__?: E2EBootstrap;
    __reactionHarness?: ReactionHarnessClient;
  }
}

const ASSETS_DIR = '.run/web-chat/client';
const SPEC = 'docs/superpowers/specs/2026-11-05-reaction-kr1-harness-design.md';

export interface Target { url: string; close(): Promise<void> }

export async function startTarget(): Promise<Target> {
  const external = process.env.REACTION_TARGET_URL;
  if (external) return { url: external, close: async () => {} };
  const assetsDir = path.resolve(ASSETS_DIR);
  if (!fs.existsSync(path.join(assetsDir, 'index.html'))) {
    throw new Error(`web client build not found at ${ASSETS_DIR}/index.html; run \`pnpm web:build\` first`);
  }
  // The harness never uses the relay; it signs in over the HTTP bridge with its own server, so the relay target is a placeholder.
  const server = await startWebServer(webOptions('localhost:1', assetsDir));
  return { url: server.url, close: () => server.close() };
}

export async function openDevice(browser: Browser, target: { url: string }, boot: E2EBootstrap): Promise<{ context: BrowserContext; page: Page }> {
  // bypassCSP: the web server's CSP `connect-src 'self'` would block the bridge's port.
  const context = await browser.newContext({ bypassCSP: true, viewport: { width: 1280, height: 900 } });
  await context.addInitScript((b) => { window.__REACTION_E2E__ = b; }, boot);
  await installProbes(context);
  const page = await context.newPage();
  await page.goto(target.url);
  return { context, page };
}

export async function requireHarness(page: Page): Promise<void> {
  const deadline = Date.now() + 10_000;
  const seamPresent = () => page.evaluate(() => window.__reactionHarness !== undefined);
  let present = await seamPresent();
  while (!present && Date.now() < deadline) {
    await page.waitForTimeout(100);
    present = await seamPresent();
  }
  if (!present) {
    throw new Error(`harness seam missing: window.__reactionHarness is undefined. The app under test must expose the test seam (see ${SPEC} section 5).`);
  }
  await page.evaluate(() => window.__reactionHarness!.ready());
}

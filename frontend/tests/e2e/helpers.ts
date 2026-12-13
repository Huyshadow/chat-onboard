import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { fakeAuth } from '../helpers/fake-auth';
import type { DesktopApi } from '../../src/shared/desktop-api';

export type DesktopWindow = Window & { desktop: DesktopApi };

/** The password the fake account service accepts for every account. */
export const E2E_PASSWORD = process.env.DESKFLOW_WEB_E2E_PASSWORD ?? 'e2e-password';

/** `chatPort`: the fake chat server on loopback. The app's chat servers and account service are its own (CHAT_SERVER,
 * CHAT_AUTH_URL), so they are given here, at launch, and never typed into the window. */
export async function launchApp(
  opts: { userDataDir?: string; chatPort?: number; live?: { chatServer: string; authUrl: string } } = {},
): Promise<{ app: ElectronApplication; page: Page; userDataDir: string }> {
  const userDataDir = opts.userDataDir ?? (await mkdtemp(path.join(os.tmpdir(), 'df-ud-')));
  // colorScheme: null turns off Playwright's default light emulation, which would otherwise pin
  // prefers-color-scheme and hide the app's own nativeTheme.themeSource switch from the page.
  // ipc.call and chat.request lines are debug level; the e2e specs read them from stdout.
  const packaged = process.env.DESKFLOW_E2E_PACKAGED === '1';
  const executablePath = process.platform === 'darwin'
    ? path.resolve(`out/Chat Learning-darwin-${process.arch}/Chat Learning.app/Contents/MacOS/Chat Learning`)
    : path.resolve(`out/Chat Learning-${process.platform}-${process.arch}/${process.platform === 'win32' ? 'Chat Learning.exe' : 'Chat Learning'}`);
  // `live`: a real stack (the side-by-side demo). Otherwise the app talks to a fake account service of this process.
  const auth = opts.live ? null : await fakeAuth(E2E_PASSWORD);
  const app = await electron.launch({
    ...(packaged && { executablePath }),
    args: [...(packaged ? [] : ['.']), `--user-data-dir=${userDataDir}`, ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : [])],
    colorScheme: null,
    // RECORD_VIDEO=<dir>: a .webm of every window, written when the app closes (off by default).
    ...(process.env.RECORD_VIDEO && { recordVideo: { dir: process.env.RECORD_VIDEO, size: { width: 1280, height: 900 } } }),
    env: {
      ...(process.env as Record<string, string>),
      DESKFLOW_LOG_LEVEL: 'debug',
      CHAT_AUTH_URL: opts.live?.authUrl ?? auth!.url,
      // Without a chat server the app has none to dial: a closed loopback port, never a real backend that may be running.
      CHAT_SERVER: opts.live?.chatServer ?? `127.0.0.1:${opts.chatPort ?? 9}`,
    },
  });
  app.on('close', () => void auth?.close());
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { app, page, userDataDir };
}

/** The login screen: account name and the fake account service's password (the live password on the live stack). `timeout`: how long
 * the chat may take to come up after the click (a live stack with several app windows starting is slower). */
export async function signInDesktop(page: Page, login = 'bob', timeout = 15_000): Promise<void> {
  // The form may still be settling after the reload: a fill can land beside a stray keystroke (seen: "lme-…" for "me-…", refused as
  // invalid). Each field is filled until it holds exactly what was typed.
  for (const [field, value] of [[page.getByLabel('Account name'), login], [page.getByLabel('Password', { exact: true }), E2E_PASSWORD]] as const) {
    await expect(async () => {
      await field.fill(value);
      await expect(field).toHaveValue(value, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
  }
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByTestId('chat-status')).toBeVisible({ timeout });
}

export async function stubPicker(app: ElectronApplication, picked: string | null): Promise<void> {
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (async () => ({
      canceled: folder === null,
      filePaths: folder === null ? [] : [folder],
    })) as typeof dialog.showOpenDialog;
  }, picked);
}

/** 0 = "Keep editing", 1 = "Discard changes". Counts prompts in globalThis.__unloadPrompts. */
export async function stubUnloadDialog(app: ElectronApplication, choice: 0 | 1): Promise<void> {
  await app.evaluate(({ dialog }, answer) => {
    const g = globalThis as { __unloadPrompts?: number };
    g.__unloadPrompts ??= 0;
    dialog.showMessageBoxSync = (() => {
      g.__unloadPrompts = (g.__unloadPrompts ?? 0) + 1;
      return answer;
    }) as typeof dialog.showMessageBoxSync;
  }, choice);
}

export async function unloadPrompts(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as { __unloadPrompts?: number }).__unloadPrompts ?? 0);
}

/** Slows one invoke channel in main so a test can act while the call is in flight. */
export async function delayChannel(app: ElectronApplication, channel: string, ms: number): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, { name, wait }) => {
      // Electron keeps handle() listeners in this private map; wrapping it is test-only.
      type Listener = (...args: unknown[]) => unknown;
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Listener> })._invokeHandlers;
      const original = handlers.get(name);
      if (!original) throw new Error(`no handler for ${name}`);
      handlers.set(name, async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, wait));
        return original(...args);
      });
    },
    { name: channel, wait: ms },
  );
}

async function utilityPid(app: ElectronApplication, service: string): Promise<number | null> {
  return app.evaluate(({ app: electronApp }, name) => {
    const metric = electronApp.getAppMetrics().find((m) => m.type === 'Utility' && (m.name === name || m.serviceName === name));
    return metric?.pid ?? null;
  }, service);
}

export const chatPid = (app: ElectronApplication) => utilityPid(app, 'DeskFlow Chat');
export const dbPid = (app: ElectronApplication) => utilityPid(app, 'DeskFlow DB');

/** The app's JSON log lines from stdout, as they arrive. */
export function collectLogs(app: ElectronApplication): ({ event: string } & Record<string, unknown>)[] {
  const lines: ({ event: string } & Record<string, unknown>)[] = [];
  let partial = '';
  app.process().stdout?.on('data', (chunk: Buffer) => {
    const parts = (partial + chunk.toString('utf8')).split('\n');
    partial = parts.pop() ?? '';
    for (const part of parts) {
      try {
        lines.push(JSON.parse(part) as { event: string } & Record<string, unknown>);
      } catch {
        // Electron and Chromium print non-JSON noise to stdout too.
      }
    }
  });
  return lines;
}

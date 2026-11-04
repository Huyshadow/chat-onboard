import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import type { DesktopApi } from '../../src/shared/desktop-api';

export type DesktopWindow = Window & { desktop: DesktopApi };

export async function launchApp(
  opts: { userDataDir?: string } = {},
): Promise<{ app: ElectronApplication; page: Page; userDataDir: string }> {
  const userDataDir = opts.userDataDir ?? (await mkdtemp(path.join(os.tmpdir(), 'df-ud-')));
  // colorScheme: null turns off Playwright's default light emulation, which would otherwise pin
  // prefers-color-scheme and hide the app's own nativeTheme.themeSource switch from the page.
  // ipc.call and chat.request lines are debug level; the e2e specs read them from stdout.
  const app = await electron.launch({
    args: ['.', `--user-data-dir=${userDataDir}`, ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : [])],
    colorScheme: null,
    env: { ...(process.env as Record<string, string>), DESKFLOW_LOG_LEVEL: 'debug' },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { app, page, userDataDir };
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

export async function indexerPid(app: ElectronApplication): Promise<number | null> {
  return app.evaluate(({ app: electronApp }) => {
    const metric = electronApp
      .getAppMetrics()
      .find((m) => m.type === 'Utility' && (m.name === 'DeskFlow Indexer' || m.serviceName === 'DeskFlow Indexer'));
    return metric?.pid ?? null;
  });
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

export async function hiddenWindows(app: ElectronApplication): Promise<{ id: number; url: string }[]> {
  return app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .map((w) => ({ id: w.id, url: w.getURL() }))
      .filter((w) => w.url.endsWith('/sqlite.html')),
  );
}

export async function hiddenWindowUrls(app: ElectronApplication): Promise<string[]> {
  return (await hiddenWindows(app)).map((w) => w.url);
}

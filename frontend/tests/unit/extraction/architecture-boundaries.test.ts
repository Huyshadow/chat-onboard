import { readFileSync, readdirSync } from 'node:fs';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

// Fixtures are linted under real module paths with the project's own ESLint config, so the allowlists that
// protect the codebase are the ones under test. Only the two boundary rules are inspected.
const BOUNDARY_RULES = new Set(['no-restricted-imports', 'no-restricted-syntax']);

const CHAT_APPLICATION = 'src/chat/application/session/web-session.ts';
const MAIN_APPLICATION = 'src/main/application/settings.ts';
const RENDERER_APPLICATION = 'src/renderer/features/chat/application/history/conversation.ts';
const PLAIN_SHARED = 'src/shared/domain/chat-view.ts';
const SCHEMA = 'src/shared/web-chat.ts';

let eslint: ESLint;
beforeAll(() => {
  eslint = new ESLint({ cwd: process.cwd() });
});

async function boundaryErrors(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return result!.messages.filter((m) => m.ruleId !== null && BOUNDARY_RULES.has(m.ruleId)).map((m) => `${m.ruleId}: ${m.message}`);
}

const forbidden = (filePath: string, label: string, code: string) =>
  it(`rejects ${label}`, async () => {
    expect(await boundaryErrors(filePath, code), code).not.toEqual([]);
  });
const allowed = (filePath: string, label: string, code: string) =>
  it(`allows ${label}`, async () => {
    expect(await boundaryErrors(filePath, code), code).toEqual([]);
  });

describe('the repository itself', () => {
  it('has no boundary violation in any application folder, chat, db, desktop or renderer adapter folder, renderer UI, port or library folder, or domain module', async () => {
    // This check runs first on purpose. The fixtures below lint other text at these same paths, and the linter can
    // keep the last text it saw for a path, so running it afterwards reported fixture imports as repository violations.
    const folders = ['src/chat/application', 'src/chat/adapters', 'src/db/adapters', 'src/main/application', 'src/main/adapters', 'src/renderer/features/chat/adapters', 'src/renderer/features/chat/application', 'src/renderer/features/chat/ports', 'src/renderer/features/chat/presentation', 'src/renderer/app', 'src/renderer/web', 'src/renderer/lib', 'src/renderer/observe', 'src/shared/domain'];
    const files = folders.flatMap((folder) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => /\.tsx?$/.test(name)).map((name) => `${folder}/${name}`));
    const results = await Promise.all(files.map(async (file) => (await eslint.lintText(readFileSync(file, 'utf8'), { filePath: file }))[0]!));
    const violations = results.flatMap((r) => r.messages.filter((m) => m.ruleId !== null && BOUNDARY_RULES.has(m.ruleId)).map((m) => `${r.filePath}: ${m.message}`));
    expect(violations).toEqual([]);
    expect(results.length).toBeGreaterThan(20);
  }, 90_000); // lints every adapter, application, UI, port and library file (type-aware); 30 s was too close once the renderer UI and libraries joined
});

describe('chat application (src/chat/application)', () => {
  forbidden(CHAT_APPLICATION, 'a framework', `import { z } from 'zod';\nexport const a = z;`);
  forbidden(CHAT_APPLICATION, 'a Node builtin', `import { readFileSync } from 'node:fs';\nexport const a = readFileSync;`);
  forbidden(CHAT_APPLICATION, 'a type-only Node import', `import type { Buffer } from 'node:buffer';\nexport type A = Buffer;`);
  forbidden(CHAT_APPLICATION, 'an adapter', `import { createChatClient } from '../../client';\nexport const a = createChatClient;`);
  forbidden(CHAT_APPLICATION, 'a type-only adapter import', `import type { ChatClient } from '../../client';\nexport type A = ChatClient;`);
  forbidden(CHAT_APPLICATION, 'another process application', `import type { SettingsPorts } from '../../../main/application/settings-ports';\nexport type A = SettingsPorts;`);
  forbidden(CHAT_APPLICATION, 'a schema module', `import type { WebChatSnapshot } from '../../../shared/web-chat';\nexport type A = WebChatSnapshot;`);
  forbidden(CHAT_APPLICATION, 'a path that escapes and re-enters', `import { createEngine } from '../../application/engine/engine';\nexport const a = createEngine;`);
  forbidden(CHAT_APPLICATION, 'a path with an embedded escape', `import { x } from './nested/../../../client';\nexport const a = x;`);
  forbidden(CHAT_APPLICATION, 'a dynamic import', `export const load = () => import('node:fs');`);
  forbidden(CHAT_APPLICATION, 'a dynamic import of an allowed path', `export const load = () => import('./engine');`);
  forbidden(CHAT_APPLICATION, 'an import type expression', `export type A = import('../../client').ChatClient;`);
  forbidden(CHAT_APPLICATION, 'a star re-export of an adapter', `export * from '../../client';`);
  forbidden(CHAT_APPLICATION, 'a named re-export of a framework', `export { useState } from 'react';`);
  forbidden(CHAT_APPLICATION, 'a type re-export of an adapter', `export type { ChatClient } from '../../client';`);
  forbidden(CHAT_APPLICATION, 'a plain module of another process', `import type { DesktopChatStatus } from '../../../shared/domain/chat-session-domain';\nexport type A = DesktopChatStatus;`);
  allowed(CHAT_APPLICATION, 'a module in another feature folder', `import { createEngine } from '../engine/engine';\nexport const a = createEngine;`);
  forbidden(CHAT_APPLICATION, 'a feature path that climbs out', `import { x } from '../engine/../../client';\nexport const a = x;`);
  forbidden(MAIN_APPLICATION, 'a root module reaching out of the application', `import { x } from '../adapters/app/x';\nexport const a = x;`);
  allowed(CHAT_APPLICATION, 'a sibling application module', `import { createEngine } from './engine';\nexport const a = createEngine;`);
  allowed(CHAT_APPLICATION, 'a type-only sibling import', `import type { ChatEngine } from './chat-engine';\nexport type A = ChatEngine;`);
  allowed(CHAT_APPLICATION, 'a sibling type re-export', `export type { ChatEngine } from './chat-engine';`);
  allowed(CHAT_APPLICATION, 'the chat domain', `import type { StoredMessage } from '../../../shared/domain/chat-domain';\nexport type A = StoredMessage;`);
  allowed(CHAT_APPLICATION, 'the plain view values', `import type { ChatViewSnapshot } from '../../../shared/domain/chat-view';\nexport type A = ChatViewSnapshot;`);
});

describe('chat adapters (src/chat/adapters)', () => {
  const adapter = 'src/chat/adapters/server/client.ts';
  forbidden(adapter, 'the composition root', `import { createChatRuntime } from '../../runtime';\nexport const a = createChatRuntime;`);
  forbidden(adapter, 'a type-only composition root import', `import type { ChatRuntime } from '../../runtime';\nexport type A = ChatRuntime;`);
  forbidden(adapter, 'the worker entry', `import '../../chat-worker';`);
  forbidden(adapter, 'the main process', `import type { ChatHost } from '../../../main/chat/chat-host';\nexport type A = ChatHost;`);
  forbidden(adapter, 'the renderer', `import { x } from '../../../renderer/lib/errors';\nexport const a = x;`);
  forbidden(adapter, 'the database worker', `import { openDatabase } from '../../../db/database';\nexport const a = openDatabase;`);
  allowed(adapter, 'the chat application', `import { createEngine } from '../../application/engine/engine';\nexport const a = createEngine;`);
  allowed(adapter, 'the plain chat values', `import type { StoredMessage } from '../../../shared/domain/chat-domain';\nexport type A = StoredMessage;`);
  allowed(adapter, 'a sibling adapter', `import { encodeFrame } from '../server/frame';\nexport const a = encodeFrame;`);
  forbidden(CHAT_APPLICATION, 'an adapter folder', `import { createChatClient } from '../../adapters/server/client';\nexport const a = createChatClient;`);
});

describe('db adapters (src/db/adapters)', () => {
  const adapter = 'src/db/adapters/crypto/crypto.ts';
  forbidden(adapter, 'the composition root', `import { createDbRuntime } from '../../runtime';\nexport const a = createDbRuntime;`);
  forbidden(adapter, 'a type-only composition root import', `import type { DbRuntime } from '../../runtime';\nexport type A = DbRuntime;`);
  forbidden(adapter, 'the worker entry', `import '../../db-worker';`);
  forbidden(adapter, 'the main process', `import type { DbHost } from '../../../main/db/db-host';\nexport type A = DbHost;`);
  forbidden(adapter, 'the chat worker', `import { createEngine } from '../../../chat/adapters/server/engine';\nexport const a = createEngine;`);
  allowed(adapter, 'a sibling adapter', `import { aad } from './aad';\nexport const a = aad;`);
  allowed(adapter, 'an adapter in another folder', `import { applySchema } from '../sqlite/schema';\nexport const a = applySchema;`);
  allowed(adapter, 'the plain shared values', `import { MAX_CHAT_BODY } from '../../../shared/limits';\nexport const a = MAX_CHAT_BODY;`);
});

describe('desktop adapters (src/main/adapters)', () => {
  const adapter = 'src/main/adapters/lifecycle/disposables.ts';
  forbidden(adapter, 'a composition module', `import { composeChat } from '../../compose/chat';\nexport const a = composeChat;`);
  forbidden(adapter, 'a type-only composition import', `import type { ChatDeps } from '../../compose/chat';\nexport type A = ChatDeps;`);
  forbidden(adapter, 'the main entry', `import '../../main';`);
  forbidden(adapter, 'the startup module', `import { runPreReady } from '../../startup';\nexport const a = runPreReady;`);
  forbidden(adapter, 'the renderer', `import { x } from '../../../renderer/lib/errors';\nexport const a = x;`);
  forbidden(adapter, 'the preload script', `import '../../../preload/preload';`);
  allowed(adapter, 'the desktop application', `import { createSettings } from '../../application/settings';\nexport const a = createSettings;`);
  allowed(adapter, 'an adapter in another folder', `import { APP_ORIGIN } from '../security/origins';\nexport const a = APP_ORIGIN;`);
  allowed(adapter, 'the plain session values', `import type { DesktopChatStatus } from '../../../shared/domain/chat-session-domain';\nexport type A = DesktopChatStatus;`);
  forbidden(MAIN_APPLICATION, 'an adapter folder', `import { createSettingsService } from '../adapters/settings/settings-service';\nexport const a = createSettingsService;`);
});

describe('renderer chat adapters (src/renderer/features/chat/adapters)', () => {
  const adapter = 'src/renderer/features/chat/adapters/desktop/desktop-chat-access.ts';
  forbidden(adapter, 'the presentation layer', `import { useDraft } from '../../presentation/composer/useDraft';\nexport const a = useDraft;`);
  forbidden(adapter, 'a type-only presentation import', `import type { ChatPanelProps } from '../../presentation/shell/ChatPanel';\nexport type A = ChatPanelProps;`);
  forbidden(adapter, 'the renderer entry', `import '../../../../main';`);
  forbidden(adapter, 'the browser entry', `import '../../../../web/main';`);
  forbidden(adapter, 'the main process', `import { x } from '../../../../../main/adapters/ipc/handlers/chat';\nexport const a = x;`);
  forbidden(adapter, 'the preload script', `import '../../../../../preload/preload';`);
  forbidden(adapter, 'Electron', `import { ipcRenderer } from 'electron';\nexport const a = ipcRenderer;`);
  forbidden(adapter, 'a Node builtin', `import { readFileSync } from 'node:fs';\nexport const a = readFileSync;`);
  allowed(adapter, 'the renderer chat application', `import type { DraftStore } from '../../application/history/drafts';\nexport type A = DraftStore;`);
  allowed(adapter, 'the plain shared values', `import { foldTerm } from '../../../../../shared/text/fold';\nexport const a = foldTerm;`);
  allowed(adapter, 'an adapter in another folder', `import { createBrowserChatAccess } from '../web/chat-access';\nexport const a = createBrowserChatAccess;`);
  allowed(adapter, 'a renderer library module', `import { trustedWorkerUrl } from '../../../../lib/trusted-worker';\nexport const a = trustedWorkerUrl;`);
  forbidden(RENDERER_APPLICATION, 'an adapter folder', `import { createDesktopChatAccess } from '../../adapters/desktop/desktop-chat-access';\nexport const a = createDesktopChatAccess;`);
});

describe('desktop application (src/main/application)', () => {
  forbidden(MAIN_APPLICATION, 'Electron', `import { app } from 'electron';\nexport const a = app;`);
  forbidden(MAIN_APPLICATION, 'a Node builtin', `import path from 'node:path';\nexport const a = path;`);
  forbidden(MAIN_APPLICATION, 'a concrete main adapter', `import { createSettingsService } from '../settings/settings-service';\nexport const a = createSettingsService;`);
  forbidden(MAIN_APPLICATION, 'an IPC schema', `import type { ChatStatus } from '../../shared/ipc/channels/chat';\nexport type A = ChatStatus;`);
  forbidden(MAIN_APPLICATION, 'the chat worker application', `import type { ChatEngine } from '../../chat/application/chat-engine';\nexport type A = ChatEngine;`);
  forbidden(MAIN_APPLICATION, 'a dynamic import', `export const load = () => import('./settings-ports');`);
  forbidden(MAIN_APPLICATION, 'a re-export of an adapter', `export { createSettingsService } from '../settings/settings-service';`);
  forbidden(MAIN_APPLICATION, 'the browser view values', `import type { ChatViewSnapshot } from '../../shared/domain/chat-view';\nexport type A = ChatViewSnapshot;`);
  allowed(MAIN_APPLICATION, 'a sibling module', `import type { SettingsPorts } from './settings-ports';\nexport type A = SettingsPorts;`);
  allowed(MAIN_APPLICATION, 'the settings domain', `import type { SettingsValue } from '../../shared/domain/settings-domain';\nexport type A = SettingsValue;`);
  allowed(MAIN_APPLICATION, 'the chat session domain', `import type { ChatTarget } from '../../shared/domain/chat-session-domain';\nexport type A = ChatTarget;`);
});

describe('renderer application (src/renderer/features/chat/application)', () => {
  forbidden(RENDERER_APPLICATION, 'React', `import { useState } from 'react';\nexport const a = useState;`);
  forbidden(RENDERER_APPLICATION, 'a Node builtin', `import path from 'node:path';\nexport const a = path;`);
  forbidden(RENDERER_APPLICATION, 'the desktop global', `import { desktop } from '../../../../lib/desktop';\nexport const a = desktop;`);
  forbidden(RENDERER_APPLICATION, 'a view helper', `import { rowKey } from '../../presentation/shared/model';\nexport const a = rowKey;`);
  forbidden(RENDERER_APPLICATION, 'an IPC schema', `import type { ChatMessage } from '../../../../../shared/ipc/channels/chat';\nexport type A = ChatMessage;`);
  forbidden(RENDERER_APPLICATION, 'a web schema module', `import type { WebChatSnapshot } from '../../../../../shared/web-chat';\nexport type A = WebChatSnapshot;`);
  forbidden(RENDERER_APPLICATION, 'a dynamic import', `export const load = () => import('./history-model');`);
  forbidden(RENDERER_APPLICATION, 'a re-export of a hook', `export { useDraft } from '../../presentation/composer/useDraft';`);
  forbidden(RENDERER_APPLICATION, 'a path with an embedded escape', `import { x } from './sub/../../../presentation/shared/model';\nexport const a = x;`);
  forbidden(RENDERER_APPLICATION, 'the desktop session domain', `import type { DesktopChatStatus } from '../../../../../shared/domain/chat-session-domain';\nexport type A = DesktopChatStatus;`);
  allowed(RENDERER_APPLICATION, 'a module in another feature folder', `import type { ChatAccess } from '../access/chat-access';\nexport type A = ChatAccess;`);
  allowed(RENDERER_APPLICATION, 'a sibling module', `import type { ViewMessage } from './history-model';\nexport type A = ViewMessage;`);
  allowed(RENDERER_APPLICATION, 'a sibling type re-export', `export type { ViewMessage } from './history-model';`);
  allowed(RENDERER_APPLICATION, 'the plain view values', `import type { ChatViewSnapshot } from '../../../../../shared/domain/chat-view';\nexport type A = ChatViewSnapshot;`);
});

describe('renderer UI, ports and the reaction animation library', () => {
  const ui = 'src/renderer/features/chat/presentation/shell/ChatPanel.tsx';
  const webUi = 'src/renderer/web/thread/BrowserThread.tsx';
  const port = 'src/renderer/features/chat/ports/desktop-access.ts';
  const lib = 'src/renderer/lib/reaction-anim/core/renderer.ts';
  forbidden(ui, 'an adapter', `import { createDesktopChatAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';\nexport const a = createDesktopChatAccess;`);
  forbidden(ui, 'a type-only adapter import', `import type { WebAuthApi } from '../../adapters/web/auth-api';\nexport type A = WebAuthApi;`);
  forbidden(webUi, 'an adapter from the browser page', `import { createWorkerChatApi } from '../features/chat/adapters/web/worker-api';\nexport const a = createWorkerChatApi;`);
  allowed(ui, 'a port', `import type { DesktopRendererAccess } from '@renderer/features/chat/ports/desktop-access';\nexport type A = DesktopRendererAccess;`);
  allowed(ui, 'the reaction animation library', `import type { ReactionRenderer } from '@renderer/lib/reaction-anim/core/renderer';\nexport type A = ReactionRenderer;`);
  allowed('src/renderer/web/main.tsx', 'an adapter from the composition root', `import { createWorkerChatApi } from '../features/chat/adapters/web/worker-api';\nexport const a = createWorkerChatApi;`);
  forbidden(port, 'an adapter', `import type { WebChatApi } from '../adapters/web/worker-api';\nexport type A = WebChatApi;`);
  forbidden(port, 'the presentation layer', `import type { ChatPanelProps } from '../presentation/shell/ChatPanel';\nexport type A = ChatPanelProps;`);
  forbidden(port, 'React', `import type { ReactNode } from 'react';\nexport type A = ReactNode;`);
  allowed(port, 'an application port', `import type { DesktopChatAccess } from '../application/access/chat-access';\nexport type A = DesktopChatAccess;`);
  forbidden(lib, 'the chat feature', `import type { PageReacts } from '@renderer/features/chat/application/reactions/page-reacts';\nexport type A = PageReacts;`);
  forbidden(lib, 'the chat worker', `import '@chat/application/engine/engine';`);
  allowed(lib, 'a renderer library', `import '@renderer/lib/trusted-worker';`);
  allowed(lib, 'a shared value', `import type { ReactionConfig } from '@shared/reaction-config';\nexport type A = ReactionConfig;`);
});

describe('renderer UI is an allowlist (presentation, app, web)', () => {
  const ui = 'src/renderer/features/chat/presentation/shell/ChatPanel.tsx';
  const app = 'src/renderer/app/App.tsx';
  const webUi = 'src/renderer/web/thread/BrowserThread.tsx';
  forbidden(ui, 'the main process by alias', `import type { ChatHost } from '@main/chat/chat-host';\nexport type A = ChatHost;`);
  forbidden(ui, 'the chat worker by alias', `import type { ChatEngine } from '@chat/application/engine/engine';\nexport type A = ChatEngine;`);
  forbidden(ui, 'the preload script by alias', `import '@preload/preload';`);
  forbidden(ui, 'the db worker by alias', `import '@db/runtime';`);
  forbidden(ui, 'the main process by a relative path', `import { x } from '../../../../../main/adapters/ipc/handlers/chat';\nexport const a = x;`);
  forbidden(ui, 'the chat worker by a relative path', `import { x } from '../../../../../chat/runtime';\nexport const a = x;`);
  forbidden(ui, 'an adapter by dynamic import', `export const load = () => import('@renderer/features/chat/adapters/desktop/desktop-chat-access');`);
  forbidden(ui, 'an adapter by relative dynamic import', `export const load = () => import('../../adapters/web/auth-api');`);
  forbidden(ui, 'the main process by dynamic import', `export const load = () => import('@main/startup');`);
  forbidden(ui, 'Node by dynamic import', `export const load = () => import('node:fs');`);
  forbidden(ui, 'a computed dynamic import', `export const load = (name: string) => import(name);`);
  forbidden(ui, 'an adapter by import type expression', `export type A = import('../../adapters/web/auth-api').WebAuthApi;`);
  forbidden(ui, 'an adapter by require', `export const a = require('../../adapters/web/auth-api');`);
  forbidden(ui, 'an adapter by re-export', `export { createWorkerChatApi } from '../../adapters/web/worker-api';`);
  forbidden(ui, 'an IPC schema', `import type { ChatStatus } from '@shared/ipc/channels/chat';\nexport type A = ChatStatus;`);
  forbidden(ui, 'an IPC schema by a relative path', `import type { ChatStatus } from '../../../../../shared/ipc/channels/chat';\nexport type A = ChatStatus;`);
  forbidden(ui, 'IPC errors', `import type { IpcResult } from '@shared/ipc/errors';\nexport type A = IpcResult<string>;`);
  forbidden(ui, 'the raw desktop API', `import type { DesktopApi } from '@shared/desktop-api';\nexport type A = DesktopApi;`);
  forbidden(ui, 'an IPC schema by dynamic import', `export const load = () => import('@shared/ipc/channels/chat');`);
  forbidden(ui, 'an IPC schema by import type expression', `export type A = import('@shared/ipc/channels/chat').ChatStatus;`);
  forbidden(app, 'an IPC schema', `import type { ChatStatus } from '@shared/ipc/channels/chat';\nexport type A = ChatStatus;`);
  forbidden(webUi, 'the raw desktop API', `import type { DesktopApi } from '@shared/desktop-api';\nexport type A = DesktopApi;`);
  allowed(ui, 'a chat type through the port', `import type { ChatStatus } from '@renderer/features/chat/ports/desktop-chat';\nexport type A = ChatStatus;`);
  allowed('src/renderer/features/chat/ports/desktop-chat.ts', 'an IPC schema inside a port', `import type { ChatStatus } from '@shared/ipc/channels/chat';\nexport type A = ChatStatus;`);
  forbidden(ui, 'a renderer path outside the allowlist', `import '@renderer/main';`);
  forbidden(ui, 'the observation module (the probe comes through the ports)', `import { createPageProbe } from '@renderer/observe/probe';\nexport const a = createPageProbe;`);
  forbidden(ui, 'the web page from the presentation layer', `import '@renderer/web/WebChat';`);
  forbidden(app, 'the main process', `import type { ChatHost } from '@main/chat/chat-host';\nexport type A = ChatHost;`);
  forbidden(app, 'an adapter by dynamic import', `export const load = () => import('../features/chat/adapters/desktop/desktop-chat-access');`);
  forbidden(webUi, 'the chat worker', `import type { ChatEngine } from '@chat/application/engine/engine';\nexport type A = ChatEngine;`);
  forbidden(webUi, 'the preload script', `import '@preload/preload';`);
  forbidden(webUi, 'an adapter by dynamic import', `export const load = () => import('../features/chat/adapters/web/worker-api');`);
  forbidden('src/renderer/web/main.tsx', 'the main process (the entry composes renderer code only)', `import '@main/startup';`);
  forbidden('src/renderer/main.tsx', 'the chat worker (the entry composes renderer code only)', `import '@chat/runtime';`);
  allowed('src/renderer/main.tsx', 'an adapter from the entry', `import { createDesktopChatAccess } from './features/chat/adapters/desktop/desktop-chat-access';\nexport const a = createDesktopChatAccess;`);
  allowed(ui, 'plain shared values', `import type { ChatViewSnapshot } from '@shared/domain/chat-view';\nexport type A = ChatViewSnapshot;`);
  allowed(ui, 'a renderer library by dynamic import', `export const load = () => import('@renderer/lib/trusted-worker');`);
  allowed(app, 'a port', `import type { DesktopRendererAccess } from '../features/chat/ports/desktop-access';\nexport type A = DesktopRendererAccess;`);
  allowed(webUi, 'a sibling presentation module', `import { x } from '../features/chat/presentation/shell/ChatShell';\nexport const a = x;`);
});

describe('every renderer library (src/renderer/lib)', () => {
  const lib = 'src/renderer/lib/perf.ts';
  const deep = 'src/renderer/lib/reaction-anim/core/renderer.ts';
  forbidden(lib, 'the app', `import { App } from '@renderer/app/App';\nexport const a = App;`);
  forbidden(lib, 'the web page', `import { WebChat } from '@renderer/web/WebChat';\nexport const a = WebChat;`);
  forbidden(lib, 'the chat feature', `import type { PageReacts } from '@renderer/features/chat/application/reactions/page-reacts';\nexport type A = PageReacts;`);
  forbidden(lib, 'the page entry', `import '@renderer/main';`);
  forbidden(deep, 'the observation probe', `import { createPageProbe } from '@renderer/observe/probe';\nexport const a = createPageProbe;`);
  forbidden(deep, 'the observation probe by dynamic import', `export const load = () => import('@renderer/observe/probe');`);
  forbidden(lib, 'chat code', `import '@chat/application/engine/engine';`);
  forbidden(lib, 'the main process', `import '@main/startup';`);
  forbidden(lib, 'the app by a relative path', `import { App } from '../app/App';\nexport const a = App;`);
  forbidden(lib, 'the chat feature by a relative path', `import { x } from '../features/chat/ports/desktop-access';\nexport const a = x;`);
  forbidden(deep, 'the chat feature by a relative path', `import { x } from '../../../features/chat/ports/desktop-access';\nexport const a = x;`);
  forbidden(deep, 'the web page by a relative path', `import { x } from '../../../web/WebChat';\nexport const a = x;`);
  forbidden(deep, 'the chat feature by dynamic import', `export const load = () => import('@renderer/features/chat/application/reactions/page-reacts');`);
  forbidden(deep, 'the app by relative dynamic import', `export const load = () => import('../../../app/App');`);
  forbidden(deep, 'the chat feature by import type expression', `export type A = import('@renderer/features/chat/application/reactions/page-reacts').PageReacts;`);
  forbidden(lib, 'Electron', `import { ipcRenderer } from 'electron';\nexport const a = ipcRenderer;`);
  forbidden(lib, 'Node by dynamic import', `export const load = () => import('node:fs');`);
  allowed(lib, 'a sibling library', `import { createReadyReporter } from './ready-reporter';\nexport const a = createReadyReporter;`);
  allowed(deep, 'a library by dynamic import', `export const load = () => import('@renderer/lib/trusted-worker');`);
  allowed(deep, 'an npm package by dynamic import', `export const load = () => import('lottie-web/build/player/lottie_light');`);
});

describe('renderer chat adapters never import the app or web UI', () => {
  const adapter = 'src/renderer/features/chat/adapters/desktop/desktop-chat-access.ts';
  forbidden(adapter, 'the app by alias', `import { App } from '@renderer/app/App';\nexport const a = App;`);
  forbidden(adapter, 'the web UI by alias', `import { WebChat } from '@renderer/web/WebChat';\nexport const a = WebChat;`);
  forbidden(adapter, 'the app by a relative path', `import { App } from '../../../../app/App';\nexport const a = App;`);
  forbidden(adapter, 'the web UI by a relative path', `import { WebChat } from '../../../../web/WebChat';\nexport const a = WebChat;`);
  forbidden('src/renderer/features/chat/adapters/page-observer.ts', 'the web UI by a relative path', `import { WebChat } from '../../../web/WebChat';\nexport const a = WebChat;`);
});

describe('ports hold types only', () => {
  const port = 'src/renderer/features/chat/ports/web-auth.ts';
  forbidden(port, 'an exported constant', `export const LIMIT = 3;`);
  forbidden(port, 'an exported function', `export function f(): number {\n  return 1;\n}`);
  forbidden(port, 'an exported arrow function', `export const f = (): number => 1;`);
  forbidden(port, 'an exported class', `export class C {}`);
  forbidden(port, 'an exported enum', `export enum E {\n  A,\n}`);
  forbidden(port, 'a default export', `export default 1;`);
  forbidden(port, 'a re-exported value', `export { createEngine } from '../application/access/browser-chat';`);
  forbidden(port, 'a star re-export', `export * from '../application/access/chat-access';`);
  forbidden(port, 'a local value export', `const x = 1;\nexport { x };`);
  forbidden(port, 'a top-level runtime statement', `console.log('side effect');`);
  forbidden(port, 'the main process', `import type { ChatHost } from '@main/chat/chat-host';\nexport type A = ChatHost;`);
  forbidden(port, 'the app UI', `import type { App } from '@renderer/app/App';\nexport type A = typeof App;`);
  allowed(port, 'an exported interface', `export interface WebAuth {\n  login(): Promise<void>;\n}`);
  allowed(port, 'an exported type alias', `export type Id = string;`);
  allowed(port, 'a type re-export', `export type { DesktopChatAccess } from '../application/access/chat-access';`);
  allowed(port, 'an inline type re-export', `export { type DesktopChatAccess } from '../application/access/chat-access';`);
  allowed(port, 'a type-only star re-export', `export type * from '../application/access/chat-access';`);
});

describe('plain shared values and schemas', () => {
  forbidden(PLAIN_SHARED, 'a schema library', `import type { z } from 'zod/mini';\nexport type A = typeof z;`);
  forbidden(PLAIN_SHARED, 'its own schema (the reverse direction)', `import type { WebChatSnapshot } from '../web-chat';\nexport type A = WebChatSnapshot;`);
  forbidden(PLAIN_SHARED, 'a dynamic import of its schema', `export type A = import('../web-chat').WebChatSnapshot;`);
  forbidden(PLAIN_SHARED, 'a re-export of a schema', `export type { WebChatSnapshot } from '../web-chat';`);
  forbidden('src/shared/domain/settings-domain.ts', 'an IPC schema', `import type { ChatStatus } from '../ipc/channels/chat';\nexport type A = ChatStatus;`);
  forbidden('src/shared/domain/chat-domain.ts', 'any import', `import type { ChatViewSnapshot } from './chat-view';\nexport type A = ChatViewSnapshot;`);
  allowed('src/shared/domain/settings-domain.ts', 'another plain module', `import type { ChatTarget } from './chat-session-domain';\nexport type A = ChatTarget;`);
  allowed(SCHEMA, 'a schema importing plain values', `import type { ChatViewSnapshot } from './domain/chat-view';\nexport type A = ChatViewSnapshot;`);
});


describe('path aliases preserve architecture boundaries', () => {
  allowed(CHAT_APPLICATION, 'aliased plain chat values', `import type { StoredMessage } from '@shared/domain/chat-domain'; export type A = StoredMessage;`);
  allowed(MAIN_APPLICATION, 'aliased settings values', `import type { SettingsValue } from '@shared/domain/settings-domain'; export type A = SettingsValue;`);
  allowed(RENDERER_APPLICATION, 'aliased view values', `import type { ChatViewSnapshot } from '@shared/domain/chat-view'; export type A = ChatViewSnapshot;`);
  allowed(PLAIN_SHARED, 'aliased plain values', `import type { StoredMessage } from '@shared/domain/chat-domain'; export type A = StoredMessage;`);
  forbidden(CHAT_APPLICATION, 'an aliased schema', `import type { WebChatSnapshot } from '@shared/web-chat'; export type A = WebChatSnapshot;`);
  forbidden(CHAT_APPLICATION, 'an aliased shared path escape', `import type { WebChatSnapshot } from '@shared/domain/../web-chat'; export type A = WebChatSnapshot;`);
  forbidden('src/chat/adapters/server/client.ts', 'an aliased chat composition root', `import '@chat/runtime';`);
  forbidden('src/chat/adapters/server/client.ts', 'an aliased database worker', `import '@db/runtime';`);
  forbidden('src/db/adapters/crypto/crypto.ts', 'an aliased db composition root', `import '@db/runtime';`);
  forbidden('src/main/adapters/lifecycle/disposables.ts', 'an aliased desktop composition root', `import '@main/compose/chat';`);
  forbidden('src/main/adapters/lifecycle/disposables.ts', 'an aliased preload', `import '@preload/preload';`);
  forbidden('src/renderer/features/chat/adapters/desktop/desktop-chat-access.ts', 'an aliased presentation module', `import '@renderer/features/chat/presentation/composer/useDraft';`);
  forbidden('src/renderer/features/chat/adapters/desktop/desktop-chat-access.ts', 'an aliased renderer entry', `import '@renderer/main';`);
  forbidden('src/shared/web-chat.ts', 'an aliased platform module from shared', `import '@platform/logger';`);
  forbidden('src/platform/logger.ts', 'an aliased chat module from platform', `import '@chat/application/engine/engine';`);
  allowed('src/chat/adapters/server/client.ts', 'an aliased chat application', `import '@chat/application/engine/engine';`);
  allowed('src/renderer/features/chat/adapters/desktop/desktop-chat-access.ts', 'an aliased renderer library', `import '@renderer/lib/trusted-worker';`);
});

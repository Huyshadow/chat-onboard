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
  it('has no boundary violation in any application folder, chat, db, desktop or renderer adapter folder or domain module', async () => {
    // This check runs first on purpose. The fixtures below lint other text at these same paths, and the linter can
    // keep the last text it saw for a path, so running it afterwards reported fixture imports as repository violations.
    const folders = ['src/chat/application', 'src/chat/adapters', 'src/db/adapters', 'src/main/application', 'src/main/adapters', 'src/renderer/features/chat/adapters', 'src/renderer/features/chat/application', 'src/renderer/features/chat/ports', 'src/renderer/features/chat/presentation', 'src/renderer/lib/reaction-anim', 'src/shared/domain'];
    const files = folders.flatMap((folder) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => /\.tsx?$/.test(name)).map((name) => `${folder}/${name}`));
    const results = await Promise.all(files.map(async (file) => (await eslint.lintText(readFileSync(file, 'utf8'), { filePath: file }))[0]!));
    const violations = results.flatMap((r) => r.messages.filter((m) => m.ruleId !== null && BOUNDARY_RULES.has(m.ruleId)).map((m) => `${r.filePath}: ${m.message}`));
    expect(violations).toEqual([]);
    expect(results.length).toBeGreaterThan(20);
  }, 30_000); // lints every adapter and application file; the 5 s default is too close on a loaded machine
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
  const webUi = 'src/renderer/web/BrowserThread.tsx';
  const port = 'src/renderer/features/chat/ports/desktop-access.ts';
  const lib = 'src/renderer/lib/reaction-anim/core/renderer.ts';
  forbidden(ui, 'an adapter', `import { createDesktopChatAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';\nexport const a = createDesktopChatAccess;`);
  forbidden(ui, 'a type-only adapter import', `import type { WebAuthApi } from '../../adapters/web/auth-api';\nexport type A = WebAuthApi;`);
  forbidden(webUi, 'an adapter from the browser page', `import { reactStillUrls } from '../features/chat/adapters/web/react-still-urls';\nexport const a = reactStillUrls;`);
  allowed(ui, 'a port', `import type { DesktopRendererAccess } from '@renderer/features/chat/ports/desktop-access';\nexport type A = DesktopRendererAccess;`);
  allowed(ui, 'the reaction animation library', `import type { ReactionRenderer } from '@renderer/lib/reaction-anim/core/renderer';\nexport type A = ReactionRenderer;`);
  allowed('src/renderer/web/main.tsx', 'an adapter from the composition root', `import { reactStillUrls } from '../features/chat/adapters/web/react-still-urls';\nexport const a = reactStillUrls;`);
  forbidden(port, 'an adapter', `import type { WebChatApi } from '../adapters/web/worker-api';\nexport type A = WebChatApi;`);
  forbidden(port, 'the presentation layer', `import type { ChatPanelProps } from '../presentation/shell/ChatPanel';\nexport type A = ChatPanelProps;`);
  forbidden(port, 'React', `import type { ReactNode } from 'react';\nexport type A = ReactNode;`);
  allowed(port, 'an application port', `import type { DesktopChatAccess } from '../application/access/chat-access';\nexport type A = DesktopChatAccess;`);
  forbidden(lib, 'the chat feature', `import type { PageReacts } from '@renderer/features/chat/application/reactions/page-reacts';\nexport type A = PageReacts;`);
  forbidden(lib, 'the chat worker', `import '@chat/application/engine/engine';`);
  allowed(lib, 'a renderer library', `import '@renderer/lib/trusted-worker';`);
  allowed(lib, 'a shared value', `import type { ReactionConfig } from '@shared/reaction-config';\nexport type A = ReactionConfig;`);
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

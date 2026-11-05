import { app, ipcMain, webContents, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { appGetInfo, type AppInfo } from '../../shared/ipc/channels/app';
import type { Logger } from '../../platform/logger';
import type { RouterDeps } from '../../platform/router';
import { createBroadcaster, createFocusedSender } from '../adapters/ipc/broadcast';
import { makeAppGetInfoHandler } from '../adapters/ipc/handlers/app';
import { registerAll, type HandlerMap } from '../adapters/ipc/register-all';
import { isTrustedSender, senderInfoFromEvent } from '../adapters/security/sender';
import type { WindowTracker } from '../adapters/windows/window-tracker';

export interface IpcDeps {
  log: Logger;
  origins: readonly string[];
  windows: WindowTracker<BrowserWindow>;
}

export function composeIpc({ log, origins, windows }: IpcDeps) {
  const validate = !app.isPackaged;
  const routerDeps: RouterDeps<IpcMainInvokeEvent> = {
    logger: log,
    validateResponses: validate,
    senderIdOf: (event) => event.sender.id,
    isTrustedSender: (event, rule) => {
      switch (rule) {
        case 'main-window':
          return isTrustedSender(senderInfoFromEvent(event), windows.trusted, origins);
      }
    },
  };
  const info: AppInfo = {
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform as AppInfo['platform'],
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
  };
  return {
    broadcast: createBroadcaster({
      targets: () => [...windows.trusted].flatMap((id) => webContents.fromId(id) ?? []),
      validate,
      log,
    }),
    // Menu commands go to the window the user is looking at, not to every window.
    sendToFocused: createFocusedSender({ current: () => windows.current(), isTrusted: (id) => windows.trusted.has(id), validate, log }),
    handlers: { [appGetInfo.name]: makeAppGetInfoHandler(info) },
    register: (handlers: HandlerMap) => registerAll(ipcMain, handlers, routerDeps),
  };
}

export type Broadcast = ReturnType<typeof composeIpc>['broadcast'];

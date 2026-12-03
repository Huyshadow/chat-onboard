import { stat } from 'node:fs/promises';
import { app, net, protocol, session } from 'electron';
import type { Logger } from '@platform/logger';
import { APP_SCHEME_PRIVILEGES, registerAppProtocol } from '../adapters/security/app-protocol';
import { applyCspHeader, buildCsp } from '../adapters/security/csp';
import { applyDownloadPolicy } from '../adapters/security/downloads';
import { MEDIA_SCHEME_PRIVILEGES } from '../adapters/media/media-protocol';
import { applyNavigationPolicy } from '../adapters/security/navigation';
import { openExternalChecked } from '../adapters/security/open-external';
import { originOf, trustedOrigins } from '../adapters/security/origins';
import { applyPermissionPolicy } from '../adapters/security/permissions';
import { observeFromEnv } from '@shared/observe/event';
import { observeOriginOf } from '@shared/observe/sink';

export interface SecurityDeps {
  log: Logger;
  devServerUrl: string | undefined;
  rendererDir: string;
}

export function registerSchemes(): void {
  protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES, MEDIA_SCHEME_PRIVILEGES]);
}

export function composeSecurity({ log, devServerUrl, rendererDir }: SecurityDeps): { origins: readonly string[] } {
  const origins = trustedOrigins(devServerUrl);
  // Test harness only, never in a packaged build: with CHAT_OBSERVE=1 the page may post its events to the local collector (and nowhere else).
  const csp = buildCsp({ devServerUrl, observeOrigin: observeOriginOf(observeFromEnv(process.env, app.isPackaged)) });
  app.on('web-contents-created', (_event, contents) => {
    applyNavigationPolicy(contents, { origins, openLink: (url) => openExternalChecked(url, log), log });
  });
  applyPermissionPolicy(session.defaultSession, log);
  applyDownloadPolicy(session.defaultSession, log);

  if (devServerUrl) {
    applyCspHeader(session.defaultSession, csp, [`${originOf(devServerUrl)}/*`]);
  } else {
    registerAppProtocol({
      protocol,
      fetchFile: (fileUrl) => net.fetch(fileUrl),
      isFile: async (filePath) => (await stat(filePath)).isFile(),
      rootDir: rendererDir,
      csp,
      log,
    });
  }
  return { origins };
}

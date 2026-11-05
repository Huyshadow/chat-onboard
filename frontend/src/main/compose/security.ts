import { stat } from 'node:fs/promises';
import { app, net, protocol, session } from 'electron';
import type { Logger } from '../../platform/logger';
import { APP_SCHEME_PRIVILEGES, registerAppProtocol } from '../security/app-protocol';
import { applyCspHeader, buildCsp } from '../security/csp';
import { applyDownloadPolicy } from '../security/downloads';
import { MEDIA_SCHEME_PRIVILEGES } from '../adapters/media/media-protocol';
import { applyNavigationPolicy } from '../security/navigation';
import { openExternalChecked } from '../security/open-external';
import { originOf, trustedOrigins } from '../security/origins';
import { applyPermissionPolicy } from '../security/permissions';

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
  const csp = buildCsp({ devServerUrl });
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

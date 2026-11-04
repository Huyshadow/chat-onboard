import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { EVENTS } from '../shared/ipc/channel-names';
import { createPortClient } from '../shared/ipc/port-client';
import { createDalProxy, type ProxyEnd } from '../shared/migration/dal-proxy';
import { runMigration } from '../shared/migration/migrator';

type Port = IpcRendererEvent['ports'][number];

const unavailable = { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding' };

// Chromium fires 'close' on a MessagePort whose peer went away; the DOM lib types do not list it.
function withClose(port: Port): ProxyEnd {
  return {
    postMessage: (m) => port.postMessage(m),
    addEventListener: (type, l) => port.addEventListener(type, (e: { data: unknown }) => l({ data: e.data })),
    start: () => port.start(),
    close: () => port.close(),
    onClose: (l) => port.addEventListener('close', () => l()),
  };
}

let proxy: ReturnType<typeof createDalProxy> | null = null;
let started = false;

ipcRenderer.on(EVENTS.sqlitePorts, (e) => {
  const ports = e.ports;
  const closeAll = () => ports.forEach((p) => p.close());
  if (started || ports.length !== 3) {
    console.warn('sqlite.ports_rejected', ports.length);
    closeAll();
    return;
  }
  started = true;
  const [legacyPort, migratePort, readPort] = ports as [Port, Port, Port];
  const requestPort = async () => false;
  const legacy = createPortClient({ requestPort, unavailable });
  const dal = createPortClient({ requestPort, unavailable });
  legacy.attach(legacyPort);
  dal.attach(migratePort);
  const served = createDalProxy({ upstream: withClose(readPort) });
  proxy = served;
  runMigration({ legacy, dal }).then(
    (result) => console.info('sqlite.migrated', result.state, result.messages, result.skipped),
    (err: unknown) => {
      console.error('sqlite.migration_failed', err instanceof Error ? err.name : 'error');
      served.close();
      legacy.close();
      dal.close();
      closeAll();
    },
  );
});

ipcRenderer.on(EVENTS.sqliteProxyPort, (e) => {
  const port = e.ports[0];
  if (proxy && port) proxy.serve(withClose(port));
  else port?.close();
});

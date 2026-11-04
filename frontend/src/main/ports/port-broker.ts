import { EVENTS } from '../../shared/ipc/channel-names';
import type { Logger } from '../../platform/logger';

interface ClosablePort {
  close(): void;
}

export interface PortTarget<P extends ClosablePort = ClosablePort> {
  isDestroyed(): boolean;
  postMessage(channel: string, message: unknown, transfer?: P[]): void;
}

export interface HostEndpoint {
  attachPort(port: unknown, role: string, portId: string, peerId: number): boolean;
  onLink(listener: (up: boolean) => void): () => void;
}

export type WindowLink = 'chatPort' | 'dalPort';
type HostName = 'chat' | 'db';

export interface PortBrokerOptions<P extends ClosablePort> {
  newChannel(): { port1: P; port2: P };
  window(webContentsId: number): PortTarget<P> | null;
  hosts: Record<HostName, HostEndpoint>;
  /** Trusted current identity/device; null prevents attaching a previous target during configuration. */
  dalSession?: () => string | null;
  /** While non-null, window reads go through that (hidden) window instead of straight to the database;
   * a null webContentsId means the window is between restarts, and the request waits for retargetDal(). */
  dalTarget?: () => { webContentsId: number | null } | null;
  /** Looks the dalTarget window up; it is never a trusted window, so `window` would not find it. */
  dalWindow?: (webContentsId: number) => PortTarget<P> | null;
  log: Logger;
  newId?: () => string;
}

export interface PortBroker {
  /** The window asked: broker now when the host is up, and again whenever it comes up.
   * A window that is no longer a target (closed, or no longer trusted) is dropped the next time it is looked up. */
  openWindowLink(link: WindowLink, webContentsId: number): boolean;
  /** The chat process lost its port into the DB while both are still running: broker a fresh one. */
  relinkHosts(): void;
  /** The dalTarget changed (the migration ended): broker every window that wants a dalPort again. */
  retargetDal(): void;
}

const WINDOW_LINKS: Record<WindowLink, { event: string; host: HostName; role: string }> = {
  chatPort: { event: EVENTS.chatPort, host: 'chat', role: 'renderer' },
  dalPort: { event: EVENTS.dalPort, host: 'db', role: 'window' },
};

const CHAT_DAL = { chatRole: 'dal', dbRole: 'chat' } as const;

// Main hands out one MessageChannelMain per link and then stays out of the data path. The table above is
// the one decision only main makes: which pairs of endpoints may be joined.
export function createPortBroker<P extends ClosablePort>(opts: PortBrokerOptions<P>): PortBroker {
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const wanted: Record<WindowLink, Set<number>> = { chatPort: new Set(), dalPort: new Set() };
  const up: Record<HostName, boolean> = { chat: false, db: false };
  let hostsLinked = false;

  function live(link: WindowLink, id: number): PortTarget<P> | null {
    const t = opts.window(id);
    if (!t || t.isDestroyed()) {
      wanted[link].delete(id);
      return null;
    }
    return t;
  }

  function attach(host: HostName, port: P, role: string, portId: string, peerId: number, fields: Record<string, string | number>): boolean {
    try {
      return opts.hosts[host].attachPort(port, role, portId, peerId);
    } catch (err) {
      opts.log.warn('port.send_failed', { ...fields, portId, err });
      return false;
    }
  }

  function connectViaWindow(id: number, t: PortTarget<P>, via: { webContentsId: number | null }, session: string | undefined): boolean {
    if (via.webContentsId === null) return false;
    const proxy = (opts.dalWindow ?? opts.window)(via.webContentsId);
    if (!proxy || proxy.isDestroyed()) return false;
    const { port1, port2 } = opts.newChannel();
    const portId = newId();
    const fields = { link: 'dalPort', webContentsId: id, portId };
    try {
      proxy.postMessage(EVENTS.sqliteProxyPort, { portId }, [port2]);
    } catch (err) {
      port1.close();
      port2.close();
      opts.log.warn('port.send_failed', { ...fields, err });
      return false;
    }
    try {
      t.postMessage(EVENTS.dalPort, { portId, session }, [port1]);
    } catch (err) {
      port1.close();
      opts.log.warn('port.send_failed', { ...fields, err });
      return false;
    }
    opts.log.info('port.brokered', { ...fields, target: 'sqliteWindow' });
    return true;
  }

  function connect(link: WindowLink, id: number): boolean {
    const t = live(link, id);
    if (!t) return false;
    const session = link === 'dalPort' ? opts.dalSession?.() : undefined;
    if (session === null) return false;
    if (link === 'dalPort') {
      const via = opts.dalTarget?.();
      if (via) return connectViaWindow(id, t, via, session);
    }
    const def = WINDOW_LINKS[link];
    const { port1, port2 } = opts.newChannel();
    const portId = newId();
    if (!attach(def.host, port2, def.role, portId, id, { link, webContentsId: id })) {
      port1.close();
      port2.close();
      return false;
    }
    try {
      t.postMessage(def.event, { portId, ...(session !== undefined && { session }) }, [port1]);
    } catch (err) {
      // port2 is already the host's; closing this end is how it learns the page will never call.
      port1.close();
      opts.log.warn('port.send_failed', { link, webContentsId: id, portId, err });
      return false;
    }
    opts.log.info('port.brokered', { link, webContentsId: id, portId, ...(link === 'dalPort' ? { target: 'db' } : {}) });
    return true;
  }

  function connectHosts(): void {
    const { port1, port2 } = opts.newChannel();
    const portId = newId();
    const fields = { link: 'chatDal' };
    if (!attach('chat', port1, CHAT_DAL.chatRole, portId, 0, fields)) {
      port1.close();
      port2.close();
      opts.log.warn('port.send_failed', { ...fields, portId });
      return;
    }
    // port1 is the chat host's now; closing only port2 is how it learns the DB side will never answer.
    if (!attach('db', port2, CHAT_DAL.dbRole, portId, 0, fields)) {
      port2.close();
      opts.log.warn('port.send_failed', { ...fields, portId });
      return;
    }
    hostsLinked = true;
    opts.log.info('port.brokered', { link: 'chatDal', portId });
  }

  function onHostLink(host: HostName, isUp: boolean): void {
    up[host] = isUp;
    if (!isUp) hostsLinked = false;
    for (const link of Object.keys(WINDOW_LINKS) as WindowLink[]) {
      const def = WINDOW_LINKS[link];
      if (def.host !== host) continue;
      for (const id of [...wanted[link]]) {
        if (isUp) {
          connect(link, id);
          continue;
        }
        try {
          live(link, id)?.postMessage(def.event, null, []);
        } catch (err) {
          opts.log.warn('port.send_failed', { link, webContentsId: id, err });
        }
      }
    }
    if (up.chat && up.db && !hostsLinked) connectHosts();
  }

  opts.hosts.chat.onLink((isUp) => onHostLink('chat', isUp));
  opts.hosts.db.onLink((isUp) => onHostLink('db', isUp));

  return {
    openWindowLink(link, id) {
      wanted[link].add(id);
      return connect(link, id);
    },
    relinkHosts() {
      if (up.chat && up.db) connectHosts();
    },
    retargetDal() {
      for (const id of [...wanted.dalPort]) connect('dalPort', id);
    },
  };
}

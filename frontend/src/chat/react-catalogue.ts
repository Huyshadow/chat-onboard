import type { ReactCount } from '../shared/domain/chat-domain';
import type { Engine } from './adapters/server/engine';
import type { ReactCatalogue } from './application/react-catalogue';
import type { Update } from './application/inbound-queue';

export interface ReactCatalogueWiring {
  /** Puts the catalogue on the connection: the delta since the stored cursor (GET /reacts) on every connect. */
  attach(engine: Engine): Engine;
  /** Every react key an inbound page shows (a `react` update, or a message update with reactions): unknown → lookup. */
  updates(updates: readonly Update[]): void;
  /** Every react key of a history page's rows. */
  rows(rows: readonly { reactions?: readonly ReactCount[] }[]): void;
}

/**
 * The v1 react catalogue sits beside the chat engine (spec §6.5): synced over HTTP on every connect, and asked about
 * every react key a message uses, so an unknown (someone else's custom) react is looked up and downloaded, with a
 * placeholder until it is on disk. No socket frame is involved. (Taps and reaction state are not here: the Page's sender
 * lane sends REACT batches and the engine applies `react` updates.)
 */
export function wireReactCatalogue(deps: {
  catalogue: ReactCatalogue;
  log: { warn(event: string, fields?: object): void };
}): ReactCatalogueWiring {
  const { catalogue } = deps;
  const need = (rows: readonly { reactKey: string }[]) => { for (const r of rows) catalogue.need(r.reactKey); };
  // Loaded in the background: a slow or restarting DB must not hold the session's start.
  void catalogue.load().catch(() => undefined);
  return {
    attach(chat) {
      const { onConnected } = chat;
      chat.onConnected = (hello) => {
        onConnected(hello);
        void catalogue.sync().catch((err: unknown) => deps.log.warn('chat.reacts_sync_failed', { error: String(err) }));
      };
      return chat;
    },
    updates(updates) {
      for (const u of updates) {
        if (u.kind === 'react' && u.react) need(u.react.rows);
        else if (u.kind === 'message' && u.message?.reactions) need(u.message.reactions);
      }
    },
    rows(rows) {
      for (const m of rows) if (m.reactions) need(m.reactions);
    },
  };
}

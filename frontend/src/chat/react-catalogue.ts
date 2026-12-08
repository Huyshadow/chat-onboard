import type { Engine } from './adapters/server/engine';
import type { ReactCatalogue } from './application/reactions/react-catalogue';

export interface ReactCatalogueWiring {
  /** Puts the catalogue on the connection: the delta since the stored cursor (GET /reacts) on every connect. */
  attach(engine: Engine): Engine;
}

/**
 * The v1 react catalogue sits beside the chat engine (spec §6.5): synced over HTTP on every connect, and asked about
 * every react key a message uses, so an unknown (someone else's custom) react is looked up and downloaded, with a
 * placeholder until it is on disk. No socket frame is involved. (Taps and reaction state are not here: the Page's sender
 * lane sends REACT batches and the receiver folds the react log; the emojis a log page names are asked about as it is applied.)
 */
export function wireReactCatalogue(deps: {
  catalogue: ReactCatalogue;
  log: { warn(event: string, fields?: object): void };
}): ReactCatalogueWiring {
  const { catalogue } = deps;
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
  };
}

import type { ReactionCache } from './application/reaction-cache';
import type { ReactRecord } from '../shared/domain/chat-domain';
import type { Engine } from './adapters/server/engine';
import { FrameType } from './adapters/server/frame';

export interface ReactCatalogueDeps {
  /** The chat client's send; false while there is no socket. */
  send(type: FrameType, payload: unknown): boolean;
  /** The session's store; the catalogue is kept (and the picker fed) only when it also implements the react cache. */
  cache: unknown;
  log: { warn(event: string, fields?: object): void };
  /** The server's react catalogue was saved; gets the whole stored catalogue, ordered by id. */
  onReacts?(rows: ReactRecord[]): void;
}

export interface ReactCatalogue {
  /** Puts the catalogue in front of the chat engine on the socket: REACTS_RESULT to it, the rest to the chat engine. */
  attach(engine: Engine): Engine;
}

function keepsReacts(x: unknown): x is Pick<ReactionCache, 'upsertReacts' | 'reacts'> {
  return typeof x === 'object' && x !== null && 'upsertReacts' in x && 'reacts' in x;
}

/**
 * The published react catalogue (REACTS / REACTS_RESULT): asked for on every connect, kept in the store for the picker
 * and for drawing reacts. The chat engine never sees the frame. (Taps and reaction state are not here: the Page's sender
 * lane sends REACT batches and the engine applies `react` updates, spec §6.5.)
 */
export function createReactCatalogue(deps: ReactCatalogueDeps): ReactCatalogue {
  const catalogue = keepsReacts(deps.cache) ? deps.cache : null;
  return {
    attach(chat) {
      const { handle, onConnected } = chat;
      chat.handle = (...frame) => {
        if (frame[0] === FrameType.ReactsResult) {
          const rows = (frame[1].reacts ?? []).map((r) => ({
            reactId: r.react_id, reactKey: r.react_key, renderer: r.renderer, staticPath: r.static_path, animationPath: r.animation_path ?? null, sha256: r.sha256,
          }));
          catalogue?.upsertReacts(rows)
            .then(async () => deps.onReacts?.(await catalogue.reacts()))
            .catch((err: unknown) => deps.log.warn('chat.reacts_save_failed', { error: String(err) }));
          return;
        }
        handle(...frame);
      };
      chat.onConnected = (hello) => {
        onConnected(hello);
        // The react catalogue: asked for on every connect, kept for the picker and for drawing reacts.
        if (catalogue) deps.send(FrameType.Reacts, {});
      };
      return chat;
    },
  };
}

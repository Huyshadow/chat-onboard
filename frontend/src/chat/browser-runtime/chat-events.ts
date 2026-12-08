import { writtenReacts } from '../react-written';
import type { FromChat } from '../adapters/port/port-protocol';
import type { RuntimeContext } from './context';
import type { Holding } from './holding';
import { changed } from './deltas';
import { postReceipts } from './posts';

export function onChat(rt: RuntimeContext, h: Holding, message: FromChat) {
  if (h.closing) return;
  if (message.type === 'changed') {
    changed(rt, h, message.convId);
  } else if (message.type === 'engineReady') {
    rt.post({ type: 'engineReady', last: message.last, serverOffset: message.serverOffset, unsent: message.unsent });
  } else if (message.type === 'sendState') {
    rt.post({ type: 'sendState', convId: message.convId, pending: message.pending, sendState: message.sendState, ...(message.retryAfterMs !== undefined && { retryAfterMs: message.retryAfterMs }) });
  } else if (message.type === 'uploadProgress') {
    rt.post({ type: 'progress', clientMsgId: message.clientMsgId, done: message.done, total: message.total });
  } else if (message.type === 'reactEvent') {
    // v1/4: the Page's lane hears it. Newer reactions in the store (a pull's, or my own REACT's ACK: the source does not matter)
    // mark their messages for the delta that follows the engine's `changed`: they are older than the page's head.
    for (const w of writtenReacts(message.event)) {
      const set = h.reactDirty.get(w.conv) ?? new Set<number>();
      set.add(w.serverId);
      h.reactDirty.set(w.conv, set);
    }
    rt.post({ type: 'reactEvent', event: message.event });
  } else if (message.type === 'status') {
    if (message.state === 'unavailable') rt.status('error', { message: 'Chat storage is unavailable.' });
    // G10: rows already saved stay on screen; nothing new can be saved.
    else if (message.state === 'storage_full') rt.status('error', { message: 'Storage full. New messages cannot be saved on this device.' });
    else if (message.state === 'sync_failed') rt.status('error', { message: 'Chat could not catch up with the server. Sign out and in again.' });
    else {
      h.conn = { state: message.state, node: message.node };
      rt.status(message.state, { node: message.node });
      // Shown before the session was online: nothing has asked for its receipts yet.
      if (message.state === 'online') postReceipts(rt, h);
    }
  }
}

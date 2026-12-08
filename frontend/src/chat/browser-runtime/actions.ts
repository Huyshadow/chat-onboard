import { MAX_REACT_BYTES } from '@shared/domain/chat-domain';
import { MAX_REACT_STILL_BYTES } from '@shared/limits';
import { MAX_UPLOAD_BYTES, mimeForName } from '@shared/media';
import type { ToWorker } from '@shared/web-worker-protocol';
import { SessionFailure } from '@chat/application/session/session';
import { hashBlob } from '../adapters/media/blob-chunks';
import { isPngHead, sniffReact, stillPathOf } from '@chat/application/reactions/react-uploads';
import type { RuntimeContext } from './context';
import { refusal } from './views';

export async function runAction(rt: RuntimeContext, msg: Extract<ToWorker, { type: 'action' }>) {
  const reply = (ok: boolean, error?: string) => rt.post({ type: 'reply', id: msg.id, ok, ...(error !== undefined && { error }) });
  const h = rt.state.holding;
  const application = h?.application;
  if (!h || !application) {
    reply(false, rt.state.identity ? 'Chat is open in another tab.' : 'Not signed in.');
    return;
  }
  const { action } = msg;
  try {
    if (action.type === 'send') {
      const body = action.body.trim();
      if (!body) { reply(false, 'Message is empty.'); return; }
      await application.execute({ op: 'send', convId: action.convId, body, clientMsgId: action.clientMsgId, ts: action.ts, ...(action.held && { held: true }) });
      reply(true);
    } else if (action.type === 'sendFile') {
      // The page refuses these first; this is the second line.
      const { file } = action;
      if (file.size === 0) { reply(false, 'E_ATTACHMENT_UNREADABLE'); return; }
      if (file.size > MAX_UPLOAD_BYTES) { reply(false, 'E_ATTACHMENT_TOO_LARGE'); return; }
      const source = h.sources.register(file);
      await application.execute({
        op: 'attach', convId: action.convId, body: action.body.trim(), clientMsgId: action.clientMsgId, ts: action.ts,
        file: { source, name: file.name, size: file.size, mime: mimeForName(file.name) },
      });
      reply(true);
    } else if (action.type === 'reactBatch') {
      // Relayed as it is. A batch the socket could not take is not an error: the Page's lane resends the same ids.
      await application.execute({ op: 'reactBatch', convId: action.convId, ops: action.ops });
      reply(true);
    } else if (action.type === 'reactView') {
      await application.execute({ op: 'reactView', active: action.active, open: action.open, visible: action.visible });
      reply(true);
    } else if (action.type === 'reactPull') {
      await application.execute({ op: 'reactPull' });
      reply(true);
    } else if (action.type === 'markReactionPlayed') {
      const result = await application.execute({ op: 'markReactionPlayed', convId: action.convId, seq: action.seq, rev: action.rev });
      if ('played' in result && result.played) reply(true);
      else reply(false, 'Reactions are not available.');
    } else if (action.type === 'reactUpload') {
      const lane = h.resources?.reactUploads;
      const blobs = h.store;
      if (!lane || !blobs) { reply(false, 'Custom reacts are not available.'); return; }
      const { file, name, still, replacesKey } = action;
      let head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
      const kind = sniffReact(head);
      if (kind !== null && (!still || still.size > MAX_REACT_STILL_BYTES ||
        !isPngHead(new Uint8Array(await still.slice(0, 16).arrayBuffer())))) {
        head = new Uint8Array(0);
      }
      const metadata = { name, size: file.size, head, ...(replacesKey && { replacesKey }) };
      if (file.size > MAX_REACT_BYTES || sniffReact(head) === null) {
        await lane.add({ ...metadata, filePath: null, sha256: await hashBlob(new Blob()) });
      } else {
        const key = `react-${crypto.randomUUID()}`;
        const sha256 = await hashBlob(file);
        try {
          await blobs.putReactBlob(key, file);
          if (still) await blobs.putReactBlob(stillPathOf(key), still);
          await lane.add({ ...metadata, filePath: key, sha256 });
        } catch (err) {
          await blobs.deleteReactBlobs([key, stillPathOf(key)]).catch(() => undefined);
          throw err;
        }
      }
      reply(true);
    } else if (action.type === 'reactDismiss') {
      await h.resources?.reactUploads?.dismiss(action.uploadId);
      reply(true);
    } else if (action.type === 'reactDelete') {
      const lane = h.resources?.reactUploads;
      if (!lane) { reply(false, 'Custom reacts are not available.'); return; }
      await lane.deleteReact(action.reactKey);
      await h.resources?.reactCatalogue?.sync().catch(() => undefined);
      reply(true);
    } else if (action.type === 'retry') {
      const result = await application.execute({ op: 'retry', clientMsgId: action.clientMsgId });
      if ('retried' in result && result.retried) reply(true);
      else reply(false, 'Nothing to retry.');
    } else if (action.type === 'discard') {
      const result = await application.execute({ op: 'discard', clientMsgId: action.clientMsgId });
      if ('discarded' in result && result.discarded) reply(true);
      else reply(false, 'Nothing to discard.');
    } else {
      reply(false, 'Use attach and signOut instead.');
    }
  } catch (err) {
    if (err instanceof SessionFailure) reply(false, refusal(err));
    else { rt.log.error('chat.request_failed', { err }); reply(false, 'Chat request failed.'); }
  }
}

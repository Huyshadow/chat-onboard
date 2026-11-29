// The KR1 browser seam (harness spec, section 5): with window.__REACTION_E2E__ set by the test, the page runs the
// shipped react engine against the harness's spec server (a WebSocket bridge) and exposes it as
// window.__reactionHarness. Its writes go through to the real IndexedDB store, as the app's do, so the KR5 row
// ("DAL writes cause no long task") measures real transactions. Loaded only when the bootstrap is present: a normal
// page never downloads it.
import type { StoredMessage } from '@shared/domain/chat-domain';
import { createLogger } from '@platform/logger';
import { realScheduler } from '@platform/scheduler';
import { createBlobSourceRegistry } from '../adapters/storage/blob-source-registry';
import { openIndexedDbStore } from '../adapters/storage/indexeddb-store';
import type { E2EBootstrap, ReactionHarnessClient, ServerEvent, ServerFrame, WireOp } from '../application/frame-contract';
import { createFrameStore } from '../application/frame-store';
import { createFrameEngine, type EventsReply, type FrameServer } from '../application/frames';
import { writeThrough } from '../frames-wiring';

declare global {
  interface Window {
    __REACTION_E2E__?: E2EBootstrap;
    __reactionHarness?: ReactionHarnessClient;
  }
}

// "love@1" -> "love": the spec server's catalogue ids name their key before the version.
const keyOfId = (id: string): string => (id.includes('@') ? id.slice(0, id.indexOf('@')) : id);

export async function startReactionHarness(boot: E2EBootstrap): Promise<void> {
  const log = createLogger([]);
  // The store keys conversations by number; the bridge names them ("conv-1"). The engine sees "1", "2", ...
  const local = new Map(boot.conversations.map((c, i) => [c, String(i + 1)]));
  const remote = new Map(boot.conversations.map((c, i) => [String(i + 1), c]));
  const toLocal = (c: string) => local.get(c) ?? c;
  const toRemote = (c: string) => remote.get(c) ?? c;

  const durable = await openIndexedDbStore({
    idb: indexedDB, keyRange: IDBKeyRange, dbName: `reaction-e2e-${boot.userId}-${boot.deviceId}`, sources: createBlobSourceRegistry(), log,
  });
  // A message the catch-up reveals is stored (an empty placeholder, as the harness has no bodies), so the durable
  // react writes land on stored messages, as the app's do.
  const stored = new Set<string>();
  let batchId = 0;
  function storeMessages(events: ServerEvent[]) {
    const byConv = new Map<number, StoredMessage[]>();
    for (const e of events) {
      if (e.kind !== 'message_created' || stored.has(`${e.conversation_id}:${e.message_seq}`)) continue;
      stored.add(`${e.conversation_id}:${e.message_seq}`);
      const convId = Number(toLocal(e.conversation_id));
      const list = byConv.get(convId) ?? [];
      list.push({ convId, serverId: Number(e.message_seq), serverMsgId: e.op_id, sender: e.actor_user_id, body: '', ts: Date.now() });
      byConv.set(convId, list);
    }
    for (const [convId, messages] of byConv) {
      batchId += 1;
      const top = Math.max(...messages.map((m) => m.serverId));
      void durable.append({ batchId, generation: 1, observedConversationRevision: batchId, convId, messages, proposed: { cursor: top, lastSeq: top, readSeq: 0 } });
    }
  }
  const localEvent = (e: ServerEvent): ServerEvent => ({ ...e, conversation_id: toLocal(e.conversation_id) });

  let socket: WebSocket | null = null;
  let reqId = 0;
  const fetches = new Map<string, (r: EventsReply) => void>();
  const server: FrameServer = {
    connect(actor, onFrame, onClose) {
      const url = new URL(boot.serverUrl);
      url.searchParams.set('user', actor.userId);
      url.searchParams.set('device', actor.deviceId);
      const ws = new WebSocket(url);
      socket = ws;
      const outbox: string[] = [];
      ws.onopen = () => { for (const m of outbox.splice(0)) ws.send(m); };
      ws.onmessage = (m) => {
        const f = JSON.parse(String(m.data)) as ServerFrame | { type: string; req_id: string; events?: ServerEvent[]; high_water?: string };
        if (f.type === 'FETCH_EVENTS_OK' || f.type === 'FETCH_FAILED') {
          const r = f as { type: string; req_id: string; events?: ServerEvent[]; high_water?: string };
          const cb = fetches.get(r.req_id);
          fetches.delete(r.req_id);
          if (r.type === 'FETCH_FAILED') cb?.({ ok: false });
          else {
            storeMessages(r.events ?? []);
            cb?.({ ok: true, events: (r.events ?? []).map(localEvent), highWater: Number(r.high_water) });
          }
          return;
        }
        const frame = f as ServerFrame;
        if (frame.type === 'EVENT') {
          storeMessages([frame]);
          onFrame(localEvent(frame));
        } else if (frame.type === 'ACK') onFrame({ ...frame, conversation_id: toLocal(frame.conversation_id) });
        else onFrame(frame);
      };
      ws.onclose = () => {
        if (socket !== ws) return;
        socket = null;
        for (const cb of fetches.values()) cb({ ok: false });
        fetches.clear();
        onClose();
      };
      const send = (m: unknown) => {
        const text = JSON.stringify(m);
        if (ws.readyState === WebSocket.OPEN) ws.send(text);
        else if (ws.readyState === WebSocket.CONNECTING) outbox.push(text);
      };
      return {
        send: (op: WireOp) => send({ ...op, conversation_id: toRemote(op.conversation_id) }),
        close() {
          if (socket === ws) socket = null;
          ws.close();
        },
      };
    },
    fetchEvents(_actor, req, cb) {
      if (!socket) {
        cb({ ok: false });
        return;
      }
      reqId += 1;
      const id = `r${reqId}`;
      fetches.set(id, cb);
      const text = JSON.stringify({
        type: 'FETCH_EVENTS', req_id: id, conversation_id: toRemote(req.convId), after: String(req.after), through: String(req.through), limit: req.limit,
      });
      if (socket.readyState === WebSocket.OPEN) socket.send(text);
      else socket.addEventListener('open', () => socket?.send(text), { once: true });
    },
  };

  const engine = createFrameEngine({
    actor: { userId: boot.userId, deviceId: boot.deviceId },
    server,
    // v10: the IndexedDB store no longer keeps MR-1 event cursors or changes; this seam goes with the op engine (v1/4 Task 6).
    store: createFrameStore(),
    clock: { now: () => performance.now(), schedule: realScheduler },
    random: Math.random,
    convIds: boot.conversations.map(toLocal),
    reactKeyOf: keyOfId,
  });

  window.__reactionHarness = {
    ready: () => engine.ready(),
    tap: (convId, seq, reactId) => engine.tap(toLocal(convId), seq, reactId),
    clear: (convId, seq) => engine.clear(toLocal(convId), seq),
    reactsOf: (convId, seq) => engine.reactsOf(toLocal(convId), seq),
    markPlayed: (convId, seq, rev) => engine.markPlayed(toLocal(convId), seq, rev),
    onReactsChange: (l) => engine.onReactsChange((c) => l({ ...c, convId: toRemote(c.convId) })),
    setOnline: (online) => engine.setOnline(online),
    reload: () => engine.reload(),
    quiesce: () => engine.quiesce(),
    stats: () => engine.stats(),
  };
}

import type { ReactEvent, ReactPartName } from '@shared/domain/chat-domain';
import type { ChatViewEngineEvent, ChatViewMessage } from '@shared/domain/chat-view';
import type { WebChatSnapshot, WebAction } from '@shared/web-chat';
import type { FromWorker } from '@shared/web-worker-protocol';
import type { TitleCache } from '../application/directory/offline-directory';

export interface WebChatApi {
  snapshot(convId?: number): Promise<WebChatSnapshot>;
  action(action: WebAction, convId?: number): Promise<WebChatSnapshot>;
  /** Every message the page holds, all conversations, unsliced. The same array until a message changes. */
  loaded(): readonly ChatViewMessage[];
  /** Marks a conversation read up to what this device has; absent where nothing keeps read state. */
  markRead?(convId: number): void;
  /** The tab became visible: the Worker's engine asks getDifference (spec §6.3 "back to front"). */
  front?(): void;
  /** "Load older" (G7): rows before `beforeSeq` join the page's view; `more` says older ones may remain. */
  older?(convId: number, beforeSeq: number): Promise<{ more: boolean }>;
  /** Upload progress as the Worker posts it; absent where nothing uploads. */
  onProgress?(cb: (p: { clientMsgId: string; done: number; total: number }) => void): () => void;
  /** v1/2: ENGINE_READY, its end, and each chat's unsent count; the latest ready is replayed to a new listener. */
  onEngine?(cb: (e: ChatViewEngineEvent) => void): () => void;
  /** v1/4: what the Worker's engine tells the page's reaction lane (ACK, saved set, caught up, my message ACKed). */
  onReact?(cb: (e: ReactEvent) => void): () => void;
  /** The stored react catalogue changed (a part saved, a sync): the page reads its view now, not at its next poll. */
  onReactsChanged?(cb: () => void): () => void;
}

type StatusMessage = Extract<FromWorker, { type: 'status' }>;
type ProgressMessage = Extract<FromWorker, { type: 'progress' }>;

export interface WorkerChatApi extends WebChatApi {
  /** Calls `cb` at once with the latest status, if there is one, and again on every change. */
  onStatus(cb: (s: StatusMessage) => void): () => void;
  useHere(): void;
  /** Every upload progress post from the Worker, as it comes. */
  onProgress(cb: (p: ProgressMessage) => void): () => void;
  onEngine(cb: (e: ChatViewEngineEvent) => void): () => void;
  /** v1/4: what the Worker's engine tells the page's reaction lane, as it comes. */
  onReact(cb: (e: ReactEvent) => void): () => void;
  /** The Worker posted the stored react catalogue (a part saved, a sync). */
  onReactsChanged(cb: () => void): () => void;
  /** The page wants one part of a react: the Worker's catalogue downloads it first in line (no reply). */
  wantReactPart(key: string, part: ReactPartName, missingFile?: boolean): void;
  /** The page opened the picker's full panel: the Worker's catalogue queues these reacts' parts at low priority (no reply). */
  prefetchReactParts(keys: readonly string[]): void;
  /** A new Worker replaced a crashed one: attach the signed-in account to it again. */
  reattach(): void;
  /** The chat list kept in the Worker's store, for the offline chat list. */
  titleCache(): TitleCache;
}

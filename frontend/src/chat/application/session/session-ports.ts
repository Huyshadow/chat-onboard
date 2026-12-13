import type { ChatViewReact, ChatViewReactUpload } from '@shared/domain/chat-view';
import type { ReactUploads } from '../reactions/react-uploads';
import type { ReactCatalogue } from '../reactions/react-catalogue';
import type { OutboxAttachment, ReactOpWire, ReactPartName, ReactView } from '@shared/domain/chat-domain';
import type { ChatEngine, PeerReceipts } from '../engine/chat-engine';

export interface SessionIdentity {
  user: string;
  device: string;
  reactUploadDir?: string;
  reactPartsDir?: string;
  servers: { host: string; port: number }[];
}

export interface SelectedReact {
  name: string;
  size: number;
  bytes: Uint8Array;
  still?: Uint8Array | undefined;
  replacesKey?: string | undefined;
}

export type SelectedAttachment = Pick<OutboxAttachment, 'source' | 'name' | 'size' | 'mime'>;

export type SessionCommand =
  /**
   * v1/2: the Page minted `clientMsgId` (and `ts`, its value); the engine never mints or rewrites one. A retry of the
   * hand-over carries the same id. `held`: drawn before ENGINE_READY, so it goes after the crash-recovered rows.
   */
  | { op: 'send'; convId: number; body: string; clientMsgId: string; ts: number; held?: boolean }
  | { op: 'attach'; convId: number; body: string; clientMsgId: string; ts: number; file: SelectedAttachment }
  | { op: 'markRead'; convId: number }
  | { op: 'receipts'; convId: number }
  /** G7: opening a chat (`older` false) or scrolling to its top (`older`, before the oldest shown). */
  | { op: 'history'; convId: number; older: boolean; beforeSeq?: number }
  | { op: 'discard'; clientMsgId: string }
  | { op: 'retry'; clientMsgId: string }
  /** v11: the Page's REACT batch (the ops of one chat its lane kept after the merge, tap order); the engine relays it as it is. */
  | { op: 'reactBatch'; convId: number; ops: ReactOpWire[] }
  /** v11: what the Page shows (open chats, messages in view): the receiver pulls those chats' react logs from their cursors. */
  | ({ op: 'reactView' } & ReactView)
  /** v10: the priority pull of a reconnect or app start; settles when it is done (or failed). */
  | { op: 'reactPull' }
  | { op: 'reactUpload'; pick: SelectedReact }
  | { op: 'reactUploads' }
  | { op: 'reactDismiss'; uploadId: string }
  | { op: 'reactDelete'; reactKey: string }
  /** The page wants one part of a react (a pill's still, a clip): the catalogue downloads it first in line. */
  | { op: 'wantReactPart'; key: string; part: ReactPartName; missingFile?: boolean }
  /** The page opened the picker's full panel: the catalogue queues these reacts' parts at low priority. */
  | { op: 'prefetchReactParts'; keys: string[] }
  | { op: 'markReactionPlayed'; convId: number; seq: number; rev: number };

export type SessionReply = { clientMsgId: string } | { readSeq: number } | { receipts: PeerReceipts | null } | { discarded: boolean } | { retried: boolean } | { sent: boolean } | { pulled: true } | { read: number } | { played: boolean } | { loaded: number; more: boolean }
  | { uploadId: string } | { catalogue: ChatViewReact[]; uploads: ChatViewReactUpload[] } | { accepted: true };

/** Owned session ports. No paths, URLs, transport client or persistence adapter types cross this boundary. */
export interface SessionResources {
  engine: Pick<ChatEngine, 'outbox' | 'convs' | 'notSaved' | 'markRead' | 'receipts' | 'discard' | 'retry' | 'submit' | 'sendReacts'>;
  /** The Page's view for the receiver's pulls; a store or server without reactions ignores it. */
  reactView?(view: ReactView): void;
  /** The receiver's priority pull (`pullPriority`); a store or server without reactions has none. */
  reactPull?(): Promise<void>;
  /** The author's pill played an unplayed tap through `rev` (spec 5.6): the device keeps it. A store with no reactions does nothing. */
  markReactionPlayed(convId: number, seq: number, rev: number): Promise<void>;
  connected(): boolean;
  mediaAvailable(): boolean;
  inspectAttachment(file: SelectedAttachment): Promise<OutboxAttachment | null>;
  kickAttachments(): void;
  resetAttachment(clientMsgId: string): void;
  start(): void;
  halt(): void;
  reconnect(): void;
  /** The app came back to the front: getDifference (spec §6.3 triggers). */
  front(): void;
  /** History paging (G7): the newest page when history_from is NULL, or (`older`) the page before it, 50 per page. */
  history?(convId: number, older: boolean, beforeSeq?: number): Promise<{ loaded: number; more: boolean }>;
  /** v1/5 custom reacts: my uploads (react_uploads) and the catalogue they land in. */
  reactUploads?: ReactUploads;
  reactCatalogue?: Pick<ReactCatalogue, 'load' | 'rows' | 'sync' | 'want' | 'prefetch'>;
  stageReact?(pick: SelectedReact): Promise<{ uploadId: string }>;
  /** Settles after prior writes and their outcomes; false explicitly reports undurable work. */
  flush(): Promise<boolean>;
  dispose(): void;
}

export interface SessionDeps {
  open(identity: SessionIdentity, isCurrent: () => boolean): Promise<SessionResources>;
  schedule(fn: () => void, ms: number): () => void;
  state(state: 'offline' | 'unavailable'): void;
  failed(event: 'openFailed' | 'flushFailed' | 'runtimeFailed', error?: unknown, attempt?: number): void;
}

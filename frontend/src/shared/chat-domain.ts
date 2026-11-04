/** Business values shared across processes; validation belongs at the IPC/protocol boundaries. */
export interface ConvMeta {
  convId: number;
  cursor: number;
  lastSeq: number;
  readSeq: number;
}

export interface ConvState extends Omit<ConvMeta, 'convId'> {
  /** Highest contiguous stored seq; messages above a gap wait for history. */
  above: Set<number>;
}

export interface StoredAttachment {
  mediaId: string;
  name: string;
  size: number;
  mime: string;
  sha256: string;
}

export interface StoredMessage {
  convId: number;
  seq: number;
  serverMsgId: string;
  sender: string;
  body: string;
  ts: number;
  attachment?: StoredAttachment;
  clientMsgId?: string;
}

export interface OutboxAttachment {
  /** Opaque, session-scoped identifier; file mechanics stay in the chat adapter. */
  source: string;
  name: string;
  size: number;
  mime: string;
  sha256?: string;
  mediaId?: string;
}

/** Persisted DAL/legacy DTO. The native path remains unchanged on disk and IPC. */
export interface PersistedOutboxAttachment {
  path: string;
  name: string;
  size: number;
  mime: string;
  sha256?: string;
  mediaId?: string;
}

export interface OutboxEntry {
  clientMsgId: string;
  convId: number;
  body: string;
  ts: number;
  state: 'uploading' | 'pending' | 'failed';
  attachment?: OutboxAttachment;
}

export interface PersistedOutboxEntry extends Omit<OutboxEntry, 'attachment'> {
  attachment?: PersistedOutboxAttachment;
}

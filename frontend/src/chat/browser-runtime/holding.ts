import type { ChatSession } from '@chat/application/session/session';
import type { SessionResources } from '@chat/application/session/session-ports';
import type { ChatViewSnapshot, ReactLast } from '@shared/domain/chat-view';
import type { BlobSourceRegistry } from '../adapters/storage/blob-source-registry';
import type { IndexedDbStore } from '../adapters/storage/indexeddb-store';

/** What the page already has for one conversation, so a delta carries only what changed. */
export interface ConvView {
  /** Highest `seq` posted to the page. */
  lastSeq: number;
  /** Outbox entries the page shows as pending or failed, by key, with the state it was told. */
  /** What the page shows for each pending key: its state, plus " unsaved" while only in memory. */
  pending: Map<string, string>;
  /** Keys of own sends the page already shows as sent: a stale outbox entry must not turn them back into pending. */
  sentKeys: Set<string>;
  /**
   * The sent seqs the page has, from its newest page on. A hole filled later (getDifference after a lost push) is
   * below `lastSeq`, so it is found by being missing here, not by being newer.
   */
  seqs: Set<number>;
}

/** One tab's tenure as the writer of one identity: from acquiring the Web Lock to losing or releasing it. */
export interface Holding {
  readonly user: string;
  readonly server: string;
  readonly release: () => void;
  /** The device id this tab's session says HELLO with; null until it is known. */
  device: string | null;
  /** Set once teardown starts; nothing is posted to the page after that except by teardown itself. */
  closing: boolean;
  /** The Blobs of this tenure's attachments: files the page picked, and every blob a store load restores. */
  readonly sources: BlobSourceRegistry;
  store: IndexedDbStore | null;
  /** The store opened before the session starts, handed to the session's first `openStore`. */
  preopened: IndexedDbStore | null;
  unwatchStore: (() => void) | null;
  resources: SessionResources | null;
  application: ChatSession | null;
  convs: Map<number, ConvView>;
  dirty: Set<number>;
  /** Cancels the pending delta run; null when none is scheduled or one is running. */
  cancelDelta: (() => void) | null;
  deltaRunning: boolean;
  /** What the last status told the page, so a conversation snapshot carries the same state. */
  conn: { state: ChatViewSnapshot['state']; node: string | null };
  /** The conversation the page shows, whose receipts it is posted, and what it was last posted. */
  receipts: { convId: number; posted: string | null } | null;
  /** Messages whose reaction set was just saved (`saved` events), by conversation: the next delta re-reads them (F8's older rows). */
  reactDirty: Map<number, Set<number>>;
  /** The unread counts last posted, as JSON, so only a change is posted again. */
  unreadPosted: string | null;
  /** v12: the newest reaction by someone else on a message of mine per conversation, read with the unread counts (the list's reaction line). */
  reactLast: Map<number, ReactLast>;
  /** G6: the stored unread count per conversation (IndexedDB `convs.unread`), read again after every change. */
  unread: Map<number, number>;
  /** The custom react stills the page has the bytes of (v1/5): a still goes once, before the catalogue row that names it. */
  readonly stills: Set<string>;
  /** The catalogue posts in order: each waits for the bytes of its new stills. */
  reactPosts: Promise<void>;
}

/** Where a downloaded custom react still is kept (IndexedDB `reactUploadBlobs`, next to the upload blobs). */
export const reactStillKey = (mediaId: string): string => `still-${mediaId}`;

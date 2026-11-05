import type { OutboxEntry } from '../../shared/domain/chat-domain';

export type AttachmentUpload =
  | { ok: true; mediaId: string }
  | { ok: false; retryable: boolean; reason: string };

export interface AttachmentDeps {
  entries(): readonly OutboxEntry[];
  entry(clientMsgId: string): OutboxEntry | undefined;
  recordHash(clientMsgId: string, sha256: string): Promise<boolean>;
  uploaded(clientMsgId: string, mediaId: string): boolean | Promise<boolean>;
  uploadFailed(clientMsgId: string): boolean | Promise<boolean>;
  retryEntry(clientMsgId: string): boolean;
  inspect(source: string): Promise<{ isFile: boolean; size: number } | null>;
  hash(source: string): Promise<string | null>;
  upload(entry: OutboxEntry, signal: AbortSignal, progress: (done: number, total: number) => void): Promise<AttachmentUpload>;
  schedule(fn: () => void, ms: number): () => void;
  progress(clientMsgId: string, done: number, total: number): void;
  now(): number;
  onRetry?(clientMsgId: string, attempt: number, reason: string): void;
  onUploaded?(clientMsgId: string): void;
  onFailed?(clientMsgId: string, reason: string): void;
}

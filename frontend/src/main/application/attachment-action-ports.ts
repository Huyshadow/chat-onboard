export type AttachmentActionFailure =
  | 'not_configured'
  | 'busy'
  | 'unreadable'
  | 'too_large'
  | 'not_found'
  | 'download_failed'
  | 'copy_failed';

export class AttachmentActionError extends Error {
  override name = 'AttachmentActionError';
  constructor(readonly kind: AttachmentActionFailure) {
    super(kind);
  }
}

export interface InspectedFile {
  /** Already cleaned for the wire. */
  name: string;
  size: number;
  mime: string;
}

export interface SavableMedia {
  /** Already cleaned for a save dialog. */
  name: string;
  /** Copies the bytes while the cache still holds them. Never throws: the outcome says what failed. */
  export(destination: string): Promise<'saved' | 'not_found' | 'download_failed' | 'copy_failed'>;
}

/** Owned ports: a source or destination is an opaque token (a path in the adapter), never interpreted here. */
/** `C` is whatever the caller carries per request (a correlation id, a logger); the application passes it through untouched. */
export interface DesktopAttachmentDeps<C = void> {
  configured(): boolean;
  maxBytes: number;
  pickSource(convId: number): Promise<string | null>;
  /** null when the token is missing, not a regular file or unreadable. */
  inspect(source: string): Promise<InspectedFile | null>;
  submit(input: { convId: number; caption: string; clientMsgId: string; ts: number; source: string; file: InspectedFile }, context: C): Promise<{ clientMsgId: string }>;
  resolveMedia(mediaId: string, context: C): Promise<SavableMedia | null>;
  pickDestination(name: string): Promise<string | null>;
}

export interface DesktopAttachmentActions<C = void> {
  attach(input: { convId: number; caption?: string; clientMsgId: string; ts: number }, context: C): Promise<{ clientMsgId: string | null; queued: boolean }>;
  saveAttachment(mediaId: string, context: C): Promise<{ saved: boolean }>;
}

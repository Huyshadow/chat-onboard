import { useEffect, useState, type ReactNode } from 'react';
import type { ChatAttachment, ChatMessage } from '@renderer/features/chat/ports/desktop-chat';
import { displayFor, fileBadge, percent, uploadLabel, type UploadProgress } from '../shared/attachment-display';

function FileCard({ kind, name, children }: { kind: 'uploading' | 'notSent' | 'file'; name: string; children: ReactNode }) {
  return (
    <span className="chat-attachment chat-file" data-testid="chat-attachment" data-kind={kind}>
      <span className="chat-badge" aria-hidden="true">
        {fileBadge(name)}
      </span>
      <span className="chat-file-text">
        <span className="chat-file-name" title={name}>
          {name}
        </span>
        {children}
      </span>
    </span>
  );
}

export interface AttachmentViewProps {
  attachment: ChatAttachment;
  state: ChatMessage['state'];
  onlineEpoch: number;
  progress: UploadProgress | undefined;
  onSave(mediaId: string): void;
  onLoad(): void;
  /** Where media is loaded from: `media://` on the desktop (the default), `/api/media/…` in the browser. */
  urlFor?: ((mediaId: string) => string | null) | undefined;
  saveLabel?: string | undefined;
}

export function AttachmentView({ attachment, state, onlineEpoch, progress, onSave, onLoad, urlFor, saveLabel = 'Save as…' }: AttachmentViewProps) {
  // A media:// error (offline, or not ours any more) shows as a plain row instead of a broken image. <img>
  // cannot tell a 404 from a 502, so every reconnect clears it and the element is mounted afresh.
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => setFailed(false), [onlineEpoch]);
  const view = displayFor(attachment, failed, state, urlFor);
  const save = attachment.mediaId ? (
    <button type="button" className="chat-link chat-save" onClick={() => onSave(attachment.mediaId!)}>
      {saveLabel}
    </button>
  ) : null;
  // After the commit, not in the load handler: the placeholder only takes the media's real size once
  // `loaded` has rendered, and the list must be re-anchored against that height.
  useEffect(() => {
    if (loaded) onLoad();
  }, [loaded, onLoad]);
  const loadedNow = () => setLoaded(true);
  switch (view.as) {
    case 'uploading': {
      const pct = percent(progress);
      const label = uploadLabel(progress);
      return (
        <FileCard kind="uploading" name={view.name}>
          <span className="chat-meta">
            {view.size} · {label}
          </span>
          <progress max={100} value={pct ?? undefined} aria-label={`Uploading ${view.name}`} aria-valuetext={label} />
        </FileCard>
      );
    }
    case 'notSent':
      return (
        <FileCard kind="notSent" name={view.name}>
          <span className="chat-meta">{view.size}</span>
        </FileCard>
      );
    case 'image':
      return (
        <span className="chat-attachment" data-testid="chat-attachment" data-kind="image">
          <span className="chat-media" data-loaded={loaded}>
            <img src={view.src} alt={view.name} loading="lazy" onLoad={loadedNow} onError={() => setFailed(true)} />
          </span>
          {save}
        </span>
      );
    case 'video':
      return (
        <span className="chat-attachment" data-testid="chat-attachment" data-kind="video">
          <span className="chat-media" data-loaded={loaded}>
            <video src={view.src} controls preload="metadata" aria-label={view.name} onLoadedMetadata={loadedNow} onError={() => setFailed(true)} />
          </span>
          {save}
        </span>
      );
    case 'file':
      return (
        <FileCard kind="file" name={view.name}>
          <span className="chat-meta">
            {view.size}
            {view.mediaId && ' · '}
            {view.mediaId && (
              <button type="button" className="chat-link" onClick={() => onSave(view.mediaId!)}>
                {saveLabel}
              </button>
            )}
          </span>
        </FileCard>
      );
  }
}

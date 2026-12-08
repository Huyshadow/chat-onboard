import { useEffect, useId, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { MAX_REACT_BYTES } from '@shared/limits';
import { renderLottieStill } from '@renderer/features/chat/adapters/reaction-anim/thorvg-worker-renderer';
import { renderSvgStill } from '@renderer/features/chat/adapters/reaction-anim/svg-still';

/** What a custom react is made from: SVG or Lottie JSON (the user decided 1 Dec), at most 10 MB. */
export const CUSTOM_REACT_ACCEPT = 'image/svg+xml,application/json,.svg,.json';

export type CustomReactKind = 'svg' | 'lottie';

/** The kind by type or extension; anything else is not offered (the lane checks the bytes again). */
export function customReactKind(file: { name: string; type: string }): CustomReactKind | null {
  const name = file.name.toLowerCase();
  if (file.type === 'image/svg+xml' || name.endsWith('.svg')) return 'svg';
  if (file.type === 'application/json' || name.endsWith('.json')) return 'lottie';
  return null;
}

const sizeOf = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

export interface CustomReactSubmit {
  file: File;
  name: string;
  /** Its still as a PNG (an SVG's image, a Lottie's frame 0), which the server does not render (Ruling R4). */
  still?: File;
  replacesKey?: string;
}

/**
 * Pick and name a custom react. Its still is rendered here before the files go to the upload lane.
 */
export function CustomReactDialog({ replacesKey, onSubmit, onClose }: { replacesKey?: string; onSubmit(s: CustomReactSubmit): void; onClose(): void }) {
  const [file, setFile] = useState<File | null>(null);
  const [rendering, setRendering] = useState(false);
  const renderJob = useRef<AbortController | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const titleId = useId();
  const kind = file ? customReactKind(file) : null;
  useEffect(() => () => renderJob.current?.abort(), []);
  // An SVG shows itself in the zone (an <img> runs none of its scripts); a Lottie has no still until upload, so it gets an icon.
  useEffect(() => {
    if (!file || kind === 'lottie' || typeof URL.createObjectURL !== 'function') { setPreview(null); return; }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file, kind]);

  function drop(e: DragEvent) {
    e.preventDefault();
    setOver(false);
    if (!rendering) pick(e.dataTransfer.files[0]);
  }

  function pick(f: File | undefined) {
    setError(null);
    setFile(null);
    if (!f) return;
    if (!customReactKind(f)) return setError('Pick an SVG or Lottie JSON file.');
    if (f.size > MAX_REACT_BYTES) return setError('The file is larger than 10 MB.');
    setFile(f);
    if (!name) setName(f.name.replace(/\.[^.]+$/, '').slice(0, 64));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const label = name.trim();
    if (!file || !label || renderJob.current) return;
    if (new TextEncoder().encode(label).byteLength > 64) {
      setError('Use a name of at most 64 bytes.');
      return;
    }
    const upload = { file, name: label, ...(replacesKey && { replacesKey }) };
    const job = new AbortController();
    renderJob.current = job;
    setRendering(true);
    setError(null);
    let still: File;
    try {
      still = await (kind === 'lottie' ? renderLottieStill : renderSvgStill)(file, job.signal);
    } catch {
      if (!job.signal.aborted) setError(`Could not render a preview from this ${kind === 'lottie' ? 'Lottie' : 'SVG'} file.`);
      return;
    } finally {
      renderJob.current = null;
      if (!job.signal.aborted) setRendering(false);
    }
    if (!job.signal.aborted) onSubmit({ ...upload, still });
  }

  return (
    <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="chat-custom-react">
      <form onSubmit={submit}>
        <header className="chat-custom-react-head">
          <h2 id={titleId}>{replacesKey ? 'Replace react' : 'New custom react'}</h2>
          <p>{replacesKey ? 'Pick a new file for this react. Its name stays editable.' : 'It shows up under My reacts, and everyone sees it when you use it.'}</p>
        </header>
        <label className="chat-custom-react-field">
          <span className="chat-custom-react-caption">File (SVG or Lottie JSON, up to 10 MB)</span>
          <input type="file" className="chat-custom-react-input" accept={CUSTOM_REACT_ACCEPT} disabled={rendering} onChange={(e) => pick(e.target.files?.[0])} />
          <span className="chat-custom-react-drop" data-testid="react-drop" data-over={over || undefined} data-has-file={file !== null || undefined}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
            <span className="chat-custom-react-thumb" aria-hidden="true">
              {preview
                ? <img src={preview} alt="" />
                : <svg viewBox="0 0 24 24"><path d={file ? 'M5 12.5l4.5 4.5L19 7.5' : 'M12 16V5m0 0l-4 4m4-4l4 4M5 19h14'} /></svg>}
            </span>
            <span className="chat-custom-react-picked">
              {file
                ? <><b>{file.name}</b><small>{sizeOf(file.size)} · {kind === 'lottie' ? 'Lottie' : kind?.toUpperCase()} · click to change</small></>
                : <><b>Choose a file or drop it here</b><small>SVG or Lottie JSON</small></>}
            </span>
          </span>
        </label>
        <label className="chat-custom-react-field">
          <span className="chat-custom-react-caption">Name</span>
          <input type="text" value={name} maxLength={64} placeholder="e.g. Party parrot" autoComplete="off" disabled={rendering} onChange={(e) => { setName(e.target.value); setError(null); }} />
        </label>
        {error && <p role="alert" className="chat-failed">{error}</p>}
        <span className="chat-custom-react-actions">
          <button type="button" onClick={() => { renderJob.current?.abort(); onClose(); }}>Cancel</button>
          <button type="submit" className="chat-custom-react-submit" disabled={rendering || !file || !name.trim()}>{rendering ? 'Rendering preview…' : 'Upload'}</button>
        </span>
      </form>
    </div>
  );
}

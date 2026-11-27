import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { MAX_REACT_BYTES } from '@shared/limits';
import { renderLottieStill } from '@renderer/features/chat/adapters/reaction-anim/thorvg-worker-renderer';

/** What a custom react is made from: PNG, GIF or Lottie JSON (spec §6.5), at most 10 MB. */
export const CUSTOM_REACT_ACCEPT = 'image/png,image/gif,application/json,.png,.gif,.json';

export type CustomReactKind = 'png' | 'gif' | 'lottie';

/** The kind by type or extension; anything else is not offered (the lane checks the bytes again). */
export function customReactKind(file: { name: string; type: string }): CustomReactKind | null {
  const name = file.name.toLowerCase();
  if (file.type === 'image/png' || name.endsWith('.png')) return 'png';
  if (file.type === 'image/gif' || name.endsWith('.gif')) return 'gif';
  if (file.type === 'application/json' || name.endsWith('.json')) return 'lottie';
  return null;
}

export interface CustomReactSubmit {
  file: File;
  name: string;
  /** Lottie only: its still (frame 0) as a PNG, which the server cannot render (Ruling R4). */
  still?: File;
  replacesKey?: string;
}

/**
 * Pick and name a custom react. For Lottie, render frame zero before handing the files to the upload lane.
 */
export function CustomReactDialog({ replacesKey, onSubmit, onClose }: { replacesKey?: string; onSubmit(s: CustomReactSubmit): void; onClose(): void }) {
  const [file, setFile] = useState<File | null>(null);
  const [rendering, setRendering] = useState(false);
  const renderJob = useRef<AbortController | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const kind = file ? customReactKind(file) : null;
  useEffect(() => () => renderJob.current?.abort(), []);

  function pick(f: File | undefined) {
    setError(null);
    setFile(null);
    if (!f) return;
    if (!customReactKind(f)) return setError('Pick a PNG, GIF or Lottie JSON file.');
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
    if (kind !== 'lottie') {
      onSubmit(upload);
      return;
    }

    const job = new AbortController();
    renderJob.current = job;
    setRendering(true);
    setError(null);
    let still: File;
    try {
      still = await renderLottieStill(file, job.signal);
    } catch {
      if (!job.signal.aborted) setError('Could not render a preview from this Lottie file.');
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
        <h2 id={titleId}>{replacesKey ? 'Replace react' : 'New custom react'}</h2>
        <label>
          File (PNG, GIF or Lottie JSON, up to 10 MB)
          <input type="file" accept={CUSTOM_REACT_ACCEPT} disabled={rendering} onChange={(e) => pick(e.target.files?.[0])} />
        </label>
        <label>
          Name
          <input type="text" value={name} maxLength={64} disabled={rendering} onChange={(e) => { setName(e.target.value); setError(null); }} />
        </label>
        {error && <p role="alert" className="chat-failed">{error}</p>}
        <span className="chat-custom-react-actions">
          <button type="button" onClick={() => { renderJob.current?.abort(); onClose(); }}>Cancel</button>
          <button type="submit" disabled={rendering || !file || !name.trim()}>{rendering ? 'Rendering preview…' : 'Upload'}</button>
        </span>
      </form>
    </div>
  );
}

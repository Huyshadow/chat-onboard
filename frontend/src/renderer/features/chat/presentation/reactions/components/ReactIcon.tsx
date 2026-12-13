import { createContext, useContext, useEffect, useState } from 'react';
import { SEEDED_REACTS } from '@shared/domain/chat-domain';
import type { ChatViewReact, ChatViewReactUpload } from '@shared/domain/chat-view';
import { ReactPartSourceContext, usePartUrl } from '../part-source';

const glyphByKey = new Map<string, string>(SEEDED_REACTS.map((r) => [r.key, r.glyph]));
/** A react's emoji glyph; a key without one is a neutral static frame. */
const glyphOf = (key: string) => glyphByKey.get(key) ?? '◻️';

/**
 * The stored react catalogue (v1: GET /reacts), ordered by id: the picker lists it, and every pill draws its downloaded
 * parts (`parts`: the `localPath` of each) from it.
 */
export const FrameCatalogue = createContext<readonly ChatViewReact[] | undefined>(undefined);

/**
 * Custom reacts in the picker (spec §6.5): who I am (the "My reacts" tab lists my reacts) and what "+" does. Absent:
 * no tabs, the picker lists the builtins only.
 */
export const CustomReacts = createContext<{
  me: string;
  uploads?: readonly ChatViewReactUpload[];
  onAdd(replacesKey?: string): void;
  onDismiss?(uploadId: string): void;
  onDelete?(reactKey: string): void;
} | null>(null);

/**
 * A react drawn still: its downloaded `idle` part (an <img> source, never inline markup: an image cannot run script) at `size` CSS px.
 * The six bar reacts the build bundles draw from the bundle until the device has its own row; a part that is not downloaded
 * (or fails to load) is the glyph for a seeded key and a placeholder for any other, spec §6.5. Decorative: the button around it
 * carries the name.
 */
export function ReactIcon({ reactKey, size, className }: { reactKey: string; size: number; className?: string }) {
  const catalogue = useContext(FrameCatalogue);
  const source = useContext(ReactPartSourceContext);
  const row = catalogue?.find((r) => r.key === reactKey);
  const src = usePartUrl(reactKey, row, 'idle', catalogue);
  const [failed, setFailed] = useState<string | null>(null);
  // A failed image is tried again on the next catalogue update: the chat side saves the same file again under the same path (and URL),
  // so the page may only see the row as it was.
  useEffect(() => { setFailed(null); }, [catalogue, src]);
  const downloaded = row?.parts?.idle !== undefined && !row.parts.idle.startsWith('bundled:');
  const onError = () => {
    setFailed(src);
    if (downloaded) source.missing(reactKey, 'idle', { missingFile: true });
  };
  const placeholder = !glyphByKey.has(reactKey);
  return (
    <span aria-hidden="true" className={className} data-react-key={reactKey}>
      {src && failed !== src
        ? <img src={src} alt="" width={size} height={size} draggable={false} decoding="async" style={{ display: 'block' }} onError={onError} />
        : placeholder
          ? <span className="chat-react-placeholder" data-react-placeholder="" style={{ display: 'inline-block', width: size, height: size }}>{glyphOf(reactKey)}</span>
          : glyphOf(reactKey)}
    </span>
  );
}

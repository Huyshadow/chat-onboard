import { useState } from 'react';
import { SEEDED_REACTS } from '@shared/domain/chat-domain';
import { reactionAsset } from '../reactions/reaction-assets';

const glyphByKey = new Map<string, string>(SEEDED_REACTS.map((r) => [r.key, r.glyph]));
/** A react's emoji glyph; a key without one is a neutral static frame. */
export const glyphOf = (key: string) => glyphByKey.get(key) ?? '◻️';

/**
 * A react drawn still: its `idle.webp` at `size` CSS px when this build has one, else (or when the image fails to
 * load) its glyph. Decorative: the button around it carries the name.
 */
export function ReactIcon({ reactKey, size, className }: { reactKey: string; size: number; className?: string }) {
  const src = reactionAsset(reactKey, 'idle.webp');
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span aria-hidden="true" className={className} data-react-key={reactKey}>
      {src && failed !== src
        ? <img src={src} alt="" width={size} height={size} draggable={false} decoding="async" style={{ display: 'block' }} onError={() => setFailed(src)} />
        : glyphOf(reactKey)}
    </span>
  );
}

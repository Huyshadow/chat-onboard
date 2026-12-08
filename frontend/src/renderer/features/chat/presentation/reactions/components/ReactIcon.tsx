import { createContext, useContext, useState } from 'react';
import { SEEDED_REACTS } from '@shared/domain/chat-domain';
import type { ChatViewReact, ChatViewReactUpload } from '@shared/domain/chat-view';
import { reactionAsset } from '@renderer/lib/reaction-anim/assets/reaction-assets';
import { mediaUrl } from '@renderer/features/chat/presentation/shared/attachment-display';

/**
 * The still a builtin is drawn from: the SVG set's `idle.svg` when this build has one, else the Lottie set's `idle.webp`,
 * else null (the glyph). It is always an <img> source, never inline markup: an image cannot run script, so a file that
 * someone drops into the assets folder cannot either.
 */
const builtinStill = (key: string) => reactionAsset(key, 'idle.svg') ?? reactionAsset(key, 'idle.webp');

const glyphByKey = new Map<string, string>(SEEDED_REACTS.map((r) => [r.key, r.glyph]));
/** A react's emoji glyph; a key without one is a neutral static frame. */
export const glyphOf = (key: string) => glyphByKey.get(key) ?? '◻️';

/**
 * The stored react catalogue (v1: GET /reacts), ordered by id: the picker lists it, and a custom react's pill draws its
 * downloaded still from it.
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

/** Where a custom react's still loads from: `media://` on the desktop (the default), `/api/media/…` in the browser. */
export const ReactStillUrl = createContext<(mediaId: string) => string | null>(mediaUrl);

/**
 * A react drawn still. A builtin: its `idle.svg` or `idle.webp` (the svg wins) at `size` CSS px when this build has one, else (or when the image
 * fails to load) its glyph. A custom react: its downloaded still, and a placeholder until it is downloaded (or when it
 * fails to load), spec §6.5. A key the device does not know yet is a placeholder too. Decorative: the button around it
 * carries the name.
 */
export function ReactIcon({ reactKey, size, className }: { reactKey: string; size: number; className?: string }) {
  const catalogue = useContext(FrameCatalogue);
  const urlFor = useContext(ReactStillUrl);
  const custom = catalogue?.find((r) => r.key === reactKey && r.ownerId !== null);
  const src = custom ? (custom.stillMediaId ? urlFor(custom.stillMediaId) : null) : builtinStill(reactKey);
  const [failed, setFailed] = useState<string | null>(null);
  const placeholder = !glyphByKey.has(reactKey);
  return (
    <span aria-hidden="true" className={className} data-react-key={reactKey}>
      {src && failed !== src
        ? <img src={src} alt="" width={size} height={size} draggable={false} decoding="async" style={{ display: 'block' }} onError={() => setFailed(src)} />
        : placeholder
          ? <span className="chat-react-placeholder" data-react-placeholder="" style={{ display: 'inline-block', width: size, height: size }}>{glyphOf(reactKey)}</span>
          : glyphOf(reactKey)}
    </span>
  );
}

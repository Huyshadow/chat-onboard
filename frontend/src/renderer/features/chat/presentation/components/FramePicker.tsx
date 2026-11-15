import { createContext, useContext, useMemo, useState } from 'react';
import type { ChatViewMessage, ChatViewReact } from '@shared/domain/chat-view';

/**
 * The six seeded reacts (backend migrations, ids ...0001-0006), drawn as static glyphs: what the picker lists until
 * the device keeps a catalogue from the server. Receivers never see an animation (no autoplay, spec step 8).
 */
export const FRAME_REACTS = [
  { id: '00000000-0000-7000-8000-000000000001', key: 'like', label: 'Like', glyph: '👍' },
  { id: '00000000-0000-7000-8000-000000000002', key: 'heart', label: 'Heart', glyph: '❤️' },
  { id: '00000000-0000-7000-8000-000000000003', key: 'haha', label: 'Haha', glyph: '😆' },
  { id: '00000000-0000-7000-8000-000000000004', key: 'wow', label: 'Wow', glyph: '😮' },
  { id: '00000000-0000-7000-8000-000000000005', key: 'sad', label: 'Sad', glyph: '😢' },
  { id: '00000000-0000-7000-8000-000000000006', key: 'angry', label: 'Angry', glyph: '😠' },
] as const;

interface FrameReact { id: string; label: string; glyph: string }

const glyphByKey = new Map<string, string>(FRAME_REACTS.map((r) => [r.key, r.glyph]));
const labelOf = (key: string) => key.charAt(0).toUpperCase() + key.slice(1);

/**
 * The stored react catalogue (REACTS_RESULT), ordered by id. Until there are files to draw, a react shows the glyph
 * of its key; a key without one is drawn as a neutral static frame.
 */
export const FrameCatalogue = createContext<readonly ChatViewReact[] | undefined>(undefined);

function useFrameReacts(): { list: readonly FrameReact[]; byId: ReadonlyMap<string, FrameReact> } {
  const stored = useContext(FrameCatalogue);
  return useMemo(() => {
    const list = stored?.length ? stored.map((r) => ({ id: r.id, label: labelOf(r.key), glyph: glyphByKey.get(r.key) ?? '◻️' })) : FRAME_REACTS;
    return { list, byId: new Map(list.map((r) => [r.id, r])) };
  }, [stored]);
}

const STATUS_WORDS = { pending: ', sending', confirmed: '', failed: ', not changed' } as const;

type Frame = NonNullable<ChatViewMessage['frame']>;

/** The frame on a message: its static image and this device's state of it. */
export function FrameChip({ frame }: { frame: Frame }) {
  const { byId } = useFrameReacts();
  if (frame.id === null && frame.status !== 'failed') return null;
  const react = frame.id === null ? undefined : byId.get(frame.id);
  const label = react ? `${react.label} frame${STATUS_WORDS[frame.status]}` : 'Frame';
  return (
    <span className="chat-frame" data-testid="message-frame" data-status={frame.status} role="img" aria-label={label}>
      {frame.id !== null && <span aria-hidden="true">{react?.glyph ?? '◻️'}</span>}
      {frame.status === 'failed' && <small className="chat-meta chat-failed"> Only the person who set it can change it.</small>}
    </span>
  );
}

interface FramePickerProps {
  current: string | null;
  disabled: boolean;
  onPick(frameId: string | null): void;
}

/**
 * Opens on a sent message; picking the frame already there removes it. Choices show at once (the engine coalesces).
 * Hovering or focusing a choice plays it on this device only; nothing is sent until it is picked.
 */
export function FramePicker({ current, disabled, onPick }: FramePickerProps) {
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState<string | null>(null);
  const { list } = useFrameReacts();
  return (
    <span className="chat-frame-picker">
      <button type="button" className="chat-link" aria-label="React to message" aria-haspopup="menu" aria-expanded={open}
        disabled={disabled} onClick={() => setOpen((o) => !o)}>☺</button>
      {open && (
        <span role="menu" aria-label="Pick a frame" className="chat-frame-menu">
          {list.map((r) => (
            <button key={r.id} type="button" role="menuitemradio" aria-checked={current === r.id} aria-label={r.label}
              data-playing={playing === r.id || undefined}
              onPointerEnter={() => setPlaying(r.id)} onPointerLeave={() => setPlaying(null)}
              onFocus={() => setPlaying(r.id)} onBlur={() => setPlaying(null)}
              onClick={() => {
                setPlaying(null);
                setOpen(false);
                onPick(current === r.id ? null : r.id);
              }}>
              <span aria-hidden="true">{r.glyph}</span>
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

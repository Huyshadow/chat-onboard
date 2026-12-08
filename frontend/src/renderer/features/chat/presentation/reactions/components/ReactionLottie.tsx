import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PlayHandle, PlayResult, ReactionClipFile } from '@renderer/lib/reaction-anim/core/renderer';
import { reactionAsset } from '@renderer/lib/reaction-anim/assets/reaction-assets';
import { useReactionRenderer } from '../renderer-context';
import { ReactIcon } from './ReactIcon';

export type ReactionClip = 'hover' | 'center' | 'tap' | 'big';

export interface ReactionLottieProps {
  reactKey: string;
  /** CSS px of the static icon; small plays draw at this size. */
  size: number;
  /** null = static only. A new value stops the running play and starts the new one. */
  clip: ReactionClip | null;
  loop?: boolean;
  /** Once per play that ran to its end, was stopped by the renderer, or could not run (then the icon stays still). */
  onDone?(outcome: 'ended' | 'stopped' | 'failed'): void;
  /**
   * Once per play whose effect layer (`effect.json`, the long press's) was taken by the renderer, as it starts. Not called for a play without
   * that layer (the SVG set has none; a missing file falls back to `center`) or one the renderer refused. The harness's `react.effect_play`.
   */
  onEffect?(): void;
}

/** CSS px of a long-press play: a square centred on the pill (spec §5.3 said ~240 px; 160, then 112 per review, 25 Nov). */
const BIG_PX = 112;
/**
 * My own click, copied from Telegram Web (`ReactionAnimatedEmoji`): `around` at a fixed 6.5rem under `center` at
 * 1.9× the icon, both centred on the icon and spilling over the pill.
 */
const TAP_AROUND_PX = 104;
const TAP_CENTER_SCALE = 1.9;
const tapCenterPx = (size: number) => 2 * Math.round((size * TAP_CENTER_SCALE) / 2);

const logged = new Set<string>();
/** A failure is logged once per reason, so a row scrolled in and out does not flood the console. */
function logOnce(reason: string) {
  if (logged.has(reason)) return;
  logged.add(reason);
  console.warn('reaction-lottie-failed', { reason });
}

/**
 * The files a clip plays, bottom first, and at which size; null when this build lacks them. A long press stacks
 * `effect` under `activate` in one group; without `effect` it plays `center` big.
 */
function filesOf(reactKey: string, clip: ReactionClip): { size: 'small' | 'big'; files: { file: ReactionClipFile; src: string }[] } | null {
  const file = (name: ReactionClipFile) => {
    const src = reactionAsset(reactKey, name);
    return src ? { file: name, src } : null;
  };
  if (clip === 'tap') {
    // Without `around` the click still plays `center`, at the tap's size.
    const center = file('center.json');
    return center && { size: 'small', files: [file('around.json'), center].filter((f) => f !== null) };
  }
  if (clip !== 'big') {
    const one = file(clip === 'hover' ? 'hover.json' : 'center.json');
    return one && { size: 'small', files: [one] };
  }
  const effect = file('effect.json');
  if (effect) return { size: 'big', files: [effect, file('activate.json')].filter((f) => f !== null) };
  const center = file('center.json');
  return center && { size: 'big', files: [center] };
}

/** One outcome for a group: any failure fails it, else any stop stops it. */
const outcomeOf = (results: PlayResult[]): PlayResult['outcome'] =>
  results.some((r) => r.outcome === 'failed') ? 'failed' : results.some((r) => r.outcome === 'stopped') ? 'stopped' : 'ended';

/**
 * A react, drawn still (`ReactIcon`) and animated on top while `clip` plays. Works with any renderer: it only hands
 * the renderer a host `<span>`, and the renderer mounts its own surface there (ThorVG a canvas, CSS its elements).
 * Anything that stops a play (missing file, renderer refused, an exception) leaves the static icon; never throws.
 */
export function ReactionLottie({ reactKey, size, clip, loop = false, onDone, onEffect }: ReactionLottieProps) {
  const renderer = useReactionRenderer();
  const host = useRef<HTMLSpanElement>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const [playing, setPlaying] = useState(false);
  const done = useRef(onDone);
  done.current = onDone;
  const effect = useRef(onEffect);
  effect.current = onEffect;
  const groupBase = useId();
  const plays = useRef(0);

  useEffect(() => {
    const el = host.current;
    if (!clip || !el) return;
    const handles: PlayHandle[] = [];
    let live = true;
    const stopAll = () => {
      for (const h of handles) {
        try { h.stop(); } catch { logOnce('stop threw'); }
      }
    };
    const fail = (reason: string | null) => {
      if (reason) logOnce(reason);
      stopAll();
      done.current?.('failed');
    };
    let hasEffect: boolean;
    try {
      const plan = filesOf(reactKey, clip);
      if (!plan) {
        fail(`${reactKey}: no file for ${clip}`);
        return;
      }
      const group = plan.size === 'big' ? `${groupBase}-${++plays.current}` : undefined;
      for (const { file, src } of plan.files) {
        const px = plan.size === 'big' ? BIG_PX : clip === 'tap' ? (file === 'around.json' ? TAP_AROUND_PX : tapCenterPx(size)) : size;
        const handle = renderer.play({ host: el, reactKey, file, src, width: px, height: px, loop, size: plan.size, ...(group && { group }) });
        // Not played (reduced motion, cap, no renderer): not an error, the icon simply stays still.
        if (!handle) {
          fail(null);
          return;
        }
        handles.push(handle);
      }
      hasEffect = plan.files.some((f) => f.file === 'effect.json');
    } catch {
      fail('play threw');
      return;
    }
    setPlaying(true);
    // Every layer of the play was taken: the effect one (if the plan has it) is on a surface now.
    if (hasEffect) effect.current?.();
    void Promise.all(handles.map((h) => h.done))
      .then(outcomeOf, () => { logOnce('done rejected'); return 'failed' as const; })
      .then((outcome) => {
        // A play stopped by this component (clip change, unmount) is not reported: the caller asked for it.
        if (!live) return;
        setPlaying(false);
        done.current?.(outcome);
      });
    return () => {
      live = false;
      stopAll();
      setPlaying(false);
    };
  }, [renderer, reactKey, size, clip, loop, groupBase]);

  // A tap's play hangs past the last row; in the thread it grew the scroll height, and the reader at the bottom was
  // scrolled with it and back (a jump). On the page's body it adds none, and it follows the icon every frame. It moves
  // by `transform` and only when the icon moved, so the write does not dirty layout again after the read.
  const tap = clip === 'tap';
  useLayoutEffect(() => {
    if (!tap) return;
    let frame = 0;
    let x = NaN;
    let y = NaN;
    const follow = () => {
      const el = host.current;
      const at = wrap.current?.getBoundingClientRect();
      if (el && at) {
        const nx = at.left + at.width / 2;
        const ny = at.top + at.height / 2;
        if (nx !== x || ny !== y) {
          x = nx;
          y = ny;
          el.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
        }
      }
      frame = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(frame);
  }, [tap]);

  const box = clip === 'big' ? BIG_PX : tap ? TAP_AROUND_PX : size;
  const surface = clip && (
    <span ref={host} className={tap ? 'chat-react-lottie-host chat-react-lottie-fixed' : 'chat-react-lottie-host'} data-testid="reaction-lottie-host"
      aria-hidden="true" hidden={!playing} data-clip={clip} style={{ width: box, height: box }} />
  );
  // `center` draws the emoji at icon size in its middle, so a tap keeps the still icon under it: no blank frame before
  // the worker's first frame, nor between `center` ending and `around` ending.
  return (
    <span ref={wrap} className="chat-react-lottie">
      <span style={playing && !tap ? { visibility: 'hidden' } : undefined}><ReactIcon reactKey={reactKey} size={size} /></span>
      {tap && surface ? createPortal(surface, document.body) : surface}
    </span>
  );
}

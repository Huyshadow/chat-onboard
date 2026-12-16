import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactPartName } from '@shared/domain/chat-domain';
import type { ChatViewReact } from '@shared/domain/chat-view';
import type { PlayHandle, PlayResult, ReactionClipFile } from '@renderer/lib/reaction-anim/core/renderer';
import { bundledClipText, partUrl } from '@renderer/lib/reaction-anim/assets/part-url';
import { useReactionRenderer } from '../renderer-context';
import { ReactPartSourceContext, type ReactPartSource } from '../part-source';
import { FrameCatalogue, ReactIcon } from './ReactIcon';
import { playFallbackBurst, ZOOM_BIG_MS, ZOOM_BIG_PX, ZOOM_HOVER_MS, ZOOM_HOVER_SCALE, ZOOM_TAP_MS, type Burst } from './fallback-burst';

type ReactionClip = 'hover' | 'center' | 'tap' | 'big';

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
  /** false: a part this play lacks is not reported or wanted (the panel's opening plays: its prefetch already queued them, low). */
  wantParts?: boolean;
  /** true: a `hover` clip not on the device yet zooms the still a little instead of failing (the pointer is on the tile; not the panel's
   * opening plays, which must fail so they play again once the part is saved). */
  hoverFallback?: boolean;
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

/** One file of a play: where its player gets it, the downloaded part's `localPath` when the page must read its JSON itself, and a
 * bundled clip's JSON when the build carries it inside the JS (web), handed over as data so nothing is fetched. */
interface ClipFile { file: ReactionClipFile; src: string; localPath?: string; text?: string }

const partOf = (file: ReactionClipFile): ReactPartName => file.slice(0, -'.json'.length) as ReactPartName;

/**
 * The files a clip plays, bottom first, and at which size; null when the device has none of what the clip needs (a part that is not
 * downloaded: a tap or a long press then plays the code-drawn burst, any other clip nothing and the still stays). A long press stacks `effect` under `activate` in one group; without `effect` it plays
 * `center` big. A bundled part plays from the build's URL; a downloaded one carries its `localPath` (its JSON is read before the play),
 * or, when `workerReads` (web, a renderer that `readsParts`), plays as `src` = its `r/<sha256>` and the animation worker reads it.
 * `lacking` collects every part looked for and not there (`react.part_missing`, and the page asks the device to download it), also when
 * the clip plays without it (a tap with `center` but no `around`).
 */
function filesOf(
  reactKey: string, clip: ReactionClip, row: ChatViewReact | undefined, source: ReactPartSource, lacking: ReactPartName[], workerReads: boolean,
): { size: 'small' | 'big'; files: ClipFile[] } | null {
  const file = (name: ReactionClipFile): ClipFile | null => {
    const part = partOf(name);
    const localPath = row?.parts?.[part];
    if (workerReads && localPath !== undefined && !localPath.startsWith('bundled:')) return { file: name, src: localPath };
    // A downloaded part: its URL names it (a cache key), the web page may not have one yet, so the path is the fallback name.
    const src = localPath !== undefined && !localPath.startsWith('bundled:')
      ? source.url(localPath) ?? localPath
      : partUrl(reactKey, row, part, source.url);
    if (!src) {
      lacking.push(part);
      return null;
    }
    if (localPath !== undefined && !localPath.startsWith('bundled:')) return { file: name, src, localPath };
    const text = bundledClipText(reactKey, part);
    return text === null ? { file: name, src } : { file: name, src, text };
  };
  if (clip === 'tap') {
    // Without `around` the click still plays `center`, at the tap's size.
    const around = file('around.json');
    const center = file('center.json');
    return center && { size: 'small', files: [around, center].filter((f) => f !== null) };
  }
  if (clip !== 'big') {
    const one = file(clip === 'hover' ? 'hover.json' : 'center.json');
    return one && { size: 'small', files: [one] };
  }
  const effect = file('effect.json');
  // Looked for either way: a long press without its effect asks for both of its parts at once, not one per long press.
  const activate = file('activate.json');
  if (effect) return { size: 'big', files: [effect, activate].filter((f) => f !== null) };
  const center = file('center.json');
  return center && { size: 'big', files: [center] };
}

/** One outcome for a group: any failure fails it, else any stop stops it. */
const outcomeOf = (results: PlayResult[]): PlayResult['outcome'] =>
  results.some((r) => r.outcome === 'failed') ? 'failed' : results.some((r) => r.outcome === 'stopped') ? 'stopped' : 'ended';

/**
 * A react, drawn still (`ReactIcon`) and animated on top while `clip` plays. Works with any renderer: it only hands
 * the renderer a host `<span>`, and the renderer mounts its own surface there (ThorVG a canvas, CSS its elements).
 * Anything that stops a play (missing file, renderer refused, an exception) leaves the static icon; never throws. A tap or a long press
 * whose clip is not on the device yet plays a short code-drawn burst from the still instead (`fallback-burst.ts`; nothing under reduced motion).
 */
export function ReactionLottie({ reactKey, size, clip, loop = false, onDone, onEffect, wantParts = true, hoverFallback = false }: ReactionLottieProps) {
  const renderer = useReactionRenderer();
  const host = useRef<HTMLSpanElement>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const [playing, setPlaying] = useState(false);
  // The play on the host is the code-drawn burst (no clip on the device yet), not the react's own clip: marked for the e2e play counter.
  const [fallback, setFallback] = useState(false);
  // The play's first frame is on its canvas: only then does the still give way, so a worker still loading shows the still, not a blank.
  const [drawn, setDrawn] = useState(false);
  const done = useRef(onDone);
  done.current = onDone;
  const effect = useRef(onEffect);
  effect.current = onEffect;
  const groupBase = useId();
  const plays = useRef(0);
  const catalogue = useRef(useContext(FrameCatalogue));
  catalogue.current = useContext(FrameCatalogue);
  const source = useRef(useContext(ReactPartSourceContext));
  source.current = useContext(ReactPartSourceContext);
  const wants = useRef(wantParts);
  wants.current = wantParts;
  // Read as the play starts, like `wantParts`: the pointer entering a tile mid-play must not restart it.
  const hoverZoom = useRef(hoverFallback);
  hoverZoom.current = hoverFallback;

  useEffect(() => {
    const el = host.current;
    if (!clip || !el) return;
    const handles: PlayHandle[] = [];
    let live = true;
    let burst: Burst | null = null;
    const stopAll = () => {
      for (const h of handles) {
        try { h.stop(); } catch { logOnce('stop threw'); }
      }
      burst?.cancel();
    };
    const cleanup = () => {
      live = false;
      stopAll();
      setPlaying(false);
      setFallback(false);
    };
    const fail = (reason: string | null) => {
      if (reason) logOnce(reason);
      stopAll();
      done.current?.('failed');
    };
    // The catalogue and the source are read as they are when the play starts: a part saved while a play runs must not restart it.
    const row = catalogue.current?.find((r) => r.key === reactKey);
    const lacking: ReactPartName[] = [];
    let plan: ReturnType<typeof filesOf>;
    try {
      plan = filesOf(reactKey, clip, row, source.current, lacking, source.current.workerReads === true && renderer.readsParts === true);
    } catch {
      fail('play threw');
      return;
    }
    // Every part looked for and not on the device is reported, and wanted: a clip that plays without one (a tap with no `around`) asks for it too.
    if (wants.current) for (const part of lacking) source.current.missing(reactKey, part);
    if (!plan) {
      // Nothing downloaded to play: no wait, no network. A tap zooms the still to its `center` size, a long press past the big play's
      // square (ZOOM_BIG_PX), a hover (when asked) a little, meanwhile; else the still stays.
      const hover = clip === 'hover' && hoverZoom.current;
      if (clip === 'tap' || clip === 'big' || hover) {
        burst = playFallbackBurst({
          host: el, still: wrap.current?.querySelector('[data-react-key]') ?? null, size,
          zoomPx: clip === 'big' ? ZOOM_BIG_PX : hover ? Math.round(size * ZOOM_HOVER_SCALE) : tapCenterPx(size),
          durationMs: clip === 'big' ? ZOOM_BIG_MS : hover ? ZOOM_HOVER_MS : ZOOM_TAP_MS,
          ...(hover && { fade: false }),
          onEnd: () => {
            if (!live) return;
            setPlaying(false);
            setFallback(false);
            done.current?.('ended');
          },
        });
        if (burst) {
          setFallback(true);
          setDrawn(true);
          setPlaying(true);
          return cleanup;
        }
      }
      fail(`${reactKey}: no file for ${clip}`);
      return;
    }
    const clipFiles = plan.files;
    const size_ = plan.size;
    const start = (texts: (string | undefined)[]) => {
      if (!live) return;
      let hasEffect: boolean;
      try {
        const group = size_ === 'big' ? `${groupBase}-${++plays.current}` : undefined;
        for (const [i, { file, src }] of clipFiles.entries()) {
          const px = size_ === 'big' ? BIG_PX : clip === 'tap' ? (file === 'around.json' ? TAP_AROUND_PX : tapCenterPx(size)) : size;
          const data = texts[i];
          const handle = renderer.play({ host: el, reactKey, file, src, ...(data !== undefined && { data }), width: px, height: px, loop, size: size_, ...(group && { group }) });
          // Not played (reduced motion, cap, no renderer): not an error, the icon simply stays still.
          if (!handle) {
            fail(null);
            return;
          }
          handles.push(handle);
        }
        hasEffect = clipFiles.some((f) => f.file === 'effect.json');
      } catch {
        fail('play threw');
        return;
      }
      setDrawn(false);
      setPlaying(true);
      void Promise.all(handles.map((h) => h.drawn ?? Promise.resolve())).then(() => { if (live) setDrawn(true); });
      // Every layer of the play was taken: the effect one (if the plan has it) is on a surface now.
      if (hasEffect) effect.current?.();
      void Promise.all(handles.map((h) => h.done))
        .then(outcomeOf, () => { logOnce('done rejected'); return 'failed' as const; })
        .then((outcome) => {
          // A play stopped by this component (clip change, unmount) is not reported: the caller asked for it.
          if (!live) return;
          setPlaying(false);
          // Web: the animation worker read these parts itself (src r/<sha256>); a failed play may be an evicted file, which the chat side checks.
          if (outcome === 'failed' && wants.current) {
            for (const f of clipFiles) if (f.localPath === undefined && f.src.startsWith('r/')) source.current.missing(reactKey, partOf(f.file), { missingFile: true });
          }
          done.current?.(outcome);
        });
    };
    if (clipFiles.every((f) => f.localPath === undefined)) {
      start(clipFiles.map((f) => f.text));
    } else {
      // A downloaded part: the worker may not fetch `media:` / `blob:` (CSP), so the page reads the JSON and hands it over as data.
      Promise.all(clipFiles.map((f) => (f.localPath === undefined ? Promise.resolve(f.text) : source.current.text(f.localPath))))
        .then(start, () => {
          if (!live) return;
          // The saved file could not be read: the chat side checks it and downloads it again when it is gone.
          if (wants.current) for (const f of clipFiles) if (f.localPath !== undefined) source.current.missing(reactKey, partOf(f.file), { missingFile: true });
          fail('part text unreadable');
        });
    }
    return cleanup;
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
      aria-hidden="true" hidden={!playing} data-clip={clip} {...(fallback && { 'data-fallback': '' })} style={{ width: box, height: box }} />
  );
  // `center` draws the emoji at icon size in its middle, so a tap keeps the still icon under it: no blank frame before
  // the worker's first frame, nor between `center` ending and `around` ending.
  return (
    <span ref={wrap} className="chat-react-lottie">
      <span style={playing && drawn && !tap ? { visibility: 'hidden' } : undefined}><ReactIcon reactKey={reactKey} size={size} /></span>
      {tap && surface ? createPortal(surface, document.body) : surface}
    </span>
  );
}

// The perf bench's page hook (bench/bench.mjs at the repo root): window.__bench, made only when the page URL has `?bench` (?bench=1).
// It drives the page's own reaction renderer and the real picker buttons, and records what the bench reads. Without the flag
// nothing here runs: no global, no wrapper, no patched WebAssembly.
//
//   ready            resolves once the chat is online and a message row is on screen
//   trigger({id})    one tap of a picker button through its own click handler (the code path of a person's tap: overlay, outbox,
//                    REACT on the wire); `id` is kept with the tap's time in `triggers`. The wire carries no bench id: the bench
//                    matches a tap to its log seq by order (one sender, one message, FIFO outbox) and the CS proxy's ACK seqs
//   received         every reacts-pulled message this page drew: wall-clock `t` (Date.now(), comparable across pages of one
//                    machine), the message's rev (its newest log seq) and its counts per user
//   usesFeedbackMark performance.mark('bench:feedback') at the first frame of the first play after a pointerdown on a picker
//                    button; for a worker renderer that is when the page gets the worker's "drawn" message
//   setOffline(off)  the device's network, through window.__benchNet (exposed by the bench: it cuts the device's own TCP gate
//                    and routes its HTTP calls to failure, since Chromium's offline mode does not touch an open WebSocket)
//   wasmBytes()      WebAssembly memory of this page and of its animation workers (they answer on a BroadcastChannel)
//   playAndDestroy() one small play on a fresh host, its first frame awaited, then stopped and its host removed
//   playMany(n, ms, o) n small looping plays at once for ms, then stopped: what the smooth and scale scenarios measure; `o.px` and
//                    `o.key` + `o.file` (one clip for every play) are the lab scenario's: the older renderer bench's clip and size
import type { ReactCount } from '@shared/domain/chat-domain';
import type { PlayHandle, PlayRequest, PlayResult, ReactionClipFile, ReactionRenderer, RendererStats } from '../core/renderer';
import { reactionAsset } from '../assets/reaction-assets';
import { BENCH_WORKER_NAME, MEM_CHANNEL, installWasmProbe } from './wasm-probe';

export interface BenchReceived { id: string; t: number; conv: number; msg: number; rev: number; counts: Record<string, number> }
export interface BenchPlayOptions { px?: number; key?: string; file?: ReactionClipFile }
export interface BenchPlayMany { asked: number; started: number; refused: number; start: number; end: number; results: PlayResult[]; stats: RendererStats }

export interface PageBench {
  ready: Promise<void>;
  trigger(opts: { id: string; label?: string }): Promise<number>;
  triggers: { id: string; t: number }[];
  received: BenchReceived[];
  usesFeedbackMark: true;
  setOffline(off: boolean): Promise<void>;
  wasmBytes(): Promise<number>;
  playAndDestroy(): Promise<boolean>;
  playMany(n: number, ms: number, o?: BenchPlayOptions): Promise<BenchPlayMany>;
  /** Plays started since the page loaded, by clip file (a hover is not a tap's feedback). */
  plays: { at: number; file: string; size: string }[];
  /** Each pointerdown on a picker button (event.timeStamp) and its feedback mark's time, both performance.now(). */
  taps: { down: number; feedback: number | null }[];
}

declare global {
  interface Window {
    __bench?: PageBench;
    __benchNet?: (off: boolean) => Promise<void>;
  }
}

export const benchOn = (): boolean => {
  try {
    return typeof location !== 'undefined' && new URLSearchParams(location.search).has('bench');
  } catch {
    return false;
  }
};

/** Worker options for an animation worker: named for the probe on a bench page, plain otherwise. */
export const benchWorkerOptions = (): WorkerOptions => (benchOn() ? { type: 'module', name: BENCH_WORKER_NAME } : { type: 'module' });

let pageWasm: (() => number) | null = null;
let feedbackArmed = false;
const playLog: PageBench['plays'] = [];
const tapLog: PageBench['taps'] = [];

/** Bench page only: the page renderer marks a tap's first frame and logs its plays. Otherwise the renderer itself. */
export function withBenchFeedback(renderer: ReactionRenderer): ReactionRenderer {
  if (!benchOn()) return renderer;
  const mark = () => {
    if (!feedbackArmed) return;
    feedbackArmed = false;
    const at = performance.now();
    performance.mark('bench:feedback');
    const tap = tapLog.at(-1);
    if (tap && tap.feedback === null) tap.feedback = at;
  };
  return {
    get kind() { return renderer.kind; },
    get readsParts() { return renderer.readsParts; },
    play(r: PlayRequest): PlayHandle | null {
      playLog.push({ at: performance.now(), file: r.file, size: r.size });
      const handle = renderer.play(r);
      // The hover pop is not a tap's feedback; the first other play after the tap's pointerdown is.
      if (handle && feedbackArmed && r.file !== 'hover.json') {
        if (handle.drawn) void handle.drawn.then(mark);
        else requestAnimationFrame(mark);
      }
      return handle;
    },
    stats: () => renderer.stats(),
    dispose: () => renderer.dispose(),
    ...(renderer.limit && { limit: (l: Parameters<NonNullable<ReactionRenderer['limit']>>[0]) => renderer.limit!(l) }),
    ...(renderer.warm && { warm: () => renderer.warm!() }),
  } as ReactionRenderer;
}

/** Bench page only: a reacts-pulled event as this page drew it. */
export function benchReceived(conv: number, msg: number, rev: number, rows: ReactCount[]): void {
  const b = window.__bench;
  if (!b) return;
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.userId] = (counts[r.userId] ?? 0) + r.count;
  b.received.push({ id: `${conv}:${msg}:${rev}`, t: Date.now(), conv, msg, rev, counts });
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const KEYS = ['like', 'heart', 'haha', 'wow', 'sad', 'angry'];

/** Installs window.__bench on a ?bench page. `renderer` is the page's renderer (made on first use, as the chat makes it). */
export function installPageBench(renderer: () => ReactionRenderer): void {
  if (!benchOn()) return;
  pageWasm = installWasmProbe(globalThis);
  // A tap on a picker button arms the feedback mark (capture phase: before the button's own handlers start the play).
  document.addEventListener('pointerdown', (e) => {
    if (!(e.target as Element | null)?.closest?.('[data-testid="reaction-btn"]')) return;
    feedbackArmed = true;
    tapLog.push({ down: e.timeStamp, feedback: null });
  }, true);

  const layer = (): HTMLElement => {
    let el = document.querySelector<HTMLElement>('[data-bench-layer]');
    if (el) return el;
    el = document.createElement('div');
    el.dataset.benchLayer = '';
    el.dataset.testid = 'reaction-layer';
    el.style.cssText = 'position:fixed;left:8px;top:8px;width:440px;z-index:2147483647;pointer-events:none;display:flex;flex-wrap:wrap;gap:4px';
    document.body.append(el);
    return el;
  };
  const host = (px: number) => {
    const el = document.createElement('span');
    el.style.cssText = `display:inline-block;width:${px}px;height:${px}px`;
    layer().append(el);
    return el;
  };
  const request = (i: number, el: HTMLElement, o: BenchPlayOptions = {}): PlayRequest | null => {
    const file = o.file ?? 'center.json';
    const keys = o.key ? [o.key] : KEYS.filter((k) => reactionAsset(k, file) !== null);
    const key = keys[i % keys.length];
    const src = key ? reactionAsset(key, file) : null;
    if (!key || !src) return null;
    const px = o.px ?? 40;
    return { host: el, reactKey: key, file, src, width: px, height: px, loop: true, size: 'small' };
  };

  const ready = new Promise<void>((resolve) => {
    const check = () => {
      const online = document.querySelector('[data-testid="web-status"][data-state="online"]');
      const row = document.querySelector('[data-testid="chat-message"]');
      if (online && row) resolve();
      else setTimeout(check, 100);
    };
    check();
  });

  let asked = 0;
  window.__bench = {
    ready,
    triggers: [],
    received: [],
    usesFeedbackMark: true,
    plays: playLog,
    taps: tapLog,
    async trigger({ id, label = 'Like' }) {
      const btn = document.querySelector<HTMLButtonElement>(`[data-testid="reaction-btn"][aria-label="${label}"]`);
      if (!btn) throw new Error(`__bench.trigger: no picker button ${label} on screen (open the bar first)`);
      const t = Date.now();
      btn.click();
      window.__bench!.triggers.push({ id, t });
      return t;
    },
    async setOffline(off) {
      if (!window.__benchNet) throw new Error('__bench.setOffline: the bench exposed no __benchNet');
      await window.__benchNet(off);
    },
    async wasmBytes() {
      const ask = `m${++asked}`;
      const channel = new BroadcastChannel(MEM_CHANNEL);
      let workers = 0;
      channel.onmessage = (e: MessageEvent<{ answer?: string; bytes?: number }>) => {
        if (e.data?.answer === ask) workers += e.data.bytes ?? 0;
      };
      channel.postMessage({ ask });
      await pause(200);
      channel.close();
      return (pageWasm?.() ?? 0) + workers;
    },
    async playAndDestroy() {
      const el = host(40);
      const r = request(0, el);
      const handle = r ? renderer().play(r) : null;
      if (!handle) { el.remove(); return false; }
      await Promise.race([handle.drawn ?? new Promise<void>((resolve) => requestAnimationFrame(() => resolve())), pause(2_000)]);
      handle.stop();
      await handle.done;
      el.remove();
      return true;
    },
    async playMany(n, ms, o = {}) {
      const r = renderer();
      const started: { el: HTMLElement; handle: PlayHandle | null }[] = [];
      const start = performance.now();
      for (let i = 0; i < n; i++) {
        const el = host(o.px ?? 40);
        const req = request(i, el, o);
        started.push({ el, handle: req ? r.play(req) : null });
      }
      await pause(ms);
      for (const s of started) s.handle?.stop();
      const end = performance.now();
      const results = (await Promise.all(started.map((s) => s.handle?.done ?? Promise.resolve(null)))).filter((x): x is PlayResult => x !== null);
      const stats = r.stats();
      for (const s of started) s.el.remove();
      const ok = started.filter((s) => s.handle !== null).length;
      return { asked: n, started: ok, refused: n - ok, start, end, results, stats };
    },
  };
}

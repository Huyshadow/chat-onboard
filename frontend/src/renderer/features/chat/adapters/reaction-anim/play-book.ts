import type { PlayHandle, PlayRequest, PlayResult, ReactionRenderer, RendererKind, RendererOptions, RendererStats } from './renderer';

// The bookkeeping every benchmark renderer shares with ThorvgWorkerRenderer (renderer benchmark spec, "All renderers keep the
// existing contract"): at most 40 small plays, one big group at a time, `play()` never throws, `done` never rejects, a failure
// counted every time and logged once per reason. A subclass only starts a play and reports its frames through the context.

export const SMALL_CAP = 40;

/** What a subclass hands back for a started play. `stop` tears its surface down; nothing may be drawn after it. */
export interface Running {
  stop(): void;
  pause?(): void;
  resume?(): void;
  /** Fields added to the play's result however it ends (cached-blit-shared: firstPlay). */
  extra?(): Partial<PlayResult>;
}

/** What a subclass calls while a play runs. Calls after the play settled are ignored. */
export interface PlayContext {
  /** One frame drawn now (performance.now()). */
  frame(now?: number): void;
  /** Played through (loop false). */
  ended(extra?: Partial<PlayResult>): void;
  failed(reason: string): void;
  /** Its surface went away (the host left the page): settle as stopped. */
  stopped(): void;
}

interface Book {
  id: number;
  size: PlayRequest['size'];
  group: string | undefined;
  running: Running | null;
  frames: number;
  firstAt: number | null;
  lastAt: number | null;
  maxGapMs: number;
  frameTimes: number[] | null;
  resolve(result: PlayResult): void;
}

const harness = () => (globalThis as { __REACTION_LOAD_E2E__?: boolean }).__REACTION_LOAD_E2E__ === true;

export abstract class PlayBook implements ReactionRenderer {
  abstract readonly kind: RendererKind;
  protected readonly reducedMotion: () => boolean;
  protected readonly dpr: () => number;
  protected readonly log: (event: string, f?: object) => void;
  private readonly books = new Map<number, Book>();
  private readonly logged = new Set<string>();
  private lastId = 0;
  private refused = 0;
  private failed = 0;
  protected disposed = false;

  constructor(opts: RendererOptions) {
    this.reducedMotion = opts.reducedMotion ?? (() => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
    this.dpr = opts.dpr ?? (() => globalThis.devicePixelRatio || 1);
    this.log = opts.log ?? ((event, f) => console.warn(event, f));
  }

  /** Start drawing `r`; throw (or call ctx.failed) when it cannot. */
  protected abstract start(r: PlayRequest, ctx: PlayContext): Running;

  play(r: PlayRequest): PlayHandle | null {
    if (this.disposed || this.reducedMotion()) return null;
    if (r.size === 'small' && this.count('small') >= SMALL_CAP) {
      this.refused++;
      return null;
    }
    if (r.size === 'big') {
      for (const b of [...this.books.values()]) {
        if (b.size === 'big' && (r.group === undefined || b.group !== r.group)) this.settle(b, 'stopped');
      }
    }
    const id = ++this.lastId;
    let resolve!: (result: PlayResult) => void;
    const done = new Promise<PlayResult>((res) => { resolve = res; });
    const book: Book = {
      id, size: r.size, group: r.group, running: null, frames: 0, firstAt: null, lastAt: null, maxGapMs: 0,
      frameTimes: harness() ? [] : null, resolve,
    };
    this.books.set(id, book);
    const live = () => this.books.get(id) === book;
    const ctx: PlayContext = {
      frame: (now = performance.now()) => {
        if (!live()) return;
        book.firstAt ??= now;
        if (book.lastAt !== null) book.maxGapMs = Math.max(book.maxGapMs, now - book.lastAt);
        book.lastAt = now;
        book.frames++;
        book.frameTimes?.push(now);
      },
      ended: (extra) => { if (live()) this.settle(book, 'ended', extra); },
      failed: (reason) => { if (live()) this.failBook(book, reason); },
      stopped: () => { if (live()) this.settle(book, 'stopped'); },
    };
    try {
      const running = this.start(r, ctx);
      if (live()) book.running = running;
      else running.stop(); // settled synchronously inside start()
    } catch (error) {
      if (live()) this.failBook(book, error instanceof Error ? error.message : String(error));
    }
    return {
      done,
      stop: () => { if (live()) this.settle(book, 'stopped'); },
      pause: () => { if (live()) book.running?.pause?.(); },
      resume: () => { if (live()) book.running?.resume?.(); },
    };
  }

  stats(): RendererStats {
    return { small: this.count('small'), big: this.count('big'), refused: this.refused, failed: this.failed, busy: Math.min(1, this.count('small') / SMALL_CAP) };
  }

  dispose(): void {
    this.disposed = true;
    for (const b of [...this.books.values()]) this.settle(b, 'stopped');
  }

  /** Plays running now, for subclasses that share surfaces. */
  protected live(): number {
    return this.books.size;
  }

  private count(size: PlayRequest['size']): number {
    let n = 0;
    for (const b of this.books.values()) if (b.size === size) n++;
    return n;
  }

  private settle(b: Book, outcome: PlayResult['outcome'], extra: Partial<PlayResult> = {}) {
    if (this.books.get(b.id) !== b) return;
    this.books.delete(b.id);
    let more: Partial<PlayResult> = {};
    try {
      more = b.running?.extra?.() ?? {};
      b.running?.stop();
    } catch {
      // A broken surface must not keep `done` from resolving.
    }
    const ms = b.firstAt === null || b.lastAt === null ? 0 : performance.now() - b.firstAt;
    b.resolve({
      outcome, frames: b.frames, ms,
      ...(b.frames > 1 && { maxFrameMs: Math.round(b.maxGapMs * 10) / 10 }),
      ...(b.frameTimes && { frameTimes: b.frameTimes }),
      ...more,
      ...extra,
    });
  }

  private failBook(b: Book, reason: string) {
    this.fail(reason);
    this.settle(b, 'failed', { frames: 0, ms: 0 });
  }

  // Counted every time, logged once per reason: a missing file would otherwise log on every hover.
  protected fail(reason: string): void {
    this.failed++;
    if (!this.logged.has(reason)) {
      this.logged.add(reason);
      this.log('reaction-anim-failed', { reason });
    }
  }
}

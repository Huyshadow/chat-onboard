// The interaction stop policy (renderer benchmark spec, goal 1b), behind REACTION_INTERACT_STOP and off by default. One
// wrapper around whichever renderer the page uses, so every kind gets it with no per-renderer code:
//   - a play whose host leaves the screen is stopped (one shared IntersectionObserver);
//   - a scroll pauses every running play and resumes them after `idleMs` with no scroll (a handle with no pause is stopped);
//   - a pointerdown on a playing host, or on an element around it (the host has pointer-events: none, so a tap lands on the
//     button that holds it), stops that play.
// In the harness each action emits interact.stop {reason, at} / interact.pause {at} so the bench can measure abort latency.
import type { ReactObserver } from '@shared/observe/event';
import type { PlayHandle, PlayRequest, ReactionRenderer, RendererKind, RendererStats } from '../core/renderer';

export interface InteractStopDeps {
  io?: typeof IntersectionObserver;
  root?: Document;
  idleMs?: number;
  observe?: ReactObserver;
}

interface Entry { host: HTMLElement; handle: PlayHandle; paused: boolean }

export function withInteractStop(inner: ReactionRenderer, on: boolean, deps: InteractStopDeps = {}): ReactionRenderer {
  return on ? new InteractStopRenderer(inner, deps) : inner;
}

class InteractStopRenderer implements ReactionRenderer {
  private readonly entries = new Set<Entry>();
  private readonly io: IntersectionObserver | null;
  private readonly root: Document;
  private readonly idleMs: number;
  private readonly observe: ReactObserver | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly onScroll = () => this.scrolled();
  private readonly onPointerDown = (e: Event) => {
    const target = e.target;
    if (!(target instanceof Node)) return;
    for (const entry of [...this.entries]) if (target.contains(entry.host)) this.stop(entry, 'tap');
  };

  constructor(private readonly inner: ReactionRenderer, deps: InteractStopDeps) {
    const IO = deps.io ?? globalThis.IntersectionObserver;
    this.io = IO ? new IO((records) => {
      for (const rec of records) {
        if (rec.isIntersecting) continue;
        for (const e of [...this.entries]) if (e.host === rec.target) this.stop(e, 'offscreen');
      }
    }) : null;
    this.root = deps.root ?? document;
    this.idleMs = deps.idleMs ?? 150;
    this.observe = deps.observe;
    this.root.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
    this.root.addEventListener('pointerdown', this.onPointerDown, { capture: true });
  }

  get kind(): RendererKind {
    return this.inner.kind;
  }

  get readsParts(): boolean | undefined {
    return this.inner.readsParts;
  }

  play(r: PlayRequest): PlayHandle | null {
    const handle = this.inner.play(r);
    if (!handle) return null;
    const entry: Entry = { host: r.host, handle, paused: false };
    this.entries.add(entry);
    this.io?.observe(r.host);
    void handle.done.then(() => this.forget(entry));
    return handle;
  }

  warm(): void {
    this.inner.warm?.();
  }

  stats(): RendererStats {
    return this.inner.stats();
  }

  dispose(): void {
    clearTimeout(this.idleTimer);
    this.root.removeEventListener('scroll', this.onScroll, { capture: true });
    this.root.removeEventListener('pointerdown', this.onPointerDown, { capture: true });
    this.io?.disconnect();
    this.entries.clear();
    this.inner.dispose();
  }

  private stop(e: Entry, reason: 'offscreen' | 'tap' | 'scroll') {
    if (!this.entries.has(e)) return;
    this.observe?.emit('interact.stop', { reason, at: performance.now(), renderer: this.kind });
    this.forget(e);
    e.handle.stop();
  }

  private forget(e: Entry) {
    if (!this.entries.delete(e)) return;
    // Another play may still use the same host (a big group's two clips).
    if (![...this.entries].some((x) => x.host === e.host)) this.io?.unobserve(e.host);
  }

  private scrolled() {
    let paused = 0;
    for (const e of [...this.entries]) {
      if (e.paused) continue;
      if (e.handle.pause) {
        e.handle.pause();
        e.paused = true;
        paused++;
      } else {
        this.stop(e, 'scroll');
      }
    }
    if (paused > 0) this.observe?.emit('interact.pause', { plays: paused, at: performance.now(), renderer: this.kind });
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      for (const e of this.entries) {
        if (!e.paused) continue;
        e.paused = false;
        e.handle.resume?.();
      }
    }, this.idleMs);
  }
}

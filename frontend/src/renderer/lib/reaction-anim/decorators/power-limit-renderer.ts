// The power ladder's play rules that the renderers do not know (power-ladder.ts `PowerLimits`), in one wrapper around whichever
// renderer the page uses, behind REACTION_POWER_LADDER:
//   - hover off (below full): a picker hover clip (`hover.json`) is refused, so the still stays, and the running ones stop now;
//   - solo (minimal because the CPU or the page's jank is critical): one animation at a time. A play on a new host (a tap's
//     around + center share one host) stops the plays on every other host; turning solo on keeps only the newest host's plays.
// Received taps are not here: minimal already gives them no share (receive-budget.ts).
import type { PlayHandle, PlayRequest, ReactionRenderer, RendererKind, RendererStats, RenderLimits } from '../core/renderer';

export interface PlayRules {
  hover: boolean;
  solo: boolean;
}

export interface PowerLimitRenderer extends ReactionRenderer {
  setRules(rules: PlayRules): void;
}

interface Entry { host: HTMLElement; file: PlayRequest['file']; handle: PlayHandle }

export function withPowerLimit(inner: ReactionRenderer): PowerLimitRenderer {
  return new PowerLimit(inner);
}

class PowerLimit implements PowerLimitRenderer {
  // Oldest first, so the last one is the newest play.
  private readonly entries: Entry[] = [];
  private rules: PlayRules = { hover: true, solo: false };

  constructor(private readonly inner: ReactionRenderer) {}

  get kind(): RendererKind {
    return this.inner.kind;
  }

  get readsParts(): boolean | undefined {
    return this.inner.readsParts;
  }

  play(r: PlayRequest): PlayHandle | null {
    if (r.file === 'hover.json' && !this.rules.hover) return null;
    const handle = this.inner.play(r);
    if (!handle) return null;
    if (this.rules.solo) this.keepOnly(r.host);
    const entry: Entry = { host: r.host, file: r.file, handle };
    this.entries.push(entry);
    void handle.done.then(() => this.forget(entry));
    return handle;
  }

  setRules(rules: PlayRules): void {
    this.rules = rules;
    if (!rules.hover) for (const e of [...this.entries]) if (e.file === 'hover.json') this.stop(e);
    const newest = this.entries.at(-1);
    if (rules.solo && newest) this.keepOnly(newest.host);
  }

  warm(): void {
    this.inner.warm?.();
  }

  stats(): RendererStats {
    return this.inner.stats();
  }

  limit(limits: RenderLimits): void {
    this.inner.limit?.(limits);
  }

  dispose(): void {
    this.entries.length = 0;
    this.inner.dispose();
  }

  private keepOnly(host: HTMLElement): void {
    for (const e of [...this.entries]) if (e.host !== host) this.stop(e);
  }

  private stop(entry: Entry): void {
    this.forget(entry);
    entry.handle.stop();
  }

  private forget(entry: Entry): void {
    const at = this.entries.indexOf(entry);
    if (at >= 0) this.entries.splice(at, 1);
  }
}

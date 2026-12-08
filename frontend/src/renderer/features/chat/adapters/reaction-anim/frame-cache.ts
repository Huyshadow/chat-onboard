// cached-blit-shared (renderer benchmark): the frames ThorVG rasterized once, kept as ImageBitmaps so a repeat play draws
// from memory instead of asking the worker again. Two parts, sized from the real clips (spec, "Shared canvases"):
//   small  an LRU by bytes (16 MB holds the whole picker's hover loops at dpr 2); evicted bitmaps are closed;
//   big    only the frames of the big group playing now (a long press or a tap), at full size; a new group closes the old
//          one's frames, and a group's frames are dropped `bigDropMs` after it ends, so the big part is ~0 at rest.
// Bytes are w × h × 4. Bitmaps handed out by `get` stay owned by the cache: a caller draws them and never closes them.

export const frameKey = (src: string, width: number, height: number, frame: number): string => `${src}|${width}x${height}|${frame}`;

export interface FrameCacheStats { smallBytes: number; bigBytes: number; hits: number; misses: number; evictions: number }

/** The slice of ImageBitmap the cache uses (kept structural so node tests and the main tsconfig need no DOM types). */
export interface Bitmap { readonly width: number; readonly height: number; close(): void }

const bytesOf = (b: Bitmap) => b.width * b.height * 4;

export class FrameCache<B extends Bitmap = Bitmap> {
  private readonly smallBudget: number;
  private readonly bigDropMs: number;
  // Map order is the LRU order: oldest first.
  private readonly small = new Map<string, B>();
  private readonly big = new Map<string, B>();
  private bigGroup: string | null = null;
  private dropTimer: ReturnType<typeof setTimeout> | undefined;
  private smallBytes = 0;
  private bigBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(opts: { smallBytes: number; bigDropMs: number }) {
    this.smallBudget = opts.smallBytes;
    this.bigDropMs = opts.bigDropMs;
  }

  /** Whether `key` is cached, without counting a hit or touching the LRU order. */
  has(key: string): boolean {
    return this.small.has(key) || this.big.has(key);
  }

  get(key: string): B | undefined {
    const s = this.small.get(key);
    if (s) {
      this.small.delete(key);
      this.small.set(key, s);
      this.hits++;
      return s;
    }
    const b = this.big.get(key);
    if (b) this.hits++;
    else this.misses++;
    return b;
  }

  /** Small frame without `group`; a big frame names its group, and one for a group no longer playing is closed (false). */
  put(key: string, bmp: B, group?: string): boolean {
    if (group !== undefined) {
      if (group !== this.bigGroup) {
        bmp.close();
        return false;
      }
      // A closed ImageBitmap reports 0 × 0, so the old frame's bytes are read before it is closed.
      const old = this.big.get(key);
      if (old) {
        this.bigBytes -= bytesOf(old);
        old.close();
      }
      this.big.set(key, bmp);
      this.bigBytes += bytesOf(bmp);
      return true;
    }
    const old = this.small.get(key);
    if (old) {
      this.small.delete(key);
      this.smallBytes -= bytesOf(old);
      old.close();
    }
    this.small.set(key, bmp);
    this.smallBytes += bytesOf(bmp);
    for (const [k, b] of this.small) {
      if (this.smallBytes <= this.smallBudget || k === key) break;
      this.small.delete(k);
      this.smallBytes -= bytesOf(b);
      b.close();
      this.evictions++;
    }
    return true;
  }

  /** A big group starts (or replays): another group's frames are closed, a pending drop of this one is cancelled. */
  setBigGroup(group: string): void {
    clearTimeout(this.dropTimer);
    this.dropTimer = undefined;
    if (group === this.bigGroup) return;
    this.dropBig();
    this.bigGroup = group;
  }

  /** The group's plays all ended: its frames go `bigDropMs` later, unless it plays again first. */
  groupEnded(group: string): void {
    if (group !== this.bigGroup) return;
    clearTimeout(this.dropTimer);
    this.dropTimer = setTimeout(() => {
      this.dropBig();
      this.bigGroup = null;
    }, this.bigDropMs);
  }

  stats(): FrameCacheStats {
    return { smallBytes: this.smallBytes, bigBytes: this.bigBytes, hits: this.hits, misses: this.misses, evictions: this.evictions };
  }

  dispose(): void {
    clearTimeout(this.dropTimer);
    this.dropBig();
    for (const b of this.small.values()) b.close();
    this.small.clear();
    this.smallBytes = 0;
  }

  private dropBig() {
    for (const b of this.big.values()) b.close();
    this.big.clear();
    this.bigBytes = 0;
  }
}

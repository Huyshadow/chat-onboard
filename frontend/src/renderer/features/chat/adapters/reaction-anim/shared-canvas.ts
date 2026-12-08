// cached-blit-shared (renderer benchmark, "Shared canvases"): one canvas per owner instead of one per play. The owner is
// the picker bar (`[data-reaction-row]`) for small plays, or the play's own host for a big group (effect + activate) and
// for a play outside any row. Every play of an owner is drawn into its one canvas each frame by the renderer's ticker.

export interface Ctx2d {
  clearRect(x: number, y: number, w: number, h: number): void;
  drawImage(image: ImageBitmap, dx: number, dy: number, dw: number, dh: number): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
}

export interface Surface {
  readonly owner: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly ctx: Ctx2d;
  /** The owner is a row (the canvas covers it, absolutely placed) rather than the play's host (a grid child). */
  readonly row: boolean;
  /** CSS size of the canvas. */
  width: number;
  height: number;
  users: number;
}

export const ROW_SELECTOR = '[data-reaction-row]';

export class SharedCanvases {
  private readonly surfaces = new Map<HTMLElement, Surface>();

  constructor(
    private readonly dpr: () => number,
    private readonly context2d: (canvas: HTMLCanvasElement) => Ctx2d | null = (c) => c.getContext('2d'),
  ) {}

  ownerOf(host: HTMLElement, small: boolean): HTMLElement {
    return (small && host.closest<HTMLElement>(ROW_SELECTOR)) || host;
  }

  /** The owner's canvas, made on its first user and grown to hold a `w` × `h` play when the owner is the host. */
  acquire(owner: HTMLElement, w: number, h: number, row: boolean): Surface {
    let s = this.surfaces.get(owner);
    if (!s) {
      const canvas = document.createElement('canvas');
      canvas.dataset.reactionCanvas = '';
      const ctx = this.context2d(canvas);
      if (!ctx) throw new Error('no 2d context');
      s = { owner, canvas, ctx, row, width: 0, height: 0, users: 0 };
      if (row) canvas.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;z-index:3';
      else canvas.style.pointerEvents = 'none';
      owner.append(canvas);
      this.surfaces.set(owner, s);
    }
    s.users++;
    // The row's LAYOUT size, not its rect: the picker pops in with a scale animation, and a rect taken mid-animation is smaller.
    const box = row ? { width: owner.offsetWidth || owner.getBoundingClientRect().width, height: owner.offsetHeight || owner.getBoundingClientRect().height } : { width: w, height: h };
    this.resize(s, Math.max(s.width, box.width), Math.max(s.height, box.height));
    return s;
  }

  release(s: Surface): void {
    if (--s.users > 0) return;
    s.canvas.remove();
    this.surfaces.delete(s.owner);
  }

  all(): Surface[] {
    return [...this.surfaces.values()];
  }

  private resize(s: Surface, width: number, height: number) {
    if (width === s.width && height === s.height) return;
    const dpr = this.dpr();
    s.width = width;
    s.height = height;
    s.canvas.style.width = `${width}px`;
    s.canvas.style.height = `${height}px`;
    s.canvas.width = Math.round(width * dpr);
    s.canvas.height = Math.round(height * dpr);
  }
}

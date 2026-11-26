// Adapters for the second batch of formats: sprite sheet, code-only CSS / WAAPI, dotLottie
// (LottieFiles' ThorVG player) and TGS. Same contract as formats.js.
import lottie from 'lottie-web';
import { DotLottie, DotLottieWorker } from '@lottiefiles/dotlottie-web';
import dotLottieWasm from '@lottiefiles/dotlottie-web/dotlottie-player.wasm?url';
import dotLottieWorkerUrl from '@lottiefiles/dotlottie-web/dotlottie.worker.js?url';
import { DURATION, SIZE, svgParts, waapiKeyframes } from '../scripts/timeline.mjs';
import { sampleFrames } from './worker-formats.js';

// Serve the wasm and worker locally so a phone on the LAN does not need the CDN.
DotLottie.setWasmUrl(dotLottieWasm);
DotLottieWorker.setWasmUrl(dotLottieWasm);
DotLottieWorker.setWorkerUrl(dotLottieWorkerUrl);

const SPRITE_FRAMES = 50; // 2 s at 25 fps, matches generate-assets.mjs

function injectStyle(css) {
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  return style;
}

// The first frame is on screen once the browser has painted after mount.
const nextPaint = () => new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0)));

// ---------- sprite sheet: one PNG strip, CSS steps() ----------
export const spriteFormat = {
  prepare(src) {
    const url = URL.createObjectURL(new Blob([src.bytes], { type: 'image/png' }));
    const style = injectStyle(
      `.rx-sprite{background-repeat:no-repeat;background-size:${SPRITE_FRAMES * 100}% 100%;` +
      `animation:rx-sprite ${DURATION}s steps(${SPRITE_FRAMES},jump-none) infinite}` +
      '.rx-sprite.rx-once{animation-iteration-count:1}' +
      '@keyframes rx-sprite{from{background-position:0 0}to{background-position:100% 0}}');
    return { url, style };
  },
  release(ctx) { URL.revokeObjectURL(ctx.url); ctx.style.remove(); },
  mount(ctx, parent, size, { loop }) {
    const el = document.createElement('div');
    el.className = loop ? 'rx-sprite' : 'rx-sprite rx-once';
    el.style.width = el.style.height = `${size}px`;
    el.style.backgroundImage = `url(${ctx.url})`;
    parent.appendChild(el);
    // A background image has no decode() of its own; decoding the same URL warms the same cache entry.
    const img = new Image();
    img.src = ctx.url;
    return { ready: img.decode(), destroy() { el.remove(); } };
  },
};

// ---------- code only: inline SVG + one shared stylesheet ----------
function inlineSvg(prefix, size, extraClass = '') {
  const { body } = svgParts(prefix);
  const box = document.createElement('div');
  box.style.width = box.style.height = `${size}px`;
  box.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" class="${prefix}r ${extraClass}" viewBox="0 0 ${SIZE} ${SIZE}" width="${size}" height="${size}">${body}</svg>`;
  return box;
}

export const cssFormat = {
  prepare: () => ({ style: injectStyle(svgParts('rxc-').css) }),
  release(ctx) { ctx.style.remove(); },
  mount(ctx, parent, size, { loop }) {
    const box = inlineSvg('rxc-', size, loop ? '' : 'rxc-once');
    parent.appendChild(box);
    return { ready: nextPaint(), destroy() { box.remove(); } };
  },
};

// ---------- code only: Web Animations API ----------
export const waapiFormat = {
  prepare: () => ({ keys: waapiKeyframes() }),
  release() {},
  mount(ctx, parent, size, { loop }) {
    const box = inlineSvg('rxw-', size);
    parent.appendChild(box);
    const timing = { duration: DURATION * 1000, iterations: loop ? Infinity : 1, fill: 'forwards' };
    const groups = [box.querySelector('.rxw-h'), ...box.querySelectorAll('.rxw-p')];
    for (const g of groups) { g.style.transformBox = 'view-box'; g.style.transformOrigin = '0 0'; }
    groups.slice(1).forEach((g) => { g.style.opacity = '0'; });
    const anims = [
      groups[0].animate(ctx.keys.heart, timing),
      ...groups.slice(1).map((g, n) => g.animate(ctx.keys.dots[n], timing)),
    ];
    return { ready: nextPaint(), destroy() { anims.forEach((a) => a.cancel()); box.remove(); } };
  },
};

// ---------- dotLottie: ThorVG (wasm) player, main thread or shared worker ----------
function dotLottieFormat(Player, extra = {}) {
  return {
    // freezeOnOffscreen is on by default: offscreen instances stop rendering.
    freezesOffscreen: true,
    supported: () => Player !== DotLottieWorker || typeof OffscreenCanvas !== 'undefined',
    prepare: (src) => ({ bytes: src.bytes, frames: 0 }),
    release() {},
    mount(ctx, parent, size, { loop }) {
      const canvas = document.createElement('canvas');
      canvas.style.width = canvas.style.height = `${size}px`;
      canvas.width = canvas.height = Math.round(size * devicePixelRatio);
      parent.appendChild(canvas);
      const player = new Player({
        canvas, autoplay: true, loop,
        data: ctx.bytes.slice().buffer,
        renderConfig: { devicePixelRatio },
        ...extra,
      });
      if (!ctx.sampled) {
        ctx.sampled = true;
        player.addEventListener('frame', () => { ctx.frames++; });
      }
      const ready = new Promise((res, rej) => {
        player.addEventListener('load', () => res());
        player.addEventListener('loadError', (e) => rej(new Error(e?.error?.message || 'dotLottie loadError')));
      });
      return { ready, destroy() { player.destroy(); canvas.remove(); } };
    },
  };
}
export const dotLottieMain = dotLottieFormat(DotLottie);
export const dotLottieWorker = dotLottieFormat(DotLottieWorker, { workerId: 'bench' });

// ---------- TGS: gzipped Lottie → DecompressionStream → lottie-web canvas ----------
async function gunzipJson(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}

export const tgsFormat = {
  prepare: (src) => ({ bytes: src.bytes, frames: 0 }),
  release() {},
  mount(ctx, parent, size, { loop }) {
    const box = document.createElement('div');
    box.style.width = box.style.height = `${size}px`;
    parent.appendChild(box);
    let anim = null, gone = false;
    // Every instance gunzips + parses its own copy, as with the plain Lottie rows.
    const ready = gunzipJson(ctx.bytes).then((data) => {
      if (gone) return;
      anim = lottie.loadAnimation({
        container: box, renderer: 'canvas', loop, autoplay: true, animationData: data,
        rendererSettings: { dpr: devicePixelRatio, clearCanvas: true },
      });
      sampleFrames(ctx, anim);
      return new Promise((res) => (anim.isLoaded ? res() : anim.addEventListener('DOMLoaded', res)));
    });
    return { ready, destroy() { gone = true; anim?.destroy(); box.remove(); } };
  },
};

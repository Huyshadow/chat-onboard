// Format adapters. Each one mounts a single animated reaction and reports its first frame.
//   prepare(source) -> ctx         (once per run: blob URL / parsed bytes)
//   mount(ctx, parent, sizePx, { loop }) -> { ready: Promise, destroy() }
//   release(ctx)                   (once per run: revoke blob URLs)
import lottie from 'lottie-web';
import { lottieWorkerFormat, sampleFrames } from './worker-formats.js';
import { spriteFormat, cssFormat, waapiFormat, dotLottieMain, dotLottieWorker, tgsFormat } from './extra-formats.js';

const blobCtx = (mime) => ({
  prepare: (src) => ({ url: URL.createObjectURL(new Blob([src.bytes], { type: mime })) }),
  release: (ctx) => URL.revokeObjectURL(ctx.url),
});

function imgFormat(mime) {
  return {
    ...blobCtx(mime),
    mount(ctx, parent, size) {
      const img = new Image(size, size);
      img.decoding = 'async';
      img.src = ctx.url;
      parent.appendChild(img);
      return {
        // decode() resolves once the first frame is decoded and ready to paint.
        ready: img.decode(),
        destroy() { img.removeAttribute('src'); img.remove(); },
      };
    },
  };
}

function lottieFormat(renderer) {
  return {
    prepare: (src) => ({ text: new TextDecoder().decode(src.bytes), frames: 0 }),
    release() {},
    mount(ctx, parent, size, { loop }) {
      const box = document.createElement('div');
      box.style.width = box.style.height = `${size}px`;
      parent.appendChild(box);
      // lottie-web mutates animationData, so every instance parses its own copy
      // (a real app has to clone a cached object the same way).
      const anim = lottie.loadAnimation({
        container: box, renderer, loop, autoplay: true,
        animationData: JSON.parse(ctx.text),
        rendererSettings: renderer === 'canvas'
          ? { dpr: devicePixelRatio, clearCanvas: true }
          : { progressiveLoad: false },
      });
      sampleFrames(ctx, anim);
      return {
        ready: new Promise((res) => (anim.isLoaded ? res() : anim.addEventListener('DOMLoaded', res))),
        destroy() { anim.destroy(); box.remove(); },
      };
    },
  };
}

let riveModule;
async function loadRive() {
  if (!riveModule) {
    const [mod, wasm] = await Promise.all([
      import('@rive-app/canvas'),
      import('@rive-app/canvas/rive.wasm?url'),
    ]);
    // Serve the wasm locally so a phone on the LAN does not need the CDN.
    mod.RuntimeLoader.setWasmUrl(wasm.default);
    riveModule = mod;
  }
  return riveModule;
}

const riveFormat = {
  async prepare(src) { return { rive: await loadRive(), buffer: src.bytes.buffer.slice(0) }; },
  release() {},
  mount(ctx, parent, size) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = Math.round(size * devicePixelRatio);
    canvas.style.width = canvas.style.height = `${size}px`;
    parent.appendChild(canvas);
    let r;
    const ready = new Promise((res, rej) => {
      r = new ctx.rive.Rive({ buffer: ctx.buffer, canvas, autoplay: true, onLoad: res, onLoadError: rej });
    });
    return { ready, destroy() { r.cleanup(); canvas.remove(); } };
  },
};

function videoFormat(mime) {
  return {
    ...blobCtx(mime.split(';')[0]),
    supported: () => document.createElement('video').canPlayType(mime) !== '',
    mount(ctx, parent, size, { loop }) {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      v.loop = loop;
      v.width = v.height = size;
      v.src = ctx.url;
      parent.appendChild(v);
      const ready = new Promise((res) => {
        if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => res());
        else v.addEventListener('loadeddata', () => res(), { once: true });
      });
      v.play().catch(() => {});
      return {
        ready,
        destroy() { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); },
      };
    },
  };
}

// `source` = which asset file the format reads; Lottie's renderers share one file.
// `source: null` = code only (no file).
export const SOURCES = {
  gif: { file: 'reaction.gif', accept: '.gif' },
  webp: { file: 'reaction.webp', accept: '.webp' },
  apng: { file: 'reaction.apng', accept: '.apng,.png' },
  avif: { file: 'reaction.avif', accept: '.avif' },
  sprite: { file: 'reaction-sprite.png', accept: '.png,.webp' },
  svg: { file: 'reaction.svg', accept: '.svg' },
  lottie: { file: 'reaction.json', accept: '.json' },
  dotlottie: { file: 'reaction.lottie', accept: '.lottie' },
  tgs: { file: 'reaction.tgs', accept: '.tgs' },
  rive: { file: 'reaction.riv', accept: '.riv' },
  webm: { file: 'reaction.webm', accept: '.webm' },
  mp4: { file: 'reaction.mp4', accept: '.mp4' },
};

export const FORMATS = [
  // Raster images
  { id: 'gif', group: 'raster', label: 'GIF', source: 'gif', ...imgFormat('image/gif') },
  { id: 'webp', group: 'raster', label: 'Animated WebP', source: 'webp', ...imgFormat('image/webp') },
  { id: 'apng', group: 'raster', label: 'APNG', source: 'apng', ...imgFormat('image/apng') },
  { id: 'avif', group: 'raster', label: 'Animated AVIF', source: 'avif', ...imgFormat('image/avif') },
  { id: 'sprite', group: 'raster', label: 'Sprite sheet (CSS steps)', source: 'sprite', ...spriteFormat },
  // Vector
  { id: 'svg', group: 'vector', label: 'SVG (CSS)', source: 'svg', ...imgFormat('image/svg+xml') },
  // Animation data (needs a player)
  { id: 'lottie-svg', group: 'player', label: 'Lottie svg', source: 'lottie', ...lottieFormat('svg') },
  { id: 'lottie-canvas', group: 'player', label: 'Lottie canvas', source: 'lottie', ...lottieFormat('canvas') },
  { id: 'lottie-worker', group: 'player', label: 'Lottie worker', source: 'lottie', ...lottieWorkerFormat },
  { id: 'dotlottie', group: 'player', label: 'dotLottie (ThorVG)', source: 'dotlottie', ...dotLottieMain },
  { id: 'dotlottie-worker', group: 'player', label: 'dotLottie worker', source: 'dotlottie', ...dotLottieWorker },
  { id: 'tgs', group: 'player', label: 'TGS (gunzip + Lottie canvas)', source: 'tgs', ...tgsFormat },
  { id: 'rive', group: 'player', label: 'Rive', source: 'rive', ...riveFormat },
  // Video
  { id: 'webm', group: 'video', label: 'WebM VP9α', source: 'webm', ...videoFormat('video/webm; codecs="vp9"') },
  { id: 'mp4', group: 'video', label: 'MP4 H.264', source: 'mp4', ...videoFormat('video/mp4; codecs="avc1.42E01E"') },
  // No file (code only)
  { id: 'css', group: 'code', label: 'CSS keyframes (inline SVG)', source: null, ...cssFormat },
  { id: 'waapi', group: 'code', label: 'Web Animations API', source: null, ...waapiFormat },
];

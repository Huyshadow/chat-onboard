// Generates the reaction animation in every format from scripts/timeline.mjs.
//   node scripts/generate-assets.mjs
// Output: assets/reaction.{json,lottie,tgs,svg,riv,gif,webp,apng,avif,webm,mp4} + reaction-sprite.png. The .riv is written without the Rive
// editor; replace it with a designer export (same path, or the page's file picker) when you have one.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { gzipSync, deflateRawSync, crc32 } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createCanvas, Path2D } from '@napi-rs/canvas';
import gifenc from 'gifenc';
import ffmpeg from 'ffmpeg-static';
import * as T from './timeline.mjs';

const { GIFEncoder, quantize, applyPalette } = gifenc;
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets');
const LOTTIE_FPS = 60;
const GIF_FPS = 25; // also WebP / APNG / AVIF / sprite sheet, so the raster rows compare like for like
const VIDEO_FPS = 60;

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

// ---------- Lottie ----------
function lottieKeys(keys, toValue, easing = T.EASE_IN_OUT) {
  return keys.map((k, n) => ({
    t: Math.round(k.t * LOTTIE_FPS),
    s: toValue(k.v),
    ...(n < keys.length - 1 && {
      o: { x: easing[0], y: easing[1] },
      i: { x: easing[2], y: easing[3] },
    }),
  }));
}
const staticProp = (k) => ({ a: 0, k });
const groupTransform = {
  ty: 'tr', p: staticProp([0, 0]), a: staticProp([0, 0]), s: staticProp([100, 100]),
  r: staticProp(0), o: staticProp(100), sk: staticProp(0), sa: staticProp(0),
};
const fill = (hex) => ({ ty: 'fl', c: staticProp([...rgb(hex), 1]), o: staticProp(100), r: 1 });
const OP = T.DURATION * LOTTIE_FPS;

function buildLottie() {
  const heart = {
    ddd: 0, ind: 1, ty: 4, nm: 'heart', sr: 1, ao: 0, ip: 0, op: OP, st: 0, bm: 0,
    ks: {
      o: staticProp(100),
      r: { a: 1, k: lottieKeys(T.heartRotation, (v) => [v]) },
      p: staticProp([...T.HEART_CENTER, 0]),
      a: staticProp([0, 0, 0]),
      s: { a: 1, k: lottieKeys(T.heartScale, (v) => [v * 100, v * 100, 100]) },
    },
    shapes: [{
      ty: 'gr', nm: 'heart',
      it: [{ ty: 'sh', ks: staticProp({ c: true, ...T.heartPath }) }, fill(T.HEART_COLOR), groupTransform],
    }],
  };
  const burst = (from, to) => [{ t: T.BURST_START, v: from }, { t: T.BURST_END, v: to }];
  const particles = T.particles.map((p, n) => ({
    ddd: 0, ind: n + 2, ty: 4, nm: `particle ${n}`, sr: 1, ao: 0, st: 0, bm: 0,
    ip: Math.round(T.BURST_START * LOTTIE_FPS), op: Math.round(T.BURST_END * LOTTIE_FPS),
    ks: {
      o: { a: 1, k: lottieKeys(burst(100, 0), (v) => [v], T.EASE_OUT) },
      r: staticProp(0),
      p: {
        a: 1,
        k: lottieKeys(burst(0, 1), (f) => [T.BURST_CENTER[0] + p.dx * f, T.BURST_CENTER[1] + p.dy * f, 0], T.EASE_OUT),
      },
      a: staticProp([0, 0, 0]),
      s: { a: 1, k: lottieKeys(burst(100, T.PARTICLE_END_SCALE * 100), (v) => [v, v, 100], T.EASE_OUT) },
    },
    shapes: [{
      ty: 'gr', nm: 'dot',
      it: [
        { ty: 'el', p: staticProp([0, 0]), s: staticProp([T.PARTICLE_RADIUS * 2, T.PARTICLE_RADIUS * 2]) },
        fill(p.color), groupTransform,
      ],
    }],
  }));
  // First layer is drawn on top, so the heart goes first.
  return {
    v: '5.7.0', fr: LOTTIE_FPS, ip: 0, op: OP, w: T.SIZE, h: T.SIZE, nm: 'reaction', ddd: 0,
    assets: [], layers: [heart, ...particles],
  };
}

// ---------- SVG with CSS keyframes ----------
function buildSvg() {
  const { css, body } = T.svgParts();
  return `<svg xmlns="http://www.w3.org/2000/svg" class="r" viewBox="0 0 ${T.SIZE} ${T.SIZE}" width="${T.SIZE}" height="${T.SIZE}">` +
    `<style>${css}</style>${body}</svg>\n`;
}

// ---------- Rive ----------
// Written straight to the .riv binary format (rive-runtime: runtime_header.hpp, file.cpp,
// include/rive/generated/*_base.hpp for the keys). Each object is a varuint type key, then
// (varuint property key, value) pairs, then 0. Object ids are indices into the artboard's
// object list (artboard = 0, then components and interpolators in stream order).
const RIVE = {
  backboard: 23, artboard: 1, shape: 3, pointsPath: 16, detachedVertex: 6, ellipse: 4,
  fill: 20, solidColor: 18, cubicEase: 28, linearAnimation: 31, keyedObject: 25,
  keyedProperty: 26, keyFrameDouble: 30,
};
const P = {
  name: 4, parentId: 5, width: 7, height: 8, x: 13, y: 14, rotation: 15, scaleX: 16, scaleY: 17,
  opacity: 18, vx: 24, vy: 25, isClosed: 32, inRotation: 84, inDistance: 85, outRotation: 86,
  outDistance: 87, ellipseW: 20, ellipseH: 21, color: 37, animName: 55, fps: 56, duration: 57,
  speed: 58, loop: 59, objectId: 51, propertyKey: 53, frame: 67, interpolationType: 68,
  interpolatorId: 69, value: 70, x1: 63, y1: 64, x2: 65, y2: 66,
};
const HOLD = 0, CUBIC = 2;

class RiveWriter {
  bytes = [];
  varuint(n) { do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; this.bytes.push(b); } while (n); }
  f32(v) { const b = Buffer.alloc(4); b.writeFloatLE(v); this.bytes.push(...b); }
  u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); this.bytes.push(...b); }
  str(s) { const b = Buffer.from(s, 'utf8'); this.varuint(b.length); this.bytes.push(...b); }
  // props: [key, kind, value], kind = 'u' varuint | 'f' float32 | 'c' color | 's' string | 'b' bool
  object(type, props = []) {
    this.varuint(type);
    for (const [key, kind, v] of props) {
      this.varuint(key);
      if (kind === 'u') this.varuint(v);
      else if (kind === 'f') this.f32(v);
      else if (kind === 'c') this.u32(v);
      else if (kind === 's') this.str(v);
      else if (kind === 'b') this.bytes.push(v ? 1 : 0);
    }
    this.varuint(0);
  }
}

const argb = (hex) => (0xff000000 | parseInt(hex.slice(1), 16)) >>> 0;
const rad = (deg) => (deg * Math.PI) / 180;

function buildRive() {
  const w = new RiveWriter();
  w.bytes.push(...Buffer.from('RIVE'));
  w.varuint(7); // major version
  w.varuint(0); // minor version
  w.varuint(0); // file id
  w.varuint(0); // empty table of contents: every key used here is known to the runtime
  w.object(RIVE.backboard);

  // Artboard object list, built in order so the indices are the ids.
  const objects = [];
  const add = (type, props) => { objects.push({ type, props }); return objects.length - 1; };
  add(RIVE.artboard, [[P.name, 's', 'reaction'], [P.width, 'f', T.SIZE], [P.height, 'f', T.SIZE]]);

  const fillWith = (parent, hex) => {
    const fill = add(RIVE.fill, [[P.parentId, 'u', parent]]);
    add(RIVE.solidColor, [[P.parentId, 'u', fill], [P.color, 'c', argb(hex)]]);
  };

  const heart = add(RIVE.shape, [[P.name, 's', 'heart'], [P.parentId, 'u', 0],
    [P.x, 'f', T.HEART_CENTER[0]], [P.y, 'f', T.HEART_CENTER[1]]]);
  const path = add(RIVE.pointsPath, [[P.parentId, 'u', heart], [P.isClosed, 'b', true]]);
  const { v, i, o } = T.heartPath;
  v.forEach(([x, y], k) => add(RIVE.detachedVertex, [
    [P.parentId, 'u', path], [P.vx, 'f', x], [P.vy, 'f', y],
    [P.inRotation, 'f', Math.atan2(i[k][1], i[k][0])], [P.inDistance, 'f', Math.hypot(...i[k])],
    [P.outRotation, 'f', Math.atan2(o[k][1], o[k][0])], [P.outDistance, 'f', Math.hypot(...o[k])],
  ]));
  fillWith(heart, T.HEART_COLOR);

  // Rive draws earlier objects in front, so the heart goes before the particles.
  const particleIds = T.particles.map((p, n) => {
    const shape = add(RIVE.shape, [[P.name, 's', `particle ${n}`], [P.parentId, 'u', 0],
      [P.x, 'f', T.BURST_CENTER[0]], [P.y, 'f', T.BURST_CENTER[1]], [P.opacity, 'f', 0]]);
    add(RIVE.ellipse, [[P.parentId, 'u', shape], [P.ellipseW, 'f', T.PARTICLE_RADIUS * 2], [P.ellipseH, 'f', T.PARTICLE_RADIUS * 2]]);
    fillWith(shape, p.color);
    return shape;
  });

  const ease = (e) => add(RIVE.cubicEase, [[P.x1, 'f', e[0]], [P.y1, 'f', e[1]], [P.x2, 'f', e[2]], [P.y2, 'f', e[3]]]);
  const easeInOut = ease(T.EASE_IN_OUT);
  const easeOut = ease(T.EASE_OUT);

  for (const ob of objects) w.object(ob.type, ob.props);

  w.object(RIVE.linearAnimation, [[P.animName, 's', 'reaction'], [P.fps, 'u', LOTTIE_FPS],
    [P.duration, 'u', OP], [P.speed, 'f', 1], [P.loop, 'u', 1]]);
  const frame = (t) => Math.round(t * LOTTIE_FPS);
  // keys: [{ frame, value, interp, interpolator }]
  const keyed = (objectId, props) => {
    w.object(RIVE.keyedObject, [[P.objectId, 'u', objectId]]);
    for (const [prop, keys] of props) {
      w.object(RIVE.keyedProperty, [[P.propertyKey, 'u', prop]]);
      for (const k of keys) {
        w.object(RIVE.keyFrameDouble, [[P.frame, 'u', k.frame], [P.interpolationType, 'u', k.interp],
          ...(k.interp === CUBIC ? [[P.interpolatorId, 'u', k.interpolator]] : []), [P.value, 'f', k.value]]);
      }
    }
  };
  const fromTimeline = (keys, map) => keys.map((k) => ({ frame: frame(k.t), value: map(k.v), interp: CUBIC, interpolator: easeInOut }));
  keyed(heart, [
    [P.rotation, fromTimeline(T.heartRotation, rad)],
    [P.scaleX, fromTimeline(T.heartScale, (s) => s)],
    [P.scaleY, fromTimeline(T.heartScale, (s) => s)],
  ]);
  const s0 = frame(T.BURST_START), s1 = frame(T.BURST_END);
  const burst = (from, to) => [
    { frame: 0, value: from, interp: HOLD },
    { frame: s0, value: from, interp: CUBIC, interpolator: easeOut },
    { frame: s1, value: to, interp: HOLD },
  ];
  T.particles.forEach((p, n) => keyed(particleIds[n], [
    [P.opacity, [{ frame: 0, value: 0, interp: HOLD }, { frame: s0, value: 1, interp: CUBIC, interpolator: easeOut }, { frame: s1, value: 0, interp: HOLD }]],
    [P.x, burst(T.BURST_CENTER[0], T.BURST_CENTER[0] + p.dx)],
    [P.y, burst(T.BURST_CENTER[1], T.BURST_CENTER[1] + p.dy)],
    [P.scaleX, burst(1, T.PARTICLE_END_SCALE)],
    [P.scaleY, burst(1, T.PARTICLE_END_SCALE)],
  ]));
  return Uint8Array.from(w.bytes);
}

// ---------- dotLottie (.lottie) and Telegram sticker (.tgs) ----------
// .lottie = zip with manifest.json + a/<id>.json (dotLottie v2 layout).
function zip(files) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const packed = deflateRawSync(data, { level: 9 });
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(8, 8);
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(crc, 16); dir.writeUInt32LE(packed.length, 20); dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28); dir.writeUInt32LE(offset, 42);
    local.push(head, nameBuf, packed);
    central.push(dir, nameBuf);
    offset += head.length + nameBuf.length + packed.length;
  }
  const dirSize = central.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(dirSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}
const buildDotLottie = (lottie) => zip({
  'manifest.json': JSON.stringify({ version: '2', generator: 'animation-formats-bench', animations: [{ id: 'reaction' }] }),
  'a/reaction.json': JSON.stringify(lottie),
});
// TGS = gzipped Lottie with "tgs": 1. Real stickers must be 512x512; this keeps our 128 canvas
// so every format draws the same thing.
const buildTgs = (lottie) => gzipSync(JSON.stringify({ tgs: 1, ...lottie }), { level: 9 });

// ---------- Raster frames ----------
const heart2d = new Path2D(T.heartSvgPath());
function renderFrame(ctx, time, background) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, T.SIZE, T.SIZE);
  if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, T.SIZE, T.SIZE); }
  const st = T.stateAt(time);
  for (const p of st.particles) {
    if (!p.visible) continue;
    ctx.globalAlpha = p.opacity;
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, T.PARTICLE_RADIUS * p.scale, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  ctx.translate(...T.HEART_CENTER);
  ctx.rotate((st.heart.rotation * Math.PI) / 180);
  ctx.scale(st.heart.scale, st.heart.scale);
  ctx.fillStyle = T.HEART_COLOR;
  ctx.fill(heart2d);
}

function buildGif() {
  const canvas = createCanvas(T.SIZE, T.SIZE);
  const ctx = canvas.getContext('2d');
  const n = T.DURATION * GIF_FPS;
  const frames = [];
  for (let f = 0; f < n; f++) {
    renderFrame(ctx, f / GIF_FPS);
    const data = new Uint8ClampedArray(ctx.getImageData(0, 0, T.SIZE, T.SIZE).data);
    // 1-bit transparency: alpha is either 0 or 255.
    for (let i = 3; i < data.length; i += 4) data[i] = data[i] >= 128 ? 255 : 0;
    frames.push(data);
  }
  const all = new Uint8ClampedArray(frames.length * frames[0].length);
  frames.forEach((d, i) => all.set(d, i * d.length));
  const palette = quantize(all, 256, { format: 'rgba4444', oneBitAlpha: true, clearAlpha: true, clearAlphaColor: 0 });
  const transparentIndex = palette.findIndex((c) => c[3] === 0);
  const gif = GIFEncoder();
  frames.forEach((d, i) => gif.writeFrame(applyPalette(d, palette, 'rgba4444'), T.SIZE, T.SIZE, {
    palette: i === 0 ? palette : undefined,
    delay: 1000 / GIF_FPS,
    transparent: true,
    transparentIndex,
    dispose: 2,
    repeat: 0,
  }));
  gif.finish();
  return gif.bytes();
}

async function buildVideos() {
  const dir = await mkdtemp(join(tmpdir(), 'reaction-frames-'));
  try {
    const canvas = createCanvas(T.SIZE, T.SIZE);
    const ctx = canvas.getContext('2d');
    const n = T.DURATION * VIDEO_FPS;
    for (let f = 0; f < n; f++) {
      const name = String(f).padStart(4, '0');
      renderFrame(ctx, f / VIDEO_FPS);
      await writeFile(join(dir, `a${name}.png`), await canvas.encode('png'));
      renderFrame(ctx, f / VIDEO_FPS, '#ffffff');
      await writeFile(join(dir, `w${name}.png`), await canvas.encode('png'));
    }
    const run = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
    run(['-framerate', `${VIDEO_FPS}`, '-i', join(dir, 'a%04d.png'),
      '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '30', '-b:v', '0', '-auto-alt-ref', '0',
      '-an', join(OUT, 'reaction.webm')]);
    run(['-framerate', `${VIDEO_FPS}`, '-i', join(dir, 'w%04d.png'),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-preset', 'slow', '-movflags', '+faststart',
      '-an', join(OUT, 'reaction.mp4')]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Animated WebP / APNG / AVIF (full alpha) and a sprite sheet, all 25 fps from the same frames.
async function buildRasterAnimations() {
  const dir = await mkdtemp(join(tmpdir(), 'reaction-raster-'));
  try {
    const canvas = createCanvas(T.SIZE, T.SIZE);
    const ctx = canvas.getContext('2d');
    const n = T.DURATION * GIF_FPS;
    const strip = createCanvas(T.SIZE * n, T.SIZE);
    const sctx = strip.getContext('2d');
    for (let f = 0; f < n; f++) {
      renderFrame(ctx, f / GIF_FPS);
      await writeFile(join(dir, `r${String(f).padStart(4, '0')}.png`), await canvas.encode('png'));
      sctx.drawImage(canvas, f * T.SIZE, 0);
    }
    await writeFile(join(OUT, 'reaction-sprite.png'), await strip.encode('png'));
    const input = ['-framerate', `${GIF_FPS}`, '-i', join(dir, 'r%04d.png')];
    const run = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...input, ...args]);
    run(['-plays', '0', '-f', 'apng', join(OUT, 'reaction.apng')]);
    run(['-c:v', 'libwebp_anim', '-pix_fmt', 'yuva420p', '-quality', '80', '-loop', '0', join(OUT, 'reaction.webp')]);
    // AVIF alpha is a second (grayscale) AV1 stream next to the colour stream.
    run(['-filter_complex', '[0:v]split[c][a];[c]format=yuv420p[cc];[a]alphaextract,format=gray[al]',
      '-map', '[cc]', '-map', '[al]', '-c:v', 'libaom-av1', '-crf', '32', '-cpu-used', '6',
      '-still-picture', '0', '-loop', '0', join(OUT, 'reaction.avif')]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const lottieData = buildLottie();
await writeFile(join(OUT, 'reaction.json'), JSON.stringify(lottieData));
await writeFile(join(OUT, 'reaction.lottie'), buildDotLottie(lottieData));
await writeFile(join(OUT, 'reaction.tgs'), buildTgs(lottieData));
await writeFile(join(OUT, 'reaction.svg'), buildSvg());
await writeFile(join(OUT, 'reaction.gif'), buildGif());
await writeFile(join(OUT, 'reaction.riv'), buildRive());
await buildVideos();
await buildRasterAnimations();
console.log('wrote assets/reaction.{json,lottie,tgs,svg,riv,gif,webp,apng,avif,webm,mp4} + reaction-sprite.png');

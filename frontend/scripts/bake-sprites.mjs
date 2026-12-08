// js-sprite (renderer benchmark): bakes each Lottie clip of an imported reaction folder into ONE WebP sprite sheet plus a
// manifest, `<key>/<clip>.sprite.webp` + `<key>/<clip>.sprite.json` = { frames, fps, columns, cell }. Every frame is drawn by
// lottie-web's canvas renderer in headless Chromium (Playwright) at `cell` = 2 × the 112 px big size, in rows of `columns`.
// Called by `import-reaction-assets.mjs --format sprite`; prints the sheet bytes and the decoded bytes (w × h × 4) per clip.
// BAKE_SPRITES_FAKE=1 (tests) writes a 1 × 1 placeholder sheet instead of launching a browser.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export const CELL = 224;
const CLIPS = ['hover', 'center', 'around', 'effect', 'activate'];
// A 1 × 1 lossless WebP.
const PLACEHOLDER = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');

const metaOf = (json) => {
  const frames = Math.max(1, Math.round((json.op ?? 1) - (json.ip ?? 0)));
  return { frames, fps: json.fr ?? 60, columns: Math.ceil(Math.sqrt(frames)), cell: CELL };
};

export async function bakeSprites(dest, { fake = process.env.BAKE_SPRITES_FAKE === '1' } = {}) {
  const jobs = [];
  for (const key of readdirSync(dest)) {
    const dir = path.join(dest, key);
    if (!statSync(dir).isDirectory()) continue;
    for (const clip of CLIPS) {
      const file = path.join(dir, `${clip}.json`);
      try {
        const text = readFileSync(file, 'utf8');
        jobs.push({ key, clip, dir, text, meta: metaOf(JSON.parse(text)) });
      } catch {
        // no such clip for this key
      }
    }
  }
  const draw = fake ? null : await openBrowser();
  try {
    for (const job of jobs) {
      const sheet = draw ? await draw(job.text, job.meta) : PLACEHOLDER;
      const rows = Math.ceil(job.meta.frames / job.meta.columns);
      writeFileSync(path.join(job.dir, `${job.clip}.sprite.webp`), sheet);
      writeFileSync(path.join(job.dir, `${job.clip}.sprite.json`), `${JSON.stringify(job.meta)}\n`);
      const decoded = job.meta.columns * CELL * rows * CELL * 4;
      console.log(`${job.key}/${job.clip}: sheet ${sheet.length} B, decoded ${decoded} B (${job.meta.frames} frames)`);
    }
  } finally {
    await draw?.close();
  }
}

async function openBrowser() {
  const require = createRequire(import.meta.url);
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent('<!doctype html><body style="margin:0"></body>');
  await page.addScriptTag({ path: require.resolve('lottie-web/build/player/lottie_canvas.min.js') });
  const draw = async (text, meta) => {
    // Runs in the headless page, where document and window exist.
    /* global document, window */
    const dataUrl = await page.evaluate(async ({ text, meta }) => {
      const rows = Math.ceil(meta.frames / meta.columns);
      const sheet = document.createElement('canvas');
      sheet.width = meta.columns * meta.cell;
      sheet.height = rows * meta.cell;
      const out = sheet.getContext('2d');
      const box = document.createElement('div');
      box.style.cssText = `width:${meta.cell}px;height:${meta.cell}px`;
      document.body.append(box);
      const anim = window.lottie.loadAnimation({ container: box, renderer: 'canvas', loop: false, autoplay: false, animationData: JSON.parse(text) });
      await new Promise((resolve) => (anim.isLoaded ? resolve() : anim.addEventListener('DOMLoaded', resolve)));
      const frameCanvas = box.querySelector('canvas');
      for (let i = 0; i < meta.frames; i++) {
        anim.goToAndStop(i, true);
        out.drawImage(frameCanvas, (i % meta.columns) * meta.cell, Math.floor(i / meta.columns) * meta.cell, meta.cell, meta.cell);
      }
      anim.destroy();
      box.remove();
      return sheet.toDataURL('image/webp', 0.9);
    }, { text, meta });
    return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
  };
  draw.close = () => browser.close();
  return draw;
}

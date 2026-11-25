#!/usr/bin/env node
// Copies the Telegram stand-in reaction animations into the gitignored src/renderer/assets/reactions/<key>/.
// The team's own animations replace them later by file name (the drop-in contract), so nothing here is committed.
//
//   node scripts/import-reaction-assets.mjs [--src <dir>] [--dest <dir>]
//
// A missing source file is a warning; the app then falls back to the static image or the glyph. Exits 1 only when
// --src does not exist.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Seeded react key → Telegram reaction folder (Telegram has no 😆 or 😮; these are the closest). */
const MAPPING = {
  like: '02_Thumbs_Up',
  heart: '01_Red_Heart',
  haha: '07_Beaming_Face',
  wow: '14_Star_Struck',
  sad: '12_Crying_Face',
  angry: '11_Face_with_Symbols_on_Mouth',
};
const JSONS = ['hover.json', 'center.json', 'around.json', 'effect.json', 'activate.json'];

function option(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : fallback;
}

const src = option('--src', path.join(os.homedir(), 'Desktop/Onboarding_Project/telegram-lottie-v7.4.4/reactions'));
const dest = option('--dest', path.resolve(here, '../src/renderer/assets/reactions'));

if (!existsSync(src)) {
  console.error(`import-reaction-assets: source folder not found: ${src}`);
  process.exit(1);
}

for (const [key, dir] of Object.entries(MAPPING)) {
  const files = [['idle.webp', path.join(src, dir, 'idle.webp')], ...JSONS.map((f) => [f, path.join(src, 'json', dir, f)])];
  let copied = 0;
  for (const [name, from] of files) {
    if (!existsSync(from)) {
      console.warn(`warning: missing ${key}/${name} (${from})`);
      continue;
    }
    mkdirSync(path.join(dest, key), { recursive: true });
    copyFileSync(from, path.join(dest, key, name));
    copied += 1;
  }
  console.log(`${key} <- ${dir}: ${copied}/${files.length} files`);
}

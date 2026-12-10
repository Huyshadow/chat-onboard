#!/usr/bin/env node
// Copies the Telegram stand-in reaction animations into the gitignored src/renderer/assets/reactions/<key>/.
// The team's own animations replace them later by file name (the drop-in contract), so nothing here is committed.
//
//   node scripts/import-reaction-assets.mjs [--format lottie|svg|sprite] [--src <dir>] [--dest <dir>]
//
// Two formats (default lottie), and the folder always holds exactly one of them, so a run is never a mix:
//   lottie  idle.webp + the five Lottie JSON files per key, copied from the Telegram folder (--src).
//   svg     ONLY idle.svg for the bar's six keys, generated here (no network, no --src): a plain vector face, drawn by <img> like
//           the webp. The other keys have no drawing, so they show their glyph.
//           It has no Lottie JSON, so nothing animates: the SVG run of the OKR suite measures the still icons.
// Either way the folder is cleared of every key first, and `<dest>/.format` (at the root, so the build's `*/*` glob never
// picks it up) records which one is there; scripts/okr/common.sh reads it to know whether a re-import and a clean build are due.
//
// A missing lottie source file is a warning; the app then falls back to the static image or the glyph. Exits 1 when --src does
// not exist (lottie) or --format is unknown.
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bakeSprites } from './bake-sprites.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Seeded react key → Telegram reaction folder (Telegram has no 😆 or 😮; these are the closest). */
const MAPPING = {
  like: '02_Thumbs_Up',
  heart: '01_Red_Heart',
  haha: '07_Beaming_Face',
  wow: '14_Star_Struck',
  sad: '12_Crying_Face',
  angry: '11_Face_with_Symbols_on_Mouth',
  dislike: '03_Thumbs_Down',
  fire: '04_Fire',
  adore: '05_Smiling_Face_with_Hearts',
  clap: '06_Clapping_Hands',
  thinking: '08_Thinking_Face',
  mindblown: '09_Exploding_Head',
  scream: '10_Screaming_Face',
  party: '13_Party_Popper',
  vomit: '15_Face_Vomiting',
  poo: '16_Pile_of_Poo',
  pray: '17_Folded_Hands',
  ok: '18_Okay',
  peace: '19_Dove_of_Peace',
  clown: '20_Clown_Face',
  yawn: '21_Yawning_Face',
  woozy: '22_Woozy_Face',
  loveeyes: '23_Smiling_Face_with_Heart_Eyes',
  whale: '24_Whale',
  heartfire: '25_Heart_on_Fire',
  moon: '26_New_Moon_Face',
};
const JSONS = ['hover.json', 'center.json', 'around.json', 'effect.json', 'activate.json'];

function option(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : fallback;
}

/**
 * One 64x64 face (or glyph) per key: flat colours, no gradients, no script, no external reference, well under 1 KB each.
 * The <img> element renders it as an image, which never runs script, so these stay safe even if replaced by someone's own files.
 */
const SVG_HEAD = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">';
const FACE = '<circle cx="32" cy="32" r="29" fill="#FFCA28"/>';
const INK = '#5D4037';
const SVGS = {
  like: `${SVG_HEAD}<circle cx="32" cy="32" r="29" fill="#4C9AFF"/><rect x="13" y="28" width="9" height="22" rx="2" fill="#fff"/>`
    + '<path d="M26 30 L34 13 C39 13 42 18 40 24 L39 28 H50 C54 28 56 31 55 35 L52 46 C51 50 48 52 44 52 H26 Z" fill="#fff"/></svg>',
  heart: `${SVG_HEAD}<path d="M32 56 C8 40 6 22 17 15 C24 11 30 15 32 20 C34 15 40 11 47 15 C58 22 56 40 32 56 Z" fill="#E53935"/></svg>`,
  haha: `${SVG_HEAD}${FACE}<path d="M17 25 Q22 17 27 25 M37 25 Q42 17 47 25" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"/>`
    + `<path d="M16 35 Q32 58 48 35 Z" fill="${INK}"/></svg>`,
  wow: `${SVG_HEAD}${FACE}<circle cx="22" cy="26" r="4" fill="${INK}"/><circle cx="42" cy="26" r="4" fill="${INK}"/>`
    + `<ellipse cx="32" cy="45" rx="7" ry="9" fill="${INK}"/></svg>`,
  sad: `${SVG_HEAD}${FACE}<circle cx="22" cy="27" r="3.5" fill="${INK}"/><circle cx="42" cy="27" r="3.5" fill="${INK}"/>`
    + `<path d="M21 48 Q32 38 43 48" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"/>`
    + '<path d="M22 33 Q18 40 22 42 Q26 40 22 33 Z" fill="#4FC3F7"/></svg>',
  angry: `${SVG_HEAD}<circle cx="32" cy="32" r="29" fill="#EF5350"/><path d="M14 20 L27 26 M50 20 L37 26" stroke="${INK}" stroke-width="3.5" stroke-linecap="round"/>`
    + `<circle cx="22" cy="31" r="3.5" fill="${INK}"/><circle cx="42" cy="31" r="3.5" fill="${INK}"/>`
    + `<path d="M21 49 Q32 40 43 49" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"/></svg>`,
};

const formatIdx = process.argv.indexOf('--format');
const format = formatIdx >= 0 ? process.argv[formatIdx + 1] : 'lottie';
// sprite (renderer benchmark, js-sprite): the lottie set PLUS a baked sprite sheet per clip, so every renderer kind runs on one build.
if (format !== 'lottie' && format !== 'svg' && format !== 'sprite') {
  console.error(`import-reaction-assets: unknown --format ${JSON.stringify(format)} (use lottie, svg or sprite)`);
  process.exit(1);
}

const src = option('--src', path.join(os.homedir(), 'Desktop/Onboarding_Project/telegram-lottie-v7.4.4/reactions'));
const dest = option('--dest', path.resolve(here, '../src/renderer/assets/reactions'));

if (format !== 'svg' && !existsSync(src)) {
  console.error(`import-reaction-assets: source folder not found: ${src}`);
  process.exit(1);
}

// The folder must hold ONE format: a stale idle.svg would otherwise win over idle.webp (ReactIcon prefers it), and stale JSON
// would make an svg run animate. The marker goes first so a half-done import is re-done by the next run, never trusted.
rmSync(path.join(dest, '.format'), { force: true });
for (const key of Object.keys(MAPPING)) rmSync(path.join(dest, key), { recursive: true, force: true });
mkdirSync(dest, { recursive: true });

if (format === 'svg') {
  for (const key of Object.keys(SVGS)) {
    mkdirSync(path.join(dest, key), { recursive: true });
    writeFileSync(path.join(dest, key, 'idle.svg'), `${SVGS[key]}\n`);
    console.log(`${key} <- generated: 1/1 files (idle.svg)`);
  }
  writeFileSync(path.join(dest, '.format'), 'svg\n');
  process.exit(0);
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
if (format === 'sprite') await bakeSprites(dest);
writeFileSync(path.join(dest, '.format'), `${format}\n`);

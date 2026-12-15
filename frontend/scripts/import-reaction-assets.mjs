#!/usr/bin/env node
// Copies the Telegram stand-in reaction animations into the gitignored src/renderer/assets/reactions/<key>/.
// The team's own animations replace them later by file name (the drop-in contract), so nothing here is committed.
//
//   node scripts/import-reaction-assets.mjs [--format lottie|svg|sprite] [--src <dir>] [--dest <dir>]
//   node scripts/import-reaction-assets.mjs --manifest <out.json> [--src <dir>]
//
// The app bundles only the six bar reacts (like heart haha wow sad angry); the other twenty-seven come from the server. So the
// default run copies just those six and writes `<dest>/bundled.json` = { "<key>": { "<part>": "<sha256>" } }, which the
// client compares with the catalogue's hashes (a match counts as downloaded). `--manifest` is the server side: it writes
// the `chat reacts load` manifest for all 33 keys next to <out.json> (<key>/<part> files beside it), keeps each react's
// seeded id, and raises `version` by one only when a part's bytes changed since the manifest already at <out.json>.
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
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bakeSprites } from './bake-sprites.mjs';
import { BAR_KEYS, DISPLAY_NAMES, JSONS, MAPPING, seedId } from './reaction-keys.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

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

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
/** The source file of every part of one react: idle.webp beside the folder, the Lottie files under json/. */
const partSources = (dir) => [['idle.webp', path.join(src, dir, 'idle.webp')], ...JSONS.map((f) => [f, path.join(src, 'json', dir, f)])];

const manifestOut = option('--manifest', null);
if (manifestOut) {
  if (format !== 'lottie') {
    console.error('import-reaction-assets: --manifest takes the lottie files, not --format ' + format);
    process.exit(1);
  }
  const outDir = path.dirname(manifestOut);
  // The versions already published come from the manifest this run replaces.
  const before = {};
  try {
    for (const e of JSON.parse(readFileSync(manifestOut, 'utf8')).reacts) before[e.key] = e;
  } catch { /* first run: every react starts at version 1 */ }
  mkdirSync(outDir, { recursive: true });
  for (const key of Object.keys(MAPPING)) rmSync(path.join(outDir, key), { recursive: true, force: true });
  const reacts = [];
  const changed = [];
  let parts = 0;
  for (const [key, dir] of Object.entries(MAPPING)) {
    const entry = {};
    for (const [name, from] of partSources(dir)) {
      if (!existsSync(from)) {
        console.warn(`warning: missing ${key}/${name} (${from})`);
        continue;
      }
      mkdirSync(path.join(outDir, key), { recursive: true });
      copyFileSync(from, path.join(outDir, key, name));
      entry[path.basename(name, path.extname(name))] = { file: `${key}/${name}`, sha256: sha256(from), bytes: readFileSync(from).length };
    }
    if (!entry.idle) {
      console.warn(`warning: ${key} skipped, a published react needs ${key}/idle.webp`);
      rmSync(path.join(outDir, key), { recursive: true, force: true });
      continue;
    }
    const old = before[key];
    const same = old && JSON.stringify(Object.entries(old.parts ?? {}).map(([n, p]) => [n, p.sha256]).sort())
      === JSON.stringify(Object.entries(entry).map(([n, p]) => [n, p.sha256]).sort());
    const version = !old ? 1 : same ? old.version : old.version + 1;
    if (old && !same) changed.push(`${key} v${old.version}->v${version}`);
    reacts.push({ id: seedId(key), key, version, display_name: DISPLAY_NAMES[key], parts: entry });
    parts += Object.keys(entry).length;
  }
  writeFileSync(manifestOut, `${JSON.stringify({ reacts }, null, 2)}\n`);
  console.log(`react-manifest: keys=${reacts.length} parts=${parts} changed=${changed.length ? changed.join(',') : 'none'} -> ${manifestOut}`);
  process.exit(0);
}

// The folder must hold ONE format: a stale idle.svg would otherwise win over idle.webp (ReactIcon prefers it), and stale JSON
// would make an svg run animate. The marker goes first so a half-done import is re-done by the next run, never trusted.
rmSync(path.join(dest, '.format'), { force: true });
rmSync(path.join(dest, 'bundled.json'), { force: true });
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

const bundled = {};
for (const key of BAR_KEYS) {
  const dir = MAPPING[key];
  const files = partSources(dir);
  let copied = 0;
  for (const [name, from] of files) {
    if (!existsSync(from)) {
      console.warn(`warning: missing ${key}/${name} (${from})`);
      continue;
    }
    mkdirSync(path.join(dest, key), { recursive: true });
    copyFileSync(from, path.join(dest, key, name));
    (bundled[key] ??= {})[path.basename(name, path.extname(name))] = sha256(from);
    copied += 1;
  }
  console.log(`${key} <- ${dir}: ${copied}/${files.length} files`);
}
writeFileSync(path.join(dest, 'bundled.json'), `${JSON.stringify(bundled, null, 2)}\n`);
if (format === 'sprite') await bakeSprites(dest);
writeFileSync(path.join(dest, '.format'), `${format}\n`);

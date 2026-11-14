import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(path.resolve('src/renderer/app/theme.css'), 'utf8');

/** The declarations of the first rule that opens with `selector {`. */
function block(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no ${selector} block`);
  return css.slice(start, css.indexOf('\n}', start));
}

function declared(body: string, name: string): string | undefined {
  return new RegExp(`${name}:\\s*([^;]+);`).exec(body)?.[1]?.trim();
}

type Rgba = [number, number, number, number];

/** The value of `name` in the theme `body`, following var() through that block and then :root (where the ramp lives). */
function resolve(body: string, name: string, depth = 0): string {
  const value = declared(body, name) ?? declared(block(':root'), name);
  if (value === undefined) throw new Error(`${name} is not defined`);
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  if (!ref) return value;
  if (depth > 8) throw new Error(`${name}: var() chain too deep`);
  return resolve(body, ref[1]!, depth + 1);
}

function parse(colour: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(colour);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const fn = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(colour);
  if (fn) return [Number(fn[1]), Number(fn[2]), Number(fn[3]), fn[4] === undefined ? 1 : Number(fn[4])];
  throw new Error(`cannot parse colour ${colour}`);
}

function luminance([r, g, b]: Rgba): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast of `fg` drawn on `bg`; a translucent fg is blended onto bg first, as the screen shows it. */
function contrast(fg: Rgba, bg: Rgba): number {
  const a = fg[3];
  const seen: Rgba = [0, 1, 2].map((i) => fg[i]! * a + bg[i]! * (1 - a)) as unknown as Rgba;
  const [hi, lo] = [luminance(seen), luminance(bg)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const HUES = [0, 1, 2, 3, 4, 5];

// Pairs the chat draws. --text-secondary (gray-50) is the canvas's exact value at 3.1:1 in light, so it is kept for
// optional text only and is not listed; muted text that must be read uses --text-tertiary. Muted text never sits on the
// light --background directly (the canvas forbids body copy there; the day separator sits on a --surface chip).
const PAIRS: [fg: string, bg: string][] = [
  ['--text-primary', '--surface'],
  ['--text-primary', '--background'],
  ['--text-primary', '--surface-selected'],
  ['--text-tertiary', '--surface'],
  ['--text-tertiary', '--surface-selected'],
  ['--text-on-color', '--brand'],
  ['--badge-fg', '--badge'],
  ['--link', '--surface'],
  ['--danger-text', '--surface'],
  ...HUES.map((n): [string, string] => [`--hue-${n}-fg`, `--hue-${n}-bg`]),
  ...HUES.flatMap((n): [string, string][] => [
    [`--hue-${n}-name`, '--surface'],
    [`--hue-${n}-name`, '--background'],
  ]),
];

const THEMES = {
  light: ':root',
  'dark, by the OS setting': ":root:not([data-theme='light'])",
  'dark, by the explicit theme attribute': ":root[data-theme='dark']",
};

describe('text contrast is at least 4.5:1', () => {
  for (const [theme, selector] of Object.entries(THEMES)) {
    describe(theme, () => {
      it.each(PAIRS)('%s on %s', (fg, bg) => {
        const body = block(selector);
        expect(contrast(parse(resolve(body, fg)), parse(resolve(body, bg)))).toBeGreaterThanOrEqual(4.5);
      });
    });
  }
});

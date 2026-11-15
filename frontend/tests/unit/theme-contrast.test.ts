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

/** A translucent ground (the light day pill is black-a10) as the screen shows it: composited onto the page ground. */
function flatten(colour: Rgba, ground: Rgba): Rgba {
  const a = colour[3];
  return [0, 1, 2].map((i) => colour[i]! * a + ground[i]! * (1 - a)).concat(1) as unknown as Rgba;
}

const HUES = [0, 1, 2, 3, 4, 5];

// Pairs the chat draws. --text-secondary (gray-50) is the canvas's exact value at 3.1:1 in light, so it is kept for
// optional text only and is not listed; muted text that must be read uses --text-tertiary. Muted text never sits on the
// light --background directly (gray-60 is 4.3:1 there): --text-muted (gray-70 in light) is for text drawn straight on
// --background or on the composer pill, and the day separator has its own pair, whose ground may be translucent.
const PAIRS: [fg: string, bg: string][] = [
  ['--text-primary', '--surface'],
  ['--text-primary', '--background'],
  ['--text-primary', '--surface-selected'],
  ['--text-tertiary', '--surface'],
  ['--text-tertiary', '--surface-selected'],
  ['--text-on-color', '--brand'],
  ['--badge-fg', '--badge'],
  ['--selected', '--surface'],
  ['--time-unread', '--surface'],
  ['--time-unread-hover', '--surface-pressed'],
  ['--time-unread-selected', '--surface-selected'],
  ['--link', '--surface'],
  ['--danger-text', '--surface'],
  ['--danger-text', '--background'],
  ['--link-pressed', '--background'],
  ['--text-muted', '--background'],
  ['--text-muted', '--composer-bg'],
  ['--text-primary', '--composer-bg'],
  ['--day-pill-fg', '--day-pill-bg'],
  // A message of yours: its text and its time on the bubble's own blue.
  ['--text-primary', '--bubble-mine'],
  ['--time-mine', '--bubble-mine'],
  // The account card: its name on the tinted head, its status and device on the raised body.
  ['--text-primary', '--popover-head'],
  ['--text-primary', '--popover-bg'],
  ['--text-muted', '--popover-bg'],
  // The banner strip along the bottom of the window. The app rail's text is covered above: its badge (--badge-fg on
  // --badge), the account letter (hue 4), the phone app bar's "Messages" title (--text-on-color on --brand) and the
  // account card (--text-primary and --text-tertiary on --surface).
  ['--text-primary', '--surface-highlight'],
  ['--link-pressed', '--surface-highlight'],
  // The New chat dialog: a chip's name on the selected ground (--selected is 4.4:1 there in light, so light steps to --link-pressed).
  ['--chip-fg', '--surface-selected'],
  ['--chip-fg', '--surface'],
  // Its Cancel button, the unselected Direct / Group label (--text-tertiary is 4.2:1 on the light gray-15 ground, so --text-muted)
  // and the result tag. A result row under the pointer is --surface-selected, which is covered above.
  ['--text-primary', '--surface-pressed'],
  ['--text-muted', '--surface-pressed'],
  ['--result-tag-fg', '--result-tag-bg'],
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

// Icons the chat draws, at the 3:1 of non-text contrast; the third name is the ground under a translucent second one.
const ICON_PAIRS: [fg: string, bg: string, under: string][] = [
  ['--rail-icon', '--rail-bg', '--background'],
  ['--rail-current-icon', '--rail-current-bg', '--rail-bg'],
  ['--rail-icon', '--rail-hover', '--rail-bg'],
  // The phone app bar is brand blue in both themes.
  ['--icon-on-color', '--brand', '--background'],
];

describe('icon contrast is at least 3:1', () => {
  for (const [theme, selector] of Object.entries(THEMES)) {
    describe(theme, () => {
      it.each(ICON_PAIRS)('%s on %s over %s', (fg, bg, under) => {
        const body = block(selector);
        const page = parse(resolve(body, '--background'));
        const ground = flatten(parse(resolve(body, under)), page);
        expect(contrast(parse(resolve(body, fg)), flatten(parse(resolve(body, bg)), ground))).toBeGreaterThanOrEqual(3);
      });
    });
  }
});

describe('text contrast is at least 4.5:1', () => {
  for (const [theme, selector] of Object.entries(THEMES)) {
    describe(theme, () => {
      it.each(PAIRS)('%s on %s', (fg, bg) => {
        const body = block(selector);
        const ground = parse(resolve(body, '--background'));
        expect(contrast(parse(resolve(body, fg)), flatten(parse(resolve(body, bg)), ground))).toBeGreaterThanOrEqual(4.5);
      });
    });
  }
});

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WINDOW_BACKGROUND } from '../../src/main/adapters/shell/theme';

const css = readFileSync(path.resolve('src/renderer/app/theme.css'), 'utf8');

/** The value of `--name` in the first rule that opens with `selector {`. */
function token(selector: string, name: string): string | undefined {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) return undefined;
  const block = css.slice(start, css.indexOf('\n}', start));
  return new RegExp(`${name}:\\s*([^;]+);`).exec(block)?.[1]?.trim();
}

// The window is painted with WINDOW_BACKGROUND before the page loads; if the page's own ground differs, the window flashes.
describe('--background matches the window background the main process paints', () => {
  it('in light', () => {
    expect(token(':root', '--background')).toBe(WINDOW_BACKGROUND.light);
  });

  it('in dark, by the explicit theme attribute', () => {
    expect(token(":root[data-theme='dark']", '--background')).toBe(WINDOW_BACKGROUND.dark);
  });

  it('in dark, by the OS setting', () => {
    expect(token(":root:not([data-theme='light'])", '--background')).toBe(WINDOW_BACKGROUND.dark);
  });
});

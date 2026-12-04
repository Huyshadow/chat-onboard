// What KR1 asserts in an SVG run (OKR_REACT_FORMAT=svg) in place of "an animation played". Standalone: no relative imports, so
// Playwright (CommonJS) and vitest both load it.

/** The six built-in react keys: the ones the build draws from files, and the ones a glyph fallback would mean "no file". */
export const BUILTIN_KEYS = ['like', 'heart', 'haha', 'wow', 'sad', 'angry'] as const;

/** Which built-in react set this process was told to run: OKR_REACT_FORMAT from scripts/okr/common.sh. Absent means lottie, the default. */
export const okrReactFormat = (): 'lottie' | 'svg' => (process.env.OKR_REACT_FORMAT === 'svg' ? 'svg' : 'lottie');

/** What the page shows for the built-in reacts at one moment (read from `[data-react-key]` elements by live.ts `readReactIcons`). */
export interface IconReading {
  /** Built-in keys that have at least one icon on the page. */
  keys: string[];
  /** Built-in icons drawn by an <img> whose source is an .svg file. */
  svg: number;
  /** Built-in icons that are anything else: the glyph fallback, a webp, a failed image. Each entry is its react key. */
  notSvg: string[];
}

/**
 * Why an SVG run is not valid, or '' when it is. The icons must be SVG images (none fell back to a glyph, all six keys seen), and
 * no Lottie play may have started: there are no JSON files in the build, so a play means the run is not the SVG set. The fps and
 * long-task checks are measured the same either way; this only replaces "plays started > 0".
 */
export function svgIconProblem(plays: number, icons: IconReading): string {
  if (plays > 0) return `${plays} Lottie plays started in an svg run (the build still has Lottie files)`;
  if (icons.svg === 0) return 'no react icon is an svg image (the build has no idle.svg: run pnpm assets:reactions --format svg, then a clean build)';
  if (icons.notSvg.length > 0) return `react icons not drawn from an svg: ${[...new Set(icons.notSvg)].join(', ')}`;
  const missing = BUILTIN_KEYS.filter((k) => !icons.keys.includes(k));
  if (missing.length > 0) return `no icon on the page for: ${missing.join(', ')}`;
  return '';
}

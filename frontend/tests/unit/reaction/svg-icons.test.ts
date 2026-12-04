import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_KEYS, okrReactFormat, svgIconProblem, type IconReading } from '../../helpers/reaction/svg-icons';
import { formatLine, renderMarkdown, summarize, type Row } from '../../helpers/reaction/report';

const all: IconReading = { keys: [...BUILTIN_KEYS], svg: 9, notSvg: [] };

describe('svgIconProblem (what KR1 asserts in an svg run)', () => {
  it('accepts no Lottie play and every built-in icon an svg image', () => {
    expect(svgIconProblem(0, all)).toBe('');
  });

  it('rejects any Lottie play', () => {
    expect(svgIconProblem(2, all)).toContain('2 Lottie plays started');
  });

  it('rejects a page with no svg image at all', () => {
    expect(svgIconProblem(0, { keys: [], svg: 0, notSvg: [] })).toContain('no react icon is an svg image');
  });

  it('rejects a glyph fallback, naming the key once', () => {
    expect(svgIconProblem(0, { ...all, notSvg: ['wow', 'wow'] })).toBe('react icons not drawn from an svg: wow');
  });

  it('rejects a build where one of the six keys has no icon on the page', () => {
    expect(svgIconProblem(0, { keys: BUILTIN_KEYS.filter((k) => k !== 'sad'), svg: 5, notSvg: [] })).toBe('no icon on the page for: sad');
  });
});

describe('OKR_REACT_FORMAT', () => {
  const was = process.env.OKR_REACT_FORMAT;
  afterEach(() => {
    if (was === undefined) delete process.env.OKR_REACT_FORMAT;
    else process.env.OKR_REACT_FORMAT = was;
  });

  it('is lottie unless it says svg', () => {
    delete process.env.OKR_REACT_FORMAT;
    expect(okrReactFormat()).toBe('lottie');
    process.env.OKR_REACT_FORMAT = 'bogus';
    expect(okrReactFormat()).toBe('lottie');
    process.env.OKR_REACT_FORMAT = 'svg';
    expect(okrReactFormat()).toBe('svg');
  });
});

describe('report format line', () => {
  const rows = summarize([], { animation: [], spam: [], sync: [], o2o: [], dal: [] } as Record<Row, string[]>);

  it('says which react set ran, under the table, and only when told', () => {
    expect(renderMarkdown(rows)).not.toContain('React format');
    const md = renderMarkdown(rows, undefined, 'svg');
    expect(md.startsWith('| KR1 line | Status | Details |')).toBe(true);
    expect(md).toContain(formatLine('svg'));
    expect(md.indexOf('| dal |')).toBeLessThan(md.indexOf('React format: svg'));
    expect(renderMarkdown(rows, undefined, 'lottie')).toContain('React format: lottie');
  });
});

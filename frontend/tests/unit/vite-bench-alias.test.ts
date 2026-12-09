import { describe, expect, it } from 'vitest';
import { rendererAliases } from '../../vite.paths.config';

describe('rendererAliases', () => {
  const stubFor = (bench: boolean) => rendererAliases(bench).find((a) => a.find instanceof RegExp && a.find.test('./bench-renderers'));

  it('a shipped build resolves the bench renderers to the empty stub, so their files are never emitted', () => {
    expect(stubFor(false)?.replacement).toMatch(/lib\/reaction-anim\/bench\/bench-renderers\.off\.ts$/);
  });

  it('a REACTION_BENCH=1 build keeps the real module, and both keep the source aliases', () => {
    expect(stubFor(true)).toBeUndefined();
    expect(rendererAliases(true).map((a) => a.find)).toContain('@shared');
    expect(rendererAliases(false).map((a) => a.find)).toContain('@shared');
  });
});

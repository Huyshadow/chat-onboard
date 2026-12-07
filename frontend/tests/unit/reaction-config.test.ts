import { describe, expect, it, vi } from 'vitest';
import { BENCH_KINDS, DEFAULT_REACTION_CONFIG, parseReactionConfig } from '../../src/shared/reaction-config';

describe('parseReactionConfig', () => {
  it('defaults', () => {
    expect(parseReactionConfig({})).toEqual({ renderer: 'thorvg-worker', workers: 2, maxWorkers: 4, interactStop: false, receiveLimit: true, receivePlay: 'trailing', receiveCooldownMs: 2000 });
  });

  it('reads all three keys', () => {
    expect(parseReactionConfig({ REACTION_RENDERER: 'tlottie', REACTION_WORKERS: '0', REACTION_INTERACT_STOP: '1' }))
      .toEqual({ renderer: 'tlottie', workers: 0, maxWorkers: 4, interactStop: true, receiveLimit: true, receivePlay: 'trailing', receiveCooldownMs: 2000 });
  });

  it('invalid values fall back and warn once each', () => {
    const warn = vi.fn();
    expect(parseReactionConfig({ REACTION_RENDERER: 'webgl', REACTION_WORKERS: '17', REACTION_INTERACT_STOP: 'yes' }, warn)).toEqual(DEFAULT_REACTION_CONFIG);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('BENCH_KINDS has the 10 kinds and not css/static', () => {
    expect(BENCH_KINDS).toEqual(['thorvg-main', 'thorvg-worker', 'cached-blit-shared', 'lottie-svg', 'lottie-canvas', 'lottie-worker', 'raw-worker', 'raw-main', 'tlottie', 'js-sprite']);
  });
});

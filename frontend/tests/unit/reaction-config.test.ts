import { describe, expect, it, vi } from 'vitest';
import { BENCH_KINDS, DEFAULT_REACTION_CONFIG, parseReactionConfig, reactionConfigOf } from '../../src/shared/reaction-config';

describe('parseReactionConfig', () => {
  it('defaults', () => {
    expect(parseReactionConfig({})).toEqual({
      renderer: 'thorvg-worker', workers: 2, maxWorkers: 4, interactStop: false, receiveLimit: true, receiveLatest: true, receivePlay: 'trailing', receiveCooldownMs: 2000,
      scrollRules: true, scrollSpeedLimitPxS: 800, scrollSettleMs: 100, dwellMs: 100, offscreenStopMs: 100, startStaggerMs: 80,
      adaptiveRest: true, receiveRestMinMs: 300, restBusyThreshold: 0.7, restBudgetThreshold: 0.75, countBump: true, myReacts: false, workerClock: 'raf',
    });
  });

  it('reads REACTION_WORKER_CLOCK; anything but timeout or raf is the default with a warning', () => {
    expect(parseReactionConfig({ REACTION_WORKER_CLOCK: 'timeout' }).workerClock).toBe('timeout');
    const warn = vi.fn();
    expect(parseReactionConfig({ REACTION_WORKER_CLOCK: 'vsync' }, warn).workerClock).toBe('raf');
    expect(warn).toHaveBeenCalledWith('REACTION_WORKER_CLOCK=vsync is not timeout or raf');
  });

  it('reads all three keys', () => {
    expect(parseReactionConfig({ REACTION_RENDERER: 'tlottie', REACTION_WORKERS: '0', REACTION_INTERACT_STOP: '1' }))
      .toEqual({ ...DEFAULT_REACTION_CONFIG, renderer: 'tlottie', workers: 0, interactStop: true });
  });

  it('invalid values fall back and warn once each', () => {
    const warn = vi.fn();
    expect(parseReactionConfig({ REACTION_RENDERER: 'webgl', REACTION_WORKERS: '17', REACTION_INTERACT_STOP: 'yes' }, warn)).toEqual(DEFAULT_REACTION_CONFIG);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('reads the receive rules and keeps the floors', () => {
    const warn = vi.fn();
    expect(parseReactionConfig({
      REACTION_SCROLL_RULES: '0', REACTION_SCROLL_SPEED_LIMIT_PX_S: '1200', REACTION_SCROLL_SETTLE_MS: '150', REACTION_DWELL_MS: '0',
      REACTION_OFFSCREEN_STOP_MS: '250', REACTION_START_STAGGER_MS: '0', REACTION_ADAPTIVE_REST: '0', REACTION_RECEIVE_REST_MIN_MS: '0', REACTION_REST_BUSY_THRESHOLD: '0.5',
      REACTION_REST_BUDGET_THRESHOLD: '1', REACTION_COUNT_BUMP: '0', REACTION_RECEIVE_LATEST: '0',
    }, warn)).toEqual({
      ...DEFAULT_REACTION_CONFIG, scrollRules: false, scrollSpeedLimitPxS: 1200, scrollSettleMs: 150, dwellMs: 0, offscreenStopMs: 250, startStaggerMs: 0,
      adaptiveRest: false, receiveRestMinMs: 0, restBusyThreshold: 0.5, restBudgetThreshold: 1, countBump: false, receiveLatest: false,
    });
    expect(warn).not.toHaveBeenCalled();
    // Settle under ~80 ms (a trackpad's coast), an off-screen stop under ~100 ms (an overscroll bounce), a rest floor over 500 ms, a share over 1.
    expect(parseReactionConfig({
      REACTION_SCROLL_SETTLE_MS: '50', REACTION_OFFSCREEN_STOP_MS: '60', REACTION_RECEIVE_REST_MIN_MS: '600', REACTION_REST_BUSY_THRESHOLD: '1.5', REACTION_REST_BUDGET_THRESHOLD: 'x',
      REACTION_START_STAGGER_MS: '1500',
    }, warn)).toEqual(DEFAULT_REACTION_CONFIG);
    expect(warn).toHaveBeenCalledTimes(6);
  });

  it('a config over the wire is used only when every field is valid', () => {
    expect(reactionConfigOf({ ...DEFAULT_REACTION_CONFIG, dwellMs: 40 })).toEqual({ ...DEFAULT_REACTION_CONFIG, dwellMs: 40 });
    expect(reactionConfigOf({ ...DEFAULT_REACTION_CONFIG, scrollSettleMs: 10 })).toBe(DEFAULT_REACTION_CONFIG);
    const { countBump: _, ...missing } = DEFAULT_REACTION_CONFIG;
    expect(reactionConfigOf(missing)).toBe(DEFAULT_REACTION_CONFIG);
  });

  it('BENCH_KINDS has the 10 kinds and not css/static', () => {
    expect(BENCH_KINDS).toEqual(['thorvg-main', 'thorvg-worker', 'cached-blit-shared', 'lottie-svg', 'lottie-canvas', 'lottie-worker', 'raw-worker', 'raw-main', 'tlottie', 'js-sprite']);
  });
});

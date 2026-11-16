import { describe, expect, it } from 'vitest';
import { KR1 } from '../../helpers/reaction/contract';

describe('KR1', () => {
  it('holds the agreed targets', () => {
    expect(KR1).toEqual({
      fpsMin: 50,
      fpsWindowShare: 0.95,
      longTaskMs: 50,
      spamTapsPerSec: 20,
      spamSeconds: 10,
      spamMaxReqPerSec: 2,
      convergenceP95Ms: 1000,
      convergenceReactions: 200,
      latencyOneWayMs: 50,
      latencyJitterMs: 25,
      offlinePeerChanges: 50,
      offlineLocalOps: 5,
      dalWrites: 1000,
      frameOpThrottleMs: 600,
      maxDelta: 1000,
    });
  });
});

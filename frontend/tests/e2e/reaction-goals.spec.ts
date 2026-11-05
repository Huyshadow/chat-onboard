import { test } from '@playwright/test';

// These are acceptance-test placeholders, not implemented or passing tests.
// Measurement setup and the missing fixtures are described in reaction-goals.md.
function notImplemented(): never {
  throw new Error('Reaction acceptance test needs an implementation');
}

test.describe('reaction acceptance goals', () => {
  test.fixme('animation under noise stays at least 50 FPS with no long task over 50 ms', async () => {
    notImplemented();
  });

  test.fixme('20 taps per second send at most 2 requests per second and maintain at least 50 FPS', async () => {
    notImplemented();
  });

  test.fixme('multiple devices converge without lost or duplicate reactions within p95 1 second', async () => {
    notImplemented();
  });

  test.fixme('offline catch-up remains responsive and does not replay old reaction animations', async () => {
    notImplemented();
  });

  test.fixme('offline reactions survive catch-up and appear exactly once', async () => {
    notImplemented();
  });

  for (const platform of ['SQLite on desktop', 'IndexedDB on web']) {
    test.fixme(`shared reaction DAL persists and reads through ${platform} without UI long tasks`, async () => {
      notImplemented();
    });
  }
});

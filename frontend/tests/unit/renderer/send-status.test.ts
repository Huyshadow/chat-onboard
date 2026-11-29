import { describe, expect, it } from 'vitest';
import {
  advanceStatus,
  bubbleStatus,
  BANNER_COPY,
  chatBanner,
  connectionOf,
  pendingCount,
  RATE_LIMIT_TOAST_MS,
  TOAST_COPY,
  toastDetail,
  toastFor,
} from '../../../src/renderer/features/chat/presentation/utils/send-status';

// v1/6 Task 1 (spec §6.3 send queue states, R2, R3): every indicator is a pure function of published state.

describe('bubbleStatus', () => {
  it('pending and uploading → sending (🕒)', () => {
    expect(bubbleStatus({ status: 'pending' }, null)).toBe('sending');
    expect(bubbleStatus({ status: 'uploading' }, null)).toBe('sending');
    // A receipt cannot belong to a row the server has not accepted.
    expect(bubbleStatus({ status: 'pending' }, 'Seen')).toBe('sending');
  });

  it('sent + receipts → the v1/3 label', () => {
    expect(bubbleStatus({ status: 'sent' }, null)).toBe('sent');
    expect(bubbleStatus({ status: 'sent' }, 'Sent')).toBe('sent');
    expect(bubbleStatus({ status: 'sent' }, 'Delivered')).toBe('delivered');
    expect(bubbleStatus({ status: 'sent' }, 'Seen')).toBe('seen');
  });

  it('failed → failed', () => {
    expect(bubbleStatus({ status: 'failed' }, null)).toBe('failed');
    expect(bubbleStatus({ status: 'failed' }, 'Seen')).toBe('failed');
  });
});

describe('advanceStatus: status never goes back on screen', () => {
  it('sent then a stale pending event stays sent', () => {
    expect(advanceStatus('sent', 'sending')).toBe('sent');
    expect(advanceStatus('delivered', 'sending')).toBe('delivered');
    expect(advanceStatus('seen', 'sent')).toBe('seen');
    expect(advanceStatus('delivered', 'failed')).toBe('delivered');
  });

  it('goes forward', () => {
    expect(advanceStatus(undefined, 'sending')).toBe('sending');
    expect(advanceStatus('sending', 'sent')).toBe('sent');
    expect(advanceStatus('sent', 'delivered')).toBe('delivered');
    expect(advanceStatus('delivered', 'seen')).toBe('seen');
  });

  it('a retry moves failed back to sending, and a send to failed', () => {
    expect(advanceStatus('failed', 'sending')).toBe('sending');
    expect(advanceStatus('sending', 'failed')).toBe('failed');
  });
});

describe('chatBanner', () => {
  it('offline with pending → waiting_network', () => {
    expect(chatBanner('offline', 'online', 3)).toBe('waiting_network');
    expect(chatBanner('connecting', 'syncing', 1)).toBe('waiting_network');
  });

  it('offline with nothing pending → no banner (R2: only the connection status shows)', () => {
    expect(chatBanner('offline', 'online', 0)).toBeNull();
  });

  it('back online → no banner', () => {
    expect(chatBanner('online', 'online', 3)).toBeNull();
    expect(chatBanner('syncing', 'syncing', 3)).toBeNull();
  });

  it('storage_full phase wins over offline, with or without pending', () => {
    expect(chatBanner('offline', 'storage_full', 3)).toBe('storage_full');
    expect(chatBanner('online', 'storage_full', 0)).toBe('storage_full');
  });

  it('sync_failed banner', () => {
    expect(chatBanner('online', 'sync_failed', 0)).toBe('sync_failed');
    expect(chatBanner('offline', 'sync_failed', 2)).toBe('sync_failed');
  });

  it('the copy is the diagram\'s', () => {
    expect(BANNER_COPY.waiting_network).toBe('Waiting for network');
    expect(BANNER_COPY.storage_full).toBe('Storage full');
    expect(BANNER_COPY.sync_failed).toBe('Chat could not catch up with the server. Sign out and in again.');
    expect(TOAST_COPY.too_fast).toBe('Slow down');
    expect(TOAST_COPY.rate_limited).toBe('Sending too fast');
    expect(toastDetail({ kind: 'too_fast', convId: 1 })).toBe('50 messages are still sending. Your text is kept, send again in a moment.');
    expect(toastDetail({ kind: 'rate_limited', convId: 1, retryAfterMs: 4_200 })).toBe('You can send again in 5 s.');
    expect(toastDetail({ kind: 'rate_limited', convId: 1, retryAfterMs: 0 })).toBe('You can send again in 1 s.');
  });
});

describe('toastFor', () => {
  it('sendRefused too_fast → toast', () => {
    expect(toastFor({ type: 'sendRefused', convId: 7, reason: 'too_fast' })).toEqual({ kind: 'too_fast', convId: 7 });
  });

  it('rate_limited < 3 s → no toast (the bubbles stay 🕒)', () => {
    expect(toastFor({ type: 'sendState', convId: 7, state: 'rate_limited', retryAfterMs: RATE_LIMIT_TOAST_MS - 1 })).toBeNull();
    expect(toastFor({ type: 'sendState', convId: 7, state: 'rate_limited' })).toBeNull();
  });

  it('rate_limited ≥ 3 s → toast "Sending too fast" with the wait (R3)', () => {
    expect(RATE_LIMIT_TOAST_MS).toBe(3_000);
    expect(toastFor({ type: 'sendState', convId: 7, state: 'rate_limited', retryAfterMs: 3_000 })).toEqual({ kind: 'rate_limited', convId: 7, retryAfterMs: 3_000 });
  });

  it('every other send state shows no toast', () => {
    for (const state of ['idle', 'sending', 'waiting_network', 'retrying'] as const) {
      expect(toastFor({ type: 'sendState', convId: 7, state, retryAfterMs: 60_000 })).toBeNull();
    }
  });
});

describe('pendingCount', () => {
  it('counts my rows that are pending or uploading, nobody else\'s and no failed or sent one', () => {
    const row = (mine: boolean, state: 'uploading' | 'pending' | 'failed' | 'sent') => ({ mine, state });
    expect(pendingCount([row(true, 'pending'), row(true, 'uploading'), row(true, 'failed'), row(true, 'sent'), row(false, 'pending')])).toBe(2);
    expect(pendingCount([])).toBe(0);
  });
});

describe('connectionOf', () => {
  it('reads the connection and the engine phase out of the one state string both clients publish', () => {
    expect(connectionOf('online')).toEqual({ conn: 'online', phase: 'online' });
    expect(connectionOf('syncing')).toEqual({ conn: 'syncing', phase: 'syncing' });
    expect(connectionOf('offline')).toEqual({ conn: 'offline', phase: 'online' });
    expect(connectionOf('connecting')).toEqual({ conn: 'connecting', phase: 'online' });
    expect(connectionOf('storage_full')).toEqual({ conn: 'online', phase: 'storage_full' });
    expect(connectionOf('sync_failed')).toEqual({ conn: 'online', phase: 'sync_failed' });
    expect(connectionOf('unavailable')).toEqual({ conn: 'offline', phase: 'online' });
    expect(connectionOf('off')).toEqual({ conn: 'off', phase: 'online' });
  });
});

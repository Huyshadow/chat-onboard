import { describe, expect, it } from 'vitest';
import { CLIENT_FIRST_OFF, parseClientFirstFlags } from '../../../src/shared/client-first-flags';

describe('parseClientFirstFlags', () => {
  it('is all off when unset or empty', () => {
    expect(parseClientFirstFlags(undefined)).toEqual({ outboxSendPath: false, eventReplay: false });
    expect(parseClientFirstFlags('')).toEqual(CLIENT_FIRST_OFF);
  });
  it('reads the comma list, trimming spaces and ignoring case', () => {
    expect(parseClientFirstFlags(' Outbox-Send , event-replay ')).toEqual({ outboxSendPath: true, eventReplay: true });
  });
  it('ignores unknown names instead of failing', () => {
    expect(parseClientFirstFlags('event-replay,warp-drive')).toEqual({ outboxSendPath: false, eventReplay: true });
  });
  it('never hands out the shared default', () => {
    const flags = parseClientFirstFlags(undefined);
    flags.eventReplay = true;
    expect(CLIENT_FIRST_OFF.eventReplay).toBe(false);
  });
});

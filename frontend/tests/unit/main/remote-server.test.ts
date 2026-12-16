import { describe, expect, it } from 'vitest';
import { parseServerField, remoteEndpoints } from '../../../src/main/adapters/chat/remote-server';

describe('remote server', () => {
  it('reads the Server field as an origin: empty is this Mac, a bare host is https, anything else is refused', () => {
    expect(parseServerField('  ')).toBeNull();
    expect(parseServerField('abc.trycloudflare.com')).toBe('https://abc.trycloudflare.com');
    expect(parseServerField('https://abc.trycloudflare.com/')).toBe('https://abc.trycloudflare.com');
    expect(parseServerField('http://192.168.1.5:4173')).toBe('http://192.168.1.5:4173');
    expect(parseServerField('ftp://abc')).toBeUndefined();
    expect(parseServerField('https://u:p@abc.com')).toBeUndefined();
    expect(parseServerField('https://abc.com/some/path')).toBeUndefined();
  });

  it('puts the relay, the account service and core behind the one origin', () => {
    expect(remoteEndpoints('https://abc.trycloudflare.com')).toEqual({
      relay: 'wss://abc.trycloudflare.com/relay',
      auth: 'https://abc.trycloudflare.com/svc/auth',
      core: 'https://abc.trycloudflare.com/svc/core',
    });
  });
});

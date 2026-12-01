import { describe, expect, it } from 'vitest';
import { createReactStillUrls } from '../../src/renderer/features/chat/adapters/web/react-still-urls';

function setup() {
  const made: string[] = [];
  const revoked: string[] = [];
  const stills = createReactStillUrls({
    createObjectURL: () => { made.push(`blob:${made.length}`); return made.at(-1)!; },
    revokeObjectURL: (url) => { revoked.push(url); },
  });
  return { stills, made, revoked };
}
const png = () => new Blob([Uint8Array.of(0x89, 0x50, 0x4e, 0x47)]);

describe('react still URLs', () => {
  it('has no URL (a placeholder) until the bytes arrived, then one per still', () => {
    const { stills } = setup();
    expect(stills.url('a')).toBeNull();
    stills.add('a', png());
    expect(stills.url('a')).toBe('blob:0');
  });

  it('makes one URL per still, however often its bytes arrive', () => {
    const { stills, made } = setup();
    stills.add('a', png());
    stills.add('a', png());
    expect(made).toEqual(['blob:0']);
    expect(stills.url('a')).toBe('blob:0');
  });

  it('revokes the stills the catalogue no longer names and keeps the rest', () => {
    const { stills, revoked } = setup();
    stills.add('a', png());
    stills.add('b', png());
    stills.keep(['b', 'c']);
    expect(revoked).toEqual(['blob:0']);
    expect(stills.url('a')).toBeNull();
    expect(stills.url('b')).toBe('blob:1');
  });

  it('revokes everything on clear', () => {
    const { stills, revoked } = setup();
    stills.add('a', png());
    stills.add('b', png());
    stills.clear();
    expect(revoked).toEqual(['blob:0', 'blob:1']);
    expect(stills.url('a')).toBeNull();
  });
});

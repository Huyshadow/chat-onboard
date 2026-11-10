import { describe, expect, it } from 'vitest';
import { bodyMatcher } from '../../../src/shared/text/body-matcher';
import { foldTerm } from '../../../src/shared/text/fold';

describe('bodyMatcher', () => {
  it('tieng viet finds tiếng Việt', () => {
    const match = bodyMatcher('tieng VIET')!;
    expect(match(foldTerm('Học tiếng Việt mỗi ngày'))).toBe(true);
    expect(match(foldTerm('tiếng Anh'))).toBe(false);
  });

  it('every word must match, in any order', () => {
    const match = bodyMatcher('viet tieng')!;
    expect(match(foldTerm('tiếng Việt'))).toBe(true);
    expect(match(foldTerm('Việt'))).toBe(false);
  });

  it('blank query returns null', () => {
    expect(bodyMatcher('')).toBeNull();
    expect(bodyMatcher('   \t ')).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { errorFields, shortHash } from '../../../src/shared/observe/counts-hash';

describe('errorFields', () => {
  it('names the type, component and retryability; the hash comes from the frames, never from the message', () => {
    const one = new Error('secret message body 1');
    const two = new Error('another text entirely');
    one.stack = 'Error: secret message body 1\n    at foo (a.js:1:1)\n    at bar (b.js:2:2)';
    two.stack = 'Error: another text entirely\n    at foo (a.js:1:1)\n    at bar (b.js:2:2)';
    const f1 = errorFields(one, { type: 'pull_failed', component: 'react-pull', retryable: true });
    const f2 = errorFields(two, { type: 'pull_failed', component: 'react-pull', retryable: true });
    expect(f1).toEqual({ type: 'pull_failed', component: 'react-pull', retryable: true, stack_hash: f2.stack_hash });
    expect(f1.stack_hash).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(f1)).not.toContain('secret');
  });

  it('different frames hash differently, and a thrown non-error still has a hash', () => {
    const a = new Error('x');
    const b = new Error('x');
    a.stack = 'Error: x\n    at foo (a.js:1:1)';
    b.stack = 'Error: x\n    at baz (c.js:9:9)';
    const meta = { type: 't', component: 'c', retryable: false };
    expect(errorFields(a, meta).stack_hash).not.toBe(errorFields(b, meta).stack_hash);
    expect(errorFields('a string with text', meta).stack_hash).toMatch(/^[0-9a-f]{8}$/);
    expect(errorFields('a string with text', meta).stack_hash).toBe(errorFields('different text', meta).stack_hash);
  });
});

describe('shortHash', () => {
  it('is stable', () => {
    expect(shortHash('abc')).toBe(shortHash('abc'));
    expect(shortHash('abc')).not.toBe(shortHash('abd'));
  });
});

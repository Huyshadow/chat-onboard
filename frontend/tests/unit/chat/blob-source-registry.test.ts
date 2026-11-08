import { describe, expect, it } from 'vitest';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';

describe('blob source registry', () => {
  it('registers blobs under distinct UUID tokens', () => {
    const registry = createBlobSourceRegistry();
    const first = registry.register(new Blob(['a']));
    const second = registry.register(new Blob(['b']));

    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toMatch(/^[0-9a-f-]{36}$/);
    expect(first).not.toBe(second);
  });

  it('resolves a token to the same Blob instance', () => {
    const registry = createBlobSourceRegistry();
    const blob = new Blob(['payload']);

    expect(registry.resolve(registry.register(blob))).toBe(blob);
  });

  it('resolves unknown tokens to null and forgets everything on clear', () => {
    const registry = createBlobSourceRegistry();
    const source = registry.register(new Blob(['x']));

    expect(registry.resolve('unknown')).toBeNull();
    registry.clear();
    expect(registry.resolve(source)).toBeNull();
  });
});

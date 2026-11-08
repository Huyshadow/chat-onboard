/** Session-scoped mapping from opaque application tokens to in-memory blobs. */
export interface BlobSourceRegistry {
  register(blob: Blob): string;
  resolve(source: string): Blob | null;
  clear(): void;
}

export function createBlobSourceRegistry(): BlobSourceRegistry {
  const blobs = new Map<string, Blob>();
  return {
    register(blob) {
      const source = crypto.randomUUID();
      blobs.set(source, blob);
      return source;
    },
    resolve(source) {
      return blobs.get(source) ?? null;
    },
    clear() {
      blobs.clear();
    },
  };
}

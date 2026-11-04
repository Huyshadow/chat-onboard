/** Session-scoped mapping from opaque application tokens to native paths. */
export interface AttachmentSourceRegistry {
  register(path: string): string;
  resolve(source: string): string | null;
  clear(): void;
}

export function createAttachmentSourceRegistry(): AttachmentSourceRegistry {
  const paths = new Map<string, string>();
  return {
    register(path) {
      const source = crypto.randomUUID();
      paths.set(source, path);
      return source;
    },
    resolve(source) {
      return paths.get(source) ?? null;
    },
    clear() {
      paths.clear();
    },
  };
}

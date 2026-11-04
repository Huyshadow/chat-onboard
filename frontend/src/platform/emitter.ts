export interface Emitter<T> {
  emit(value: T): void;
  /** Returns the unsubscribe. */
  on(listener: (value: T) => void): () => void;
  clear(): void;
  readonly size: number;
}

/** One listener throwing must not starve the ones after it, or the emitter's caller. */
export function createEmitter<T>(onError: (err: unknown) => void): Emitter<T> {
  const listeners = new Set<(value: T) => void>();
  return {
    emit(value) {
      for (const listener of [...listeners]) {
        try {
          listener(value);
        } catch (err) {
          onError(err);
        }
      }
    },
    on(listener) {
      const own = (value: T) => listener(value);
      listeners.add(own);
      return () => void listeners.delete(own);
    },
    clear() {
      listeners.clear();
    },
    get size() {
      return listeners.size;
    },
  };
}

export interface Disposable {
  dispose(): void | Promise<void>;
}

export interface DisposableStack {
  use<T extends Disposable>(item: T): T;
  /** Last in, first out, one at a time; a failure does not stop the rest. Every call gets the same run. */
  dispose(): Promise<void>;
}

export function createDisposableStack(): DisposableStack {
  const items: Disposable[] = [];
  let run: Promise<void> | null = null;
  return {
    use(item) {
      items.push(item);
      return item;
    },
    dispose() {
      run ??= (async () => {
        for (let item = items.pop(); item; item = items.pop()) {
          try {
            await item.dispose();
          } catch {
            // Shutdown carries on: the log, last on the stack, still has to close.
          }
        }
      })();
      return run;
    },
  };
}

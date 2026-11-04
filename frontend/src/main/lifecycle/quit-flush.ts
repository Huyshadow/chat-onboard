export interface QuitApp {
  on(event: 'will-quit', listener: (event: { preventDefault(): void }) => void): void;
  quit(): void;
}

export function installQuitFlush(app: QuitApp, flush: () => Promise<void>): void {
  let state: 'open' | 'flushing' | 'done' = 'open';
  app.on('will-quit', (event) => {
    if (state === 'done') return;
    event.preventDefault();
    if (state === 'flushing') return;
    state = 'flushing';
    flush()
      .catch(() => {})
      .finally(() => {
        state = 'done';
        app.quit();
      });
  });
}

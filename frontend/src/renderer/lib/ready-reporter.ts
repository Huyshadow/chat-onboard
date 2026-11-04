export interface ReadyMarks {
  firstRenderMs: number;
  interactiveMs: number;
}

export interface ReadyReporterDeps {
  now(): number;
  nextPaint(): Promise<void>;
  send(marks: ReadyMarks): Promise<unknown>;
  mark?(name: string): void;
}

export interface ReadyReporter {
  firstRender(): void;
  interactive(): Promise<void>;
}

// StrictMode mounts twice in dev, and a remount must not report a second, later "interactive".
export function createReadyReporter(deps: ReadyReporterDeps): ReadyReporter {
  let firstRenderMs: number | null = null;
  let reported = false;
  return {
    firstRender() {
      if (firstRenderMs !== null) return;
      firstRenderMs = deps.now();
      deps.mark?.('deskflow:first-render');
    },
    async interactive() {
      if (reported) return;
      reported = true;
      // Data arriving is not the user seeing it: wait for the frame that paints it.
      await deps.nextPaint();
      const interactiveMs = deps.now();
      deps.mark?.('deskflow:interactive');
      await deps.send({ firstRenderMs: firstRenderMs ?? interactiveMs, interactiveMs });
    },
  };
}

export interface ProcessMetricLike {
  type: string;
  memory: { workingSetSize: number };
}

export type MemorySample = {
  windows: number;
  webContents: number;
  mainHeapMb: number;
  mainRssMb: number;
  totalWorkingSetMb: number;
  byType: Record<string, number>;
};

const MB = 1024 * 1024;
const round = (mb: number) => Math.round(mb * 10) / 10;

export function summarizeMemory(input: {
  metrics: readonly ProcessMetricLike[];
  main: { heapUsed: number; rss: number };
  windows: number;
  webContents: number;
}): MemorySample {
  const byType: Record<string, number> = {};
  let totalKb = 0;
  for (const m of input.metrics) {
    // app.getAppMetrics() reports kilobytes, process.memoryUsage() bytes.
    totalKb += m.memory.workingSetSize;
    byType[m.type] = round((byType[m.type] ?? 0) + m.memory.workingSetSize / 1024);
  }
  return {
    windows: input.windows,
    webContents: input.webContents,
    mainHeapMb: round(input.main.heapUsed / MB),
    mainRssMb: round(input.main.rss / MB),
    totalWorkingSetMb: round(totalKb / 1024),
    byType,
  };
}

/**
 * Least-squares slope of `values` per cycle after dropping `warmup` cycles. A first-vs-last
 * difference would flip on one GC landing late; a slope over every cycle does not.
 */
export function growthPerCycle(values: readonly number[], warmup = 2): number {
  const ys = values.slice(warmup);
  const n = ys.length;
  if (n < 2) return 0;
  const meanX = (n - 1) / 2;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  ys.forEach((y, x) => {
    num += (x - meanX) * (y - meanY);
    den += (x - meanX) ** 2;
  });
  return num / den;
}

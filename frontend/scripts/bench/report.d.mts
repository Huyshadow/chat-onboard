export interface BenchResult {
  runId: string; kind: string; workers: number; target: string; scenario: string; repeat: number;
  status: 'ok' | 'failed' | 'skipped'; reason?: string; startedAt: number; durationMs: number;
  measures?: Record<string, unknown>; missing?: Record<string, string>;
  conditions?: { noise: string; cpuThrottle: number };
}
export interface PlannedRun { part: 'sweep' | 'kinds' | 'kr1'; runId: string; kind: string; workers: number; target: string; scenario: string; repeat: number; env: Record<string, string> }
export interface WorkerPick { kind: string; target: string; picked: number | null; pickedScore: number | null; topSize: number | null; topScore: number | null; curve: { workers: number; fps: number | null; cpu: number | null; mem: number | null }[] }
export const BENCH_KINDS: string[];
export const SCENARIOS: string[];
export const TARGETS: string[];
export function buildRunList(opts?: { repeats?: number; only?: 'sweep' | 'kinds' | 'kr1'; kinds?: string[] }): PlannedRun[];
export function pickWorkers(results: BenchResult[]): WorkerPick[];
export function renderReport(results: BenchResult[], opts: { run: string }): string;

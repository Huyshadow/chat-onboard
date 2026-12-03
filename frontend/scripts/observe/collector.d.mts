export const DEFAULT_PORT: number;
export const DEFAULT_DIR: string;
export const DEFAULT_OKR_DIR: string;
export const TAP_BUCKETS: number[];
export const DEVICE_STALE_MS: number;
export function createMetrics(opts?: { now?: () => number; staleMs?: number }): { add(event: unknown): void; text(): string };
export function startCollector(options?: { port?: number; dir?: string; host?: string; okrDir?: string }): Promise<{ url: string; dir: string; close(): Promise<void> }>;
export function readOkrRun(okrDir: string, run?: string | null): Promise<{ run: string | null; krs: Record<string, { kr: string; state: string; rc?: number; at?: number }>; checks: unknown[]; expected: Record<string, string[]> }>;

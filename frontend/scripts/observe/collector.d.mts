export const DEFAULT_PORT: number;
export const DEFAULT_DIR: string;
export const TAP_BUCKETS: number[];
export function createMetrics(): { add(event: unknown): void; text(): string };
export function startCollector(options?: { port?: number; dir?: string; host?: string }): Promise<{ url: string; dir: string; close(): Promise<void> }>;

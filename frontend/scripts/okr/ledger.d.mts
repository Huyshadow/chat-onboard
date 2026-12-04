export interface Ledger {
  /** Distinct op ids tapped. */
  taps: number;
  /** Taps whose commit (msg, rev) is a row of a core react.applied line (no backend lines: taps with an OK ACK). */
  applied: number;
  /** Op ids that were tapped and never got an OK ACK, or got one for a (msg, rev) no core line carries. */
  lost: string[];
  /** Op ids the core committed at more than one rev of their message (a deduped resend keeps the rev and is not one). */
  doubled: string[];
  /** One [msg, rev] per device that got the SIGNAL and did not paint that rev (or a newer one) within 6,000 ms. */
  neverConverged: Array<[number, number]>;
  /** One per device and message that reported react.diverged (a verify mismatch still there at its deadline), deduplicated on the server rev. */
  diverged: Array<{ device: string; msg: number; local_rev: number; server_rev: number }>;
  /** ms from commit to paint, nearest rank, never-converged signals counted as Infinity. null when no device was signalled. */
  convergeP: { p50: number | null; p95: number | null; p99: number | null };
  /** react.applied lines seen: 0 means the backend logs were not read, and `applied` falls back to the ACKs. */
  backendLines: number;
}
export const CONVERGE_WINDOW_MS: number;
export function reconcile(events: ReadonlyArray<Record<string, unknown>>): Ledger;
export function parseSlogLine(line: string): Record<string, unknown> | undefined;
export function loadEvents(runId: string, opts?: { observeDir?: string; backendLogs?: string[] }): { events: Record<string, unknown>[]; files: string[] };
export function ledgerLine(l: Ledger): string;
export function currentRunId(): string | undefined;

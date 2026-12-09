import { backoffDelay } from '../engine/backoff';
import type { AttachmentDeps, AttachmentUpload } from './attachment-ports';

export const MAX_ATTACHMENT_RETRIES = 4;
const PROGRESS_INTERVAL_MS = 100;

export interface AttachmentCoordinator {
  kick(mediaAvailable: boolean): void;
  retry(clientMsgId: string): boolean;
  stop(): void;
  failUnavailable(): void;
  resetAttempts(clientMsgId: string): void;
}

export function createAttachmentCoordinator(deps: AttachmentDeps): AttachmentCoordinator {
  const running = new Map<string, AbortController>();
  const attempts = new Map<string, number>();
  const durabilityAttempts = new Map<string, number>();
  const retries = new Map<string, () => void>();
  // An uncertain save must retain the same hash or HTTP outcome when it is retried.
  const hashes = new Map<string, string>();
  const outcomes = new Map<string, AttachmentUpload>();
  let mediaAvailable = false;
  let stopped = false;

  function cancelWork() {
    for (const controller of running.values()) controller.abort();
    running.clear();
    for (const cancel of retries.values()) cancel();
    retries.clear();
  }

  function isCurrent(id: string, controller: AbortController): boolean {
    return !stopped && !controller.signal.aborted && running.get(id) === controller;
  }

  function scheduleRetry(id: string, attempt: number) {
    const cancel = deps.schedule(() => {
      retries.delete(id);
      if (!stopped && (mediaAvailable || outcomes.has(id))) run(id);
    }, backoffDelay(attempt));
    retries.set(id, cancel);
  }

  function retryDurability(id: string) {
    const attempt = durabilityAttempts.get(id) ?? 0;
    if (attempt < MAX_ATTACHMENT_RETRIES) {
      durabilityAttempts.set(id, attempt + 1);
      scheduleRetry(id, attempt);
    } else {
      // Keep the queue held and the outcome intact; a later kick may retry it.
      deps.onFailed?.(id, 'persistence_unavailable');
    }
  }

  async function persistOutcome(id: string, outcome: AttachmentUpload, controller: AbortController) {
    let saved = false;
    try { saved = await (outcome.ok ? deps.uploaded(id, outcome.mediaId) : deps.uploadFailed(id)); }
    catch { /* The same outcome must be confirmed after an uncertain save. */ }
    if (!isCurrent(id, controller)) {
      // A reconnect can skip the temporarily pending/failed entry while this save
      // is in flight. Its rollback must wake the current connection's runner.
      if (!saved && !stopped && mediaAvailable && outcomes.get(id) === outcome) run(id);
      return;
    }
    if (!saved) { retryDurability(id); return; }
    durabilityAttempts.delete(id);
    attempts.delete(id);
    hashes.delete(id);
    outcomes.delete(id);
    if (outcome.ok) deps.onUploaded?.(id);
    else deps.onFailed?.(id, outcome.reason);
  }

  async function fail(id: string, reason: string, controller: AbortController) {
    attempts.delete(id);
    const outcome = { ok: false, retryable: false, reason } as const;
    outcomes.set(id, outcome);
    await persistOutcome(id, outcome, controller);
  }

  function run(id: string) {
    const entry = deps.entry(id);
    if (!entry || entry.state !== 'uploading' || !entry.attachment || stopped || (!mediaAvailable && !outcomes.has(id)) || running.has(id) || retries.has(id)) return;
    const controller = new AbortController();
    running.set(id, controller);
    let lastProgress = 0;

    void (async () => {
      const attachment = entry.attachment!;
      try {
        const outcome = outcomes.get(id);
        if (outcome) { await persistOutcome(id, outcome, controller); return; }
        const stat = await deps.inspect(attachment.source);
        if (!isCurrent(id, controller)) return;
        if (!stat?.isFile || stat.size !== attachment.size) { await fail(id, 'E_ATTACHMENT_UNREADABLE', controller); return; }

        const sha256 = await deps.hash(attachment.source);
        if (!isCurrent(id, controller)) return;
        const expected = attachment.sha256 ?? hashes.get(id);
        if (!sha256 || (expected && sha256 !== expected)) { await fail(id, 'E_ATTACHMENT_UNREADABLE', controller); return; }
        hashes.set(id, sha256);
        if (!attachment.sha256) {
          const saved = await deps.recordHash(id, sha256);
          if (!isCurrent(id, controller)) return;
          if (!saved) { retryDurability(id); return; }
        }
        if (!isCurrent(id, controller)) return;
        durabilityAttempts.delete(id);

        const result = await deps.upload({ ...entry, attachment: { ...attachment, sha256 } }, controller.signal, (done, total) => {
          if (!isCurrent(id, controller)) return;
          const now = deps.now();
          if (done < total && now - lastProgress < PROGRESS_INTERVAL_MS) return;
          lastProgress = now;
          deps.progress(id, done, total);
        });
        if (!isCurrent(id, controller)) return;
        if (result.ok) {
          attempts.delete(id);
          outcomes.set(id, result);
          await persistOutcome(id, result, controller);
          return;
        }
        const attempt = attempts.get(id) ?? 0;
        if (result.retryable && attempt < MAX_ATTACHMENT_RETRIES) {
          attempts.set(id, attempt + 1);
          deps.onRetry?.(id, attempt + 1, result.reason);
          scheduleRetry(id, attempt);
          return;
        }
        await fail(id, result.reason, controller);
      } catch {
        if (isCurrent(id, controller)) await fail(id, 'io', controller);
      } finally {
        if (running.get(id) === controller) running.delete(id);
      }
    })();
  }

  function resetAttempts(id: string) {
    attempts.delete(id);
    durabilityAttempts.delete(id);
    hashes.delete(id);
    outcomes.delete(id);
  }

  function kick(available: boolean) {
    if (stopped) return;
    mediaAvailable = available;
    if (!available) {
      cancelWork();
      return;
    }
    for (const entry of deps.entries()) if (entry.state === 'uploading') {
      if (!running.has(entry.clientMsgId) && !retries.has(entry.clientMsgId)) durabilityAttempts.delete(entry.clientMsgId);
      run(entry.clientMsgId);
    }
  }

  return {
    kick,
    retry(clientMsgId) {
      if (stopped || !deps.retryEntry(clientMsgId)) return false;
      resetAttempts(clientMsgId);
      if (mediaAvailable) kick(true);
      return true;
    },
    failUnavailable() {
      if (stopped) return;
      mediaAvailable = false;
      cancelWork();
      for (const entry of deps.entries()) if (entry.state === 'uploading') {
        // An already completed HTTP upload retains its result even if media disappears.
        if (!outcomes.has(entry.clientMsgId)) outcomes.set(entry.clientMsgId, { ok: false, retryable: false, reason: 'media_unavailable' });
        run(entry.clientMsgId);
      }
    },
    resetAttempts,
    stop() {
      stopped = true;
      mediaAvailable = false;
      cancelWork();
      attempts.clear();
      durabilityAttempts.clear();
      hashes.clear();
      outcomes.clear();
    },
  };
}

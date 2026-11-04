import { backoffDelay } from './backoff';
import type { AttachmentDeps, AttachmentUpload } from './attachment-ports';

export const MAX_ATTACHMENT_RETRIES = 8;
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
  const retries = new Map<string, () => void>();
  // Retain terminal outcomes until explicit retry: recording them may need another save.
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

  function fail(id: string, reason: string) {
    attempts.delete(id);
    outcomes.set(id, { ok: false, retryable: false, reason });
    deps.uploadFailed(id);
    deps.onFailed?.(id, reason);
  }

  function run(id: string) {
    const entry = deps.entry(id);
    if (!entry || entry.state !== 'uploading' || !entry.attachment || stopped || !mediaAvailable || running.has(id) || retries.has(id)) return;
    const outcome = outcomes.get(id);
    if (outcome) {
      if (outcome.ok) deps.uploaded(id, outcome.mediaId);
      else deps.uploadFailed(id);
      return;
    }
    const controller = new AbortController();
    running.set(id, controller);
    let lastProgress = 0;

    void (async () => {
      const attachment = entry.attachment!;
      try {
        const stat = await deps.inspect(attachment.source);
        if (!isCurrent(id, controller)) return;
        if (!stat?.isFile || stat.size !== attachment.size) { fail(id, 'E_ATTACHMENT_UNREADABLE'); return; }

        const sha256 = await deps.hash(attachment.source);
        if (!isCurrent(id, controller)) return;
        if (!sha256 || (attachment.sha256 && sha256 !== attachment.sha256)) { fail(id, 'E_ATTACHMENT_UNREADABLE'); return; }
        if (!attachment.sha256 && !(await deps.recordHash(id, sha256))) return;
        if (!isCurrent(id, controller)) return;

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
          deps.uploaded(id, result.mediaId);
          deps.onUploaded?.(id);
          return;
        }
        const attempt = attempts.get(id) ?? 0;
        if (result.retryable && attempt < MAX_ATTACHMENT_RETRIES) {
          attempts.set(id, attempt + 1);
          deps.onRetry?.(id, attempt + 1, result.reason);
          const cancel = deps.schedule(() => {
            retries.delete(id);
            if (mediaAvailable && !stopped) run(id);
          }, backoffDelay(attempt));
          retries.set(id, cancel);
          return;
        }
        fail(id, result.reason);
      } catch {
        if (isCurrent(id, controller)) fail(id, 'io');
      } finally {
        if (running.get(id) === controller) running.delete(id);
      }
    })();
  }

  function kick(available: boolean) {
    if (stopped) return;
    mediaAvailable = available;
    if (!available) {
      cancelWork();
      return;
    }
    for (const entry of deps.entries()) if (entry.state === 'uploading') run(entry.clientMsgId);
  }

  return {
    kick,
    retry(clientMsgId) {
      if (stopped || !deps.retryEntry(clientMsgId)) return false;
      attempts.delete(clientMsgId);
      outcomes.delete(clientMsgId);
      if (mediaAvailable) kick(true);
      return true;
    },
    failUnavailable() {
      cancelWork();
      for (const entry of deps.entries()) if (entry.state === 'uploading') fail(entry.clientMsgId, 'media_unavailable');
    },
    resetAttempts(clientMsgId) { attempts.delete(clientMsgId); outcomes.delete(clientMsgId); },
    stop() {
      stopped = true;
      mediaAvailable = false;
      cancelWork();
      attempts.clear();
      outcomes.clear();
    },
  };
}

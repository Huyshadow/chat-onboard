import type { EngineReady, PageSubmission } from './message-submission';
import type { PageReacts } from '../reactions/page-reacts';

/** The part of the chat status (as the chat process reports it) that arms the Page's send path and reaction lane. */
export interface ArmingStatus {
  state: string;
  user: string | null;
  device: string | null;
  /** ENGINE_READY: `readyId` changes with every engine start; the sender re-arms on a new one. */
  engine?: (EngineReady & { readyId: number }) | null | undefined;
  /** Each chat's count of unsent rows. */
  sends?: readonly { convId: number; pending: number }[] | undefined;
}

type ArmedSender = Pick<PageSubmission<unknown>, 'engineReady' | 'engineGone' | 'sendState'>;
type ArmedReacts = Pick<PageReacts, 'identity' | 'connection'>;

/**
 * The policy that keeps the Page's sender and reaction lane in step with the status the chat process keeps. Feed it every status, pushed or
 * read. The sender is armed by each new ENGINE_READY (a new `readyId`), disarmed when the engine is gone, and told each chat's unsent count
 * (a chat that left the list drops to 0). The lane learns who is signed in and whether the chat is up from the same status; signed out
 * clears pending_reacts (G2).
 */
export function createSenderArming(sender: ArmedSender, reacts: ArmedReacts): (status: ArmingStatus) => void {
  let readyId: number | null = null;
  let counted = new Set<number>();
  return (status) => {
    reacts.identity(status.state === 'signedOut' || status.user === null || status.device === null ? null : { user: status.user, device: status.device });
    reacts.connection(status.state);
    if (status.engine && status.engine.readyId !== readyId) {
      readyId = status.engine.readyId;
      sender.engineReady(status.engine);
    } else if (!status.engine && readyId !== null) {
      readyId = null;
      sender.engineGone();
    }
    const next = new Set<number>();
    for (const s of status.sends ?? []) {
      sender.sendState(s.convId, s.pending);
      next.add(s.convId);
    }
    for (const convId of counted) if (!next.has(convId)) sender.sendState(convId, 0);
    counted = next;
  };
}

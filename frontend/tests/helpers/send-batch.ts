import { FrameType } from '../../src/chat/adapters/server/frame';
import type { AckBatch, AckItem } from '../../src/chat/adapters/server/protocol';

export interface SendItem {
  client_msg_id: string;
  body: string;
  attachment?: { media_id: string; name: string };
}

export function sendItemsOf(frames: readonly { type: number; payload: unknown }[]) {
  return frames.filter((f) => f.type === FrameType.SendBatch).flatMap((f) => {
    const { conv_id, items } = f.payload as { conv_id: number; items: SendItem[] };
    return items.map((item) => ({ conv_id, ...item }));
  });
}

export function ackOne(conv_id: number, item: Omit<AckItem, 'status'>, status: AckItem['status'] = 'ok'): AckBatch {
  return { conv_id, items: [{ ...item, status }] };
}

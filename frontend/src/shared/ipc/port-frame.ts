import { z } from 'zod';
import type { AnyChannel } from './contract';
import { FRAMEWORK_ERROR_CODES } from './errors';

export const MAX_PORT_PENDING = 64;
// The serving process already races each call against the channel's timeout; this covers a port that went quiet.
export const PORT_TIMEOUT_MARGIN_MS = 1_000;
export const PORT_WAIT_MS = 2_000;

const PortRequestId = z.string().min(1).max(64);

export const PortRequest = z.object({ id: PortRequestId, channel: z.string().max(64), envelope: z.unknown() }).strict();
export type PortRequest = z.infer<typeof PortRequest>;
export const PortReply = z.object({ id: PortRequestId, result: z.unknown() }).strict();
export type PortReply = z.infer<typeof PortReply>;

/** What ipcRenderer.invoke would have returned for this channel, and nothing else. */
export function portResultSchema(channel: AnyChannel) {
  const codes: string[] = [...channel.errors, ...FRAMEWORK_ERROR_CODES];
  const correlationId = z.string().max(64);
  return z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), data: channel.response, correlationId }).strict(),
    z
      .object({
        ok: z.literal(false),
        error: z.object({ code: z.enum(codes as [string, ...string[]]), message: z.string().max(500), retryable: z.boolean() }).strict(),
        correlationId,
      })
      .strict(),
  ]);
}

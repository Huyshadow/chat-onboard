import { z } from 'zod';
import type { IpcResult } from './errors';

export type SenderRule = 'main-window';

export interface ChannelDef<
  Name extends string,
  Req extends z.ZodType,
  Res extends z.ZodType,
  Code extends string,
> {
  readonly name: Name;
  readonly request: Req;
  readonly response: Res;
  readonly errors: readonly Code[];
  readonly sender: SenderRule;
  readonly timeoutMs: number;
  readonly log: readonly string[];
}

type LogKey<Req extends z.ZodType> = z.output<Req> extends object ? Extract<keyof z.output<Req>, string> : never;

export function defineChannel<
  const Name extends string,
  Req extends z.ZodType,
  Res extends z.ZodType,
  const Code extends string = never,
>(
  def: Omit<ChannelDef<Name, Req, Res, Code>, 'sender'> & { readonly sender?: SenderRule; readonly log: readonly LogKey<Req>[] },
): ChannelDef<Name, Req, Res, Code> {
  return Object.freeze({ ...def, sender: def.sender ?? 'main-window' });
}

export type AnyChannel = ChannelDef<string, z.ZodType, z.ZodType, string>;
export type RequestIn<C extends AnyChannel> = z.input<C['request']>;
export type RequestOut<C extends AnyChannel> = z.output<C['request']>;
export type ResponseOut<C extends AnyChannel> = z.output<C['response']>;
export type ErrorCodeOf<C extends AnyChannel> = C['errors'][number];
export type ResultOf<C extends AnyChannel> = IpcResult<ResponseOut<C>, ErrorCodeOf<C>>;

export const RequestEnvelope = z
  .object({
    correlationId: z.string().max(64),
    payload: z.unknown(),
  })
  .strict()
  .refine((value) => Object.hasOwn(value, 'payload'), { message: 'payload key is required' });

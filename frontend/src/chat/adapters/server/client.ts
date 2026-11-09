import { createChatClientCore, type ChatClient, type ClientOptions as CoreClientOptions } from './client-core';
import { nodeConnect } from './node-socket';
import type { Connect } from './socket';

export type { ChatClient, ConnState } from './client-core';

/** The desktop and Node bridge client: TCP unless a transport is injected. */
export type ClientOptions = Omit<CoreClientOptions, 'connect'> & { connect?: Connect };

export function createChatClient(opts: ClientOptions): ChatClient {
  return createChatClientCore({ ...opts, connect: opts.connect ?? nodeConnect });
}

import { IPC_CHANNELS } from '../../../shared/ipc/channels';
import { registerChannel, type Handler, type IpcMainLike, type RouterDeps } from '../../../platform/router';

type MainChannel = (typeof IPC_CHANNELS)[number];

/** One handler per channel, keyed by channel name: a channel without a handler does not compile. */
export type HandlerMap = { [C in MainChannel as C['name']]: Handler<C> };

export function registerAll<E>(ipc: IpcMainLike<E>, handlers: HandlerMap, deps: RouterDeps<E>): void {
  for (const channel of IPC_CHANNELS) registerChannel(ipc, channel, handlers[channel.name] as Handler<MainChannel>, deps);
}

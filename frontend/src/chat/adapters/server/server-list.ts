import { ChatServer } from '@shared/ipc/channels/chat';
import type { ChatAddress } from './client-core';

/** The TCP target of a validated loopback `host:port` chat server. */
export function chatServerAddress(server: string): ChatAddress & { host: '127.0.0.1' | '::1' } {
  const split = server.lastIndexOf(':');
  const host = server.slice(0, split).toLowerCase() === '[::1]' ? '::1' : '127.0.0.1';
  return { host, port: Number(server.slice(split + 1)) };
}

/** The chat servers of `CHAT_SERVER`: comma-separated loopback `host:port` entries, kept in order (the client
 * starts at a device-specific one and fails over along the list). Throws on an empty list or a bad entry. */
export function parseServerList(raw: string): (ChatAddress & { host: '127.0.0.1' | '::1' })[] {
  const entries = raw.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
  if (entries.length === 0) throw new Error('CHAT_SERVER lists no chat server');
  return entries.map((entry) => chatServerAddress(ChatServer.parse(entry)));
}

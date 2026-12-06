import path from 'node:path';
import { observeFromEnv } from '@shared/observe/event';
import { observeOriginOf } from '@shared/observe/sink';
import { parseServerList } from './relay';
import { parseReactionConfig } from '@shared/reaction-config';
import { startWebServer } from './server';

const port = Number(process.env.DESKFLOW_WEB_PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DESKFLOW_WEB_PORT must be 1–65535.');
const rawServers = process.env.CHAT_SERVER ?? '127.0.0.1:7001,127.0.0.1:7002';
const authUrl = process.env.CHAT_AUTH_URL ?? 'http://127.0.0.1:8100';
const mediaUrl = process.env.DESKFLOW_MEDIA_SERVER ?? 'http://127.0.0.1:18801';
// Test harness only: with CHAT_OBSERVE=1 the page may post its events to the local collector.
const observeOrigin = observeOriginOf(observeFromEnv(process.env));
const reaction = parseReactionConfig(process.env, (reason) => { process.stderr.write(`reaction-config: ${reason}; using the default\n`); });
const server = await startWebServer({ port, reaction, chatServers: parseServerList(rawServers), authUrl, mediaUrl, assetsDir: path.resolve('.run/web-chat/client'), ...(observeOrigin && { observeOrigin }), log: (event, fields) => { process.stderr.write(`${event} ${JSON.stringify(fields)}\n`); } });
process.stdout.write(`DeskFlow browser chat: ${server.url}\nRelaying WebSocket bytes to ${rawServers}; signing in through ${authUrl}.\n`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void server.close(); });

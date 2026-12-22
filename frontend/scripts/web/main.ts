import path from 'node:path';
import { observeFromEnv } from '@shared/observe/event';
import { DEFAULT_OBSERVE_URL, observeOriginOf } from '@shared/observe/sink';
import { parseServerList } from './relay';
import { parseReactionConfig } from '@shared/reaction-config';
import { startWebServer } from './server';

const port = Number(process.env.DESKFLOW_WEB_PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DESKFLOW_WEB_PORT must be 1–65535.');
const rawServers = process.env.CHAT_SERVER ?? '127.0.0.1:7001,127.0.0.1:7002';
const authUrl = process.env.CHAT_AUTH_URL ?? 'http://127.0.0.1:8100';
const mediaUrl = process.env.DESKFLOW_MEDIA_SERVER ?? 'http://127.0.0.1:18801';
// Test harness only: with CHAT_OBSERVE=1 the page may post its events to the local collector.
const observe = observeFromEnv(process.env);
const observeOrigin = observeOriginOf(observe);
const reaction = parseReactionConfig(process.env, (reason) => { process.stderr.write(`reaction-config: ${reason}; using the default\n`); });
const server = await startWebServer({ port, reaction, chatServers: parseServerList(rawServers), authUrl, mediaUrl, svc: { auth: authUrl, core: mediaUrl, ...(observe && { observe: observe.url ?? DEFAULT_OBSERVE_URL }) }, assetsDir: path.resolve(process.env.DESKFLOW_WEB_ASSETS ?? '.run/web-chat/client'), ...(observeOrigin && { observeOrigin }), ...(process.env.DESKFLOW_PUBLIC_URL && { publicUrl: process.env.DESKFLOW_PUBLIC_URL }), log: (event, fields) => { process.stderr.write(`${event} ${JSON.stringify(fields)}\n`); } });
// Observing on: the page only emits with ?observe=1 in its URL, so the printed link carries it (and the run id).
const pageUrl = new URL(process.env.DESKFLOW_PUBLIC_URL ?? server.url);
if (observe) {
  pageUrl.searchParams.set('observe', '1');
  if (observe.runId) pageUrl.searchParams.set('run_id', observe.runId);
  // Through a tunnel the viewer's 127.0.0.1 is their own machine: the page posts to this server, which passes the events on.
  if (process.env.DESKFLOW_PUBLIC_URL) pageUrl.searchParams.set('observe_url', `${pageUrl.origin}/svc/observe`);
}
process.stdout.write(`DeskFlow browser chat: ${observe ? pageUrl.toString() : server.url}\nRelaying WebSocket bytes to ${rawServers}; signing in through ${authUrl}.\n`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void server.close(); });

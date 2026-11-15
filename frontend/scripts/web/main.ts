import path from 'node:path';
import { parseServerList } from './relay';
import { startWebServer } from './server';

const port = Number(process.env.DESKFLOW_WEB_PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DESKFLOW_WEB_PORT must be 1–65535.');
const rawServers = process.env.CHAT_SERVER ?? '127.0.0.1:7001,127.0.0.1:7002';
const authUrl = process.env.CHAT_AUTH_URL ?? 'http://127.0.0.1:8100';
const mediaUrl = process.env.DESKFLOW_MEDIA_SERVER ?? 'http://127.0.0.1:18801';
const server = await startWebServer({ port, chatServers: parseServerList(rawServers), authUrl, mediaUrl, assetsDir: path.resolve('.run/web-chat/client'), log: (event, fields) => { process.stderr.write(`${event} ${JSON.stringify(fields)}\n`); } });
process.stdout.write(`DeskFlow browser chat: ${server.url}\nRelaying WebSocket bytes to ${rawServers}; signing in through ${authUrl}.\n`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void server.close(); });

import path from 'node:path';
import { startWebServer } from './server';

const port = Number(process.env.DESKFLOW_WEB_PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DESKFLOW_WEB_PORT must be 1–65535.');
const chatServer = process.env.DESKFLOW_CHAT_SERVER;
if (!chatServer) throw new Error('DESKFLOW_CHAT_SERVER must be set (e.g. localhost:<port>).');
const server = await startWebServer({ port, chatServer, assetsDir: path.resolve('.run/web-chat/client'), log: (event, fields) => { process.stderr.write(`${event} ${JSON.stringify(fields)}\n`); } });
process.stdout.write(`DeskFlow browser chat: ${server.url}\nRelaying WebSocket bytes to ${chatServer}.\nAlice in the browser, Bob in Electron, conversation 1.\n`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void server.close(); });

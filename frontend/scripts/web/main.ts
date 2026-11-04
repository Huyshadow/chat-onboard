import path from 'node:path';
import { startWebServer } from './server';

const port = Number(process.env.DESKFLOW_WEB_PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DESKFLOW_WEB_PORT must be 1–65535.');
const server = await startWebServer({ port, assetsDir: path.resolve('.run/web-chat/client') });
process.stdout.write(`DeskFlow browser chat: ${server.url}\nAlice in the browser, Bob in Electron, conversation 1.\n`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void server.close(); });

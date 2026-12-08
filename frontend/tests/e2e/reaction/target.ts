import fs from 'node:fs';
import path from 'node:path';
import { startWebServer } from '../../../scripts/web/server';
import { parseReactionConfig } from '../../../src/shared/reaction-config';
import { webOptions } from '../../helpers/web-accounts';

const ASSETS_DIR = '.run/web-chat/client';

export interface Target { url: string; close(): Promise<void> }

export async function startTarget(): Promise<Target> {
  const external = process.env.REACTION_TARGET_URL;
  if (external) return { url: external, close: async () => {} };
  const assetsDir = path.resolve(ASSETS_DIR);
  if (!fs.existsSync(path.join(assetsDir, 'index.html'))) {
    throw new Error(`web client build not found at ${ASSETS_DIR}/index.html; run \`pnpm web:build\` first`);
  }
  // The page under measure never uses the relay, so the relay target is a placeholder.
  const server = await startWebServer({ ...webOptions('localhost:1', assetsDir), reaction: parseReactionConfig(process.env) });
  return { url: server.url, close: () => server.close() };
}

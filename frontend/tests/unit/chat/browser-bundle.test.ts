import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import { sourceAliases } from '../../../vite.paths.config';

describe('browser chat Worker bundle', () => {
  it('builds without reaching a Node-only module', async () => {
    // Vite externalizes `node:` builtins for the browser and Rollup then fails on their named imports.
    await expect(
      build({
        configFile: false,
        logLevel: 'silent',
        resolve: { alias: sourceAliases },
        build: { write: false, minify: false, lib: { entry: 'src/chat/web/chat.worker.ts', formats: ['es'] } },
      }),
    ).resolves.toBeDefined();
  });
});

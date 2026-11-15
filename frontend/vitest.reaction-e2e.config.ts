import { sourceAliases } from './vite.paths.config';
import { defineConfig } from 'vitest/config';

// The Reaction Framing e2e against the real server; run through scripts/reaction-e2e.sh, which starts it.
export default defineConfig({
  resolve: { alias: sourceAliases },
  test: {
    include: ['tests/reaction-e2e/**/*.e2e.ts'],
    environment: 'node',
    testTimeout: 180_000,
    fileParallelism: false,
  },
});

import { sourceAliases } from './vite.paths.config';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: sourceAliases },
  test: {
    include: ['tests/lab/**/*.lab.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 30_000,
  },
});

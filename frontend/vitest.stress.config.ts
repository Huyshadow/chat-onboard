import { sourceAliases } from './vite.paths.config';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: sourceAliases },
  test: {
    include: ['tests/stress/**/*.stress.ts'],
    environment: 'node',
    testTimeout: 120_000,
  },
});

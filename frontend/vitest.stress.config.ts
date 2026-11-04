import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/stress/**/*.stress.ts'],
    environment: 'node',
    testTimeout: 120_000,
  },
});

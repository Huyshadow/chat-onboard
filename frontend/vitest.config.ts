import { sourceAliases } from './vite.paths.config';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: sourceAliases },
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      reporter: ['text-summary', 'json-summary', 'html', 'json', 'lcov'],
      reportsDirectory: 'coverage',
    },
    projects: [
      {
        resolve: { alias: sourceAliases },
        test: {
          name: 'node',
          include: ['tests/unit/**/*.test.ts', 'tests/contract/**/*.test.ts', 'tests/web/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        resolve: { alias: sourceAliases },
        esbuild: { jsx: 'automatic' },
        test: {
          name: 'component',
          include: ['tests/component/**/*.test.tsx'],
          environment: 'happy-dom',
        },
      },
    ],
  },
});

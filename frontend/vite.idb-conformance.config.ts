import { sourceAliases } from './vite.paths.config';
import { defineConfig } from 'vite';

export default defineConfig({
  resolve: { alias: sourceAliases },
  root: 'tests/browser/idb-conformance',
  build: { outDir: '../../../.run/idb-conformance', emptyOutDir: true },
});

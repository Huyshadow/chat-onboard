import { sourceAliases } from './vite.paths.config';
import { defineConfig } from 'vite';

export default defineConfig({
  resolve: { alias: sourceAliases },
});

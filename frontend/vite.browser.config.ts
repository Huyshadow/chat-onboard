import { rendererAliases } from './vite.paths.config';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // REACTION_BENCH=1 bundles the renderer benchmark's renderers and sprite sheets; shipped builds leave them out (rendererAliases).
  resolve: { alias: rendererAliases() },
  root: 'web', plugins: [react()],
  // tlottie: prebundling would move its relative worker/wasm URLs into .vite/deps (its README); production builds are unaffected.
  optimizeDeps: { exclude: ['tlottie'] },
  build: { outDir: '../.run/web-chat/client', emptyOutDir: true },
});

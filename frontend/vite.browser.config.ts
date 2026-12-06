import { sourceAliases } from './vite.paths.config';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  resolve: { alias: sourceAliases },
  root: 'web', plugins: [react()],
  // tlottie: prebundling would move its relative worker/wasm URLs into .vite/deps (its README); production builds are unaffected.
  optimizeDeps: { exclude: ['tlottie'] },
  build: { outDir: '../.run/web-chat/client', emptyOutDir: true },
});

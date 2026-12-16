import { fileURLToPath } from 'node:url';
import { rendererAliases } from './vite.paths.config';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // REACTION_BENCH=1 bundles the renderer benchmark's renderers and sprite sheets; shipped builds leave them out (rendererAliases).
  // The bar reacts' files go inside the JS (bundled-inline.web.ts): on the web a bundled file would otherwise be fetched on first use.
  resolve: { alias: [{ find: /^\.\/bundled-inline$/, replacement: fileURLToPath(new URL('src/renderer/lib/reaction-anim/assets/bundled-inline.web.ts', import.meta.url)) }, ...rendererAliases()] },
  root: 'web', plugins: [react()],
  // The chat worker's console level (src/chat/web/chat.worker.ts): warn unless DESKFLOW_LOG_LEVEL asks for more at build time.
  define: { DESKFLOW_WEB_LOG_LEVEL: JSON.stringify(process.env.DESKFLOW_LOG_LEVEL ?? 'warn') },
  // tlottie: prebundling would move its relative worker/wasm URLs into .vite/deps (its README); production builds are unaffected.
  optimizeDeps: { exclude: ['tlottie'] },
  build: { outDir: '../.run/web-chat/client', emptyOutDir: true },
});

import { defineConfig } from 'vite';

export default defineConfig({
  build: { ssr: 'scripts/web/main.ts', outDir: '.run/web-chat/server', target: 'node22', rollupOptions: { output: { entryFileNames: 'main.mjs' } } },
});

import { sourceAliases } from './vite.paths.config';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  resolve: { alias: sourceAliases },
  root: 'web', plugins: [react()],
  build: { outDir: '../.run/web-chat/client', emptyOutDir: true },
});

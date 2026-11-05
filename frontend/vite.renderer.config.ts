import { sourceAliases } from './vite.paths.config';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  resolve: { alias: sourceAliases },
  plugins: [react()],
  build: { rollupOptions: { input: { main_window: 'index.html' } } },
});

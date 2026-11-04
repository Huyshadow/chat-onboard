import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'web', plugins: [react()],
  build: { outDir: '../.run/web-chat/client', emptyOutDir: true },
});

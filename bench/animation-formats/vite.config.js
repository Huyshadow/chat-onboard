import { defineConfig } from 'vite';

export default defineConfig({
  // Reachable from a phone on the same LAN.
  server: { host: true, port: 5188, strictPort: true },
  preview: { host: true, port: 5188, strictPort: true },
});

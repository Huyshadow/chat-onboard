import { sourceAliases } from './vite.paths.config';
import { defineConfig } from 'vite';
import { signingFrom, UPDATE_FEED } from './release.config';

// The updater refuses to run in an unsigned build, so main has to know which kind it is. This is the
// signing config forge.config.ts also reads, for the platform being built (Forge builds for the host).
const signing = signingFrom(process.env);
const signed = process.platform === 'darwin' ? signing.mac === 'signed' : process.platform === 'win32' ? signing.windows === 'signed' : false;

// The feed is handed over the same way, so main never imports release.config.ts and its signing code.
// Forge externalizes `builtinModules`, and Node 22 (CI) does not list node:sqlite there, so Rollup would try to
// bundle it and fail; Node 24 lists it, which is why the build passes locally.
export default defineConfig({
  resolve: { alias: sourceAliases },
  define: { DESKFLOW_SIGNED: JSON.stringify(signed), DESKFLOW_UPDATE_FEED: JSON.stringify(UPDATE_FEED) },
  build: { rollupOptions: { external: ['node:sqlite'] } },
});

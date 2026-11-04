import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { MakerZIP } from '@electron-forge/maker-zip';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FUSES } from './fuses.config';
import { signingFrom } from './release.config';

// Throws on a half-configured signer, or on an unsigned DESKFLOW_RELEASE=1 run (release.config.ts).
const signing = signingFrom(process.env);

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    appBundleId: 'sg.simpleai.chatlearning',
    appCategoryType: 'public.app-category.productivity',
    ...signing.packager,
  },
  rebuildConfig: {},
  makers: [
    new MakerZIP({}, ['darwin']),
    new MakerDMG({ format: 'ULFO' }, ['darwin']),
  ],
  plugins: [
    new VitePlugin({
      build: [
        { entry: 'src/main/main.ts', config: 'vite.main.config.ts', target: 'main' },
        { entry: 'src/preload/preload.ts', config: 'vite.preload.config.ts', target: 'preload' },
        { entry: 'src/preload/preload-sqlite.ts', config: 'vite.preload.config.ts', target: 'preload' },
        { entry: 'src/chat/chat-worker.ts', config: 'vite.main.config.ts', target: 'main' },
        { entry: 'src/db/db-worker.ts', config: 'vite.main.config.ts', target: 'main' },
      ],
      renderer: [{ name: 'main_window', config: 'vite.renderer.config.ts' }],
    }),
    new FusesPlugin(FUSES),
  ],
};

export default config;

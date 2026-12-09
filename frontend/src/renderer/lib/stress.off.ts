import type { StressTests } from './stress';

// What a shipped build gets in place of stress.ts (vite.paths.config.ts rendererAliases): no stress tests, no buttons.
export const stressTests: StressTests | null = null;

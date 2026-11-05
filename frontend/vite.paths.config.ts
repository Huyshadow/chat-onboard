import { fileURLToPath } from 'node:url';
import { compilerOptions } from './tsconfig.base.json';

// Keep Vite (including workers) and Vitest aligned with TypeScript's aliases.
export const sourceAliases = Object.fromEntries(
  Object.entries(compilerOptions.paths).map(([alias, [target]]) => [
    alias.replace('/*', ''),
    fileURLToPath(new URL(target!.replace('/*', ''), import.meta.url)),
  ]),
);

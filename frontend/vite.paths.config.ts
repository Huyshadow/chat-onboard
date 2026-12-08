import { fileURLToPath } from 'node:url';
import { compilerOptions } from './tsconfig.base.json';

// Keep Vite (including workers) and Vitest aligned with TypeScript's aliases.
export const sourceAliases = Object.fromEntries(
  Object.entries(compilerOptions.paths).map(([alias, [target]]) => [
    alias.replace('/*', ''),
    fileURLToPath(new URL(target!.replace('/*', ''), import.meta.url)),
  ]),
);

/**
 * The renderer and web builds' aliases. Without REACTION_BENCH=1 the renderer benchmark's module (bench-renderers.ts)
 * resolves to an empty stub, so the build never loads it: none of its chunks, and none of the files it references (the
 * sprite sheets, tlottie's worker and wasm), are emitted. A dead `import()` alone is not enough: Vite emits a module's
 * assets when it loads it, before tree-shaking drops the call.
 */
export const rendererAliases = (bench = process.env.REACTION_BENCH === '1'): { find: string | RegExp; replacement: string }[] => [
  ...(bench ? [] : [{ find: /^\.\/bench-renderers$/, replacement: fileURLToPath(new URL('src/renderer/features/chat/presentation/reactions/bench-renderers.off.ts', import.meta.url)) }]),
  ...Object.entries(sourceAliases).map(([find, replacement]) => ({ find, replacement })),
];

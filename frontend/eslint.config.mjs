import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const restrict = (patterns) => ['error', { patterns }];
const node = ['node:*', 'fs', 'fs/*', 'path', 'os', 'child_process', 'crypto', 'net', 'http', 'https', 'url', 'stream', 'worker_threads'];

export default tseslint.config(
  { ignores: ['.vite/**', '.run/**', 'out/**', 'node_modules/**', 'test-results/**', 'playwright-report/**', '.claude/**', '.codex/**', '.superpowers/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: { project: ['./tsconfig.json', './tsconfig.web.json', './tsconfig.e2e.json'], tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports', disallowTypeAnnotations: false }],
      // Stripping control characters from hostile input is the point of those patterns.
      'no-control-regex': 'off',
    },
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      // The renderer is untrusted and has no Node: only shared code and the page's own libraries.
      'no-restricted-imports': restrict([{ group: ['electron', 'electron/*', ...node], message: 'The renderer has no Node or Electron.' }]),
    },
  },
  {
    files: ['src/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': restrict([{ group: ['electron', 'electron/*', ...node], message: 'src/shared runs in every process, the renderer included.' }, { group: ['**/main/**', '**/renderer/**', '**/platform/**', '**/preload/**', '**/chat/*', '**/indexer/*'], message: 'src/shared imports nothing above it.' }]),
    },
  },
  {
    files: ['src/platform/**/*.ts'],
    rules: {
      'no-restricted-imports': restrict([{ group: ['electron', 'electron/*'], message: 'src/platform is Electron-free.' }, { group: ['**/main/**', '**/renderer/**', '**/preload/**', '../chat/*', '../indexer/*'], message: 'main -> workers -> platform -> shared.' }]),
    },
  },
  {
    files: ['src/chat/**/*.ts'],
    rules: {
      'no-restricted-imports': restrict([{ group: ['**/main/**', '**/renderer/**', '**/preload/**', '**/indexer/**'], message: 'A worker imports neither main nor a sibling worker.' }]),
    },
  },
  {
    files: ['src/shared/chat-domain.ts'],
    rules: {
      'no-restricted-imports': restrict([{ regex: '.*', message: 'Chat domain values have no framework or adapter dependencies.' }]),
    },
  },
  {
    files: ['src/chat/application/**/*.ts'],
    rules: {
      'no-restricted-imports': restrict([{ regex: '^(?!\\./(?!\\.\\.(?:/|$))(?!.*?/\\.\\.(?:/|$))|\\.\\./\\.\\./shared/(?:chat-domain|chat-view)$)', message: 'The chat application imports only its own modules and the plain shared chat modules.' }]),
    },
  },
  {
    files: ['src/renderer/features/chat/application/**/*.ts'],
    rules: {
      'no-restricted-imports': restrict([{ regex: '^(?!\\./(?!\\.\\.(?:/|$))(?!.*?/\\.\\./|.*?/\\.\\.$)|\\.\\./\\.\\./\\.\\./\\.\\./shared/(?:chat-domain|chat-view)$)', message: 'Renderer chat application imports only its own modules and the plain shared chat modules.' }]),
    },
  },
  {
    files: ['src/db/**/*.ts'],
    rules: {
      'no-restricted-imports': restrict([{ group: ['**/main/**', '**/renderer/**', '**/preload/**', '**/chat/**', '**/indexer/**'], message: 'A worker imports neither main nor a sibling worker.' }]),
    },
  },
  {
    files: ['src/indexer/**/*.ts'],
    rules: {
      'no-restricted-imports': restrict([{ group: ['**/main/**', '**/renderer/**', '**/preload/**', '**/chat/**'], message: 'A worker imports neither main nor a sibling worker.' }]),
    },
  },
  { files: ['**/*.mjs', '**/*.js'], ...tseslint.configs.disableTypeChecked },
  {
    files: ['tests/**/*.{ts,tsx}', 'scripts/**/*.ts', '*.config.ts', '*.config.mjs'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
);

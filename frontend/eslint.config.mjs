import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Cover aliases as well as relative spellings in process-boundary globs.
const restrict = (patterns) => ['error', { patterns: patterns.map((pattern) => {
  if (!pattern.group) return pattern;
  const aliases = pattern.group.flatMap((item) => {
    const match = /^(?:\*\*|\.\.)\/(chat|db|main|platform|preload|renderer|shared)\/(.*)$/.exec(item);
    return match ? [`@${match[1]}/${match[2]}`] : [];
  });
  return { ...pattern, group: [...pattern.group, ...aliases] };
}) }];
const node = ['node:*', 'fs', 'fs/*', 'path', 'os', 'child_process', 'crypto', 'net', 'http', 'https', 'url', 'stream', 'worker_threads'];

// Specifier regexes shared by the renderer layers. They are used twice: as no-restricted-imports `regex` patterns (static imports and
// re-exports) and as ImportExpression / import-type / require selectors, because no-restricted-imports does not look at import().
// The `/` in a selector regex is written \x2f: esquery ends a regex literal at the first `/`.
const NODE_OR_ELECTRON = '^(?:node:.*|electron(?:/.*)?|(?:fs|path|os|child_process|crypto|net|http|https|url|stream|worker_threads)(?:/.*)?)$';
const OTHER_PROCESSES = 'main|chat|db|platform|preload|indexer';
// Another process, by alias or by a relative path that climbs to the folder of that process.
const PROCESS_SPECIFIERS = [`^@(?:${OTHER_PROCESSES})/`, `^(?:\\.\\./)+(?:${OTHER_PROCESSES})(?:/|$)`];
const specifierPatterns = (regexes, message) => regexes.map((regex) => ({ regex, message }));
const specifierSyntax = (regexes, message, { computed = false } = {}) => ['error',
  ...regexes.flatMap((regex) => {
    const body = regex.replaceAll('/', '\\x2f');
    return [
      { selector: `ImportExpression[source.value=/${body}/]`, message },
      { selector: `TSImportType Literal[value=/${body}/]`, message },
      { selector: `CallExpression[callee.name='require'][arguments.0.value=/${body}/]`, message },
    ];
  }),
  ...(computed ? [{ selector: "ImportExpression[source.type!='Literal']", message: `${message} (a computed import() escapes the allowlist)` }] : []),
];

// Clean-architecture boundaries. An application module may import a sibling module or the plain shared
// values it names, nothing else: no framework, Node, adapter, schema or other process's application, whether
// by import, type-only import, re-export, dynamic import, import type expression or a path that escapes the
// folder. Plain shared values import only each other, so schemas depend on them and never the reverse.
// tests/unit/extraction/architecture-boundaries.test.ts runs fixtures through this exact configuration.
const PLAIN_SHARED = ['chat-domain', 'chat-view', 'chat-session-domain', 'settings-domain', 'auth-copy', 'react-state'];
const sibling = '\\./(?!\\.\\.(?:/|$))(?!.*?/\\.\\.(?:/|$))';
const noEscapingImports = (message) => [
  'error',
  { selector: 'ImportExpression', message },
  { selector: 'TSImportType', message },
  { selector: 'TSImportEqualsDeclaration', message },
  { selector: "CallExpression[callee.name='require']", message },
];
// A feature folder (application/<feature>/x.ts) may also import from another feature folder of the same application.
const featureSibling = '(?:\\./|\\.\\./(?!\\.\\.(?:/|$)))(?!.*?/\\.\\.(?:/|$))';
const applicationRule = (files, local, up, shared, message, sharedRoots) => ({
  files,
  rules: {
    'no-restricted-imports': restrict([{ regex: `^(?!${local}|(?:${'\\.\\./'.repeat(up)}shared|@shared)/(?:${[...shared.map((name) => 'domain/' + name), ...sharedRoots].join('|')})$)`, message }]),
    'no-restricted-syntax': noEscapingImports(message),
  },
});
const application = (dir, up, shared, message, sharedRoots = []) => [
  applicationRule([`${dir}/*.ts`], sibling, up, shared, message, sharedRoots),
  applicationRule([`${dir}/*/*.ts`], featureSibling, up + 1, shared, message, sharedRoots),
];
// An adapter may import its process's application and the plain shared values, never another process and never
// the composition root or entry that wires it: dependencies point inward, wiring points at the adapters.
const adapters = (dir, otherProcesses, roots, message, extra = []) => ({
  files: [`${dir}/adapters/**/*.ts`],
  rules: {
    'no-restricted-imports': restrict([
      { group: otherProcesses.map((name) => `**/${name}/**`), message },
      { regex: `^(?:(?:\\.\\./)+|@${dir.split('/')[1]}/)(?:${roots.join('|')})$`, message },
      ...extra,
    ]),
  },
});
// UI (presentation, app, web) allowlist: renderer code through the UI itself, the ports, the chat application and the libraries; no adapter, no other
// process, no IPC schema or raw desktop API (the UI names those types through features/chat/ports) and no observation module (the probe arrives through the ports and context).
const UI_MESSAGE = 'UI code never imports an adapter, another process or an IPC schema: take adapters from the entry that composes the page, and name their types from features/chat/ports.';
const UI_DENY = [
  ...PROCESS_SPECIFIERS,
  '(?:^|/)adapters(?:/|$)',
  '^@shared/(?:ipc|desktop-api)(?:/|$)',
  '^(?:\\.\\./)+shared/(?:ipc|desktop-api)(?:/|$)',
  '^@renderer/(?!(?:features/chat/(?:presentation|ports|application)|lib)/)',
];
const LIB_MESSAGE = 'A renderer library imports other libraries and shared values; never the app, the web page, the chat feature, the observation probe or another process.';
const LIB_UPWARD = ['^@renderer/(?:app|web|features|main|observe)(?:/|$)', '^(?:\\.\\./)+(?:app|web|features|main|observe)(?:/|$)'];
// A port holds types only: no exported value, no re-exported value, no default export, no top-level runtime statement.
const PORT_MESSAGE = 'A port is type-only: export interfaces and types, never a runtime value.';
const PORT_TYPE_ONLY = [
  "ExportNamedDeclaration[exportKind!='type'][declaration.type=/^(?:VariableDeclaration|FunctionDeclaration|ClassDeclaration|TSEnumDeclaration|TSModuleDeclaration)$/]",
  "ExportNamedDeclaration[exportKind!='type'][source] > ExportSpecifier[exportKind!='type']",
  "ExportNamedDeclaration[exportKind!='type'][source=null] > ExportSpecifier[exportKind!='type']",
  "ExportAllDeclaration[exportKind!='type']",
  'ExportDefaultDeclaration',
  'Program > VariableDeclaration, Program > FunctionDeclaration, Program > ClassDeclaration, Program > ExpressionStatement',
];
const architectureBoundaries = [
  // This block replaces the src/renderer/** import rule for these files, so it repeats the Node and Electron ban.
  adapters('src/renderer/features/chat', ['presentation', 'main', 'preload'], ['main', 'web/main'], 'A renderer adapter imports the chat application, plain shared values and renderer libraries; never the presentation layer, the app or web UI, another process, or the entry that wires it.', [{ group: ['electron', 'electron/*', ...node], message: 'The renderer has no Node or Electron.' }, { regex: '^@renderer/(?:app|web)(?:/|$)', message: 'A renderer adapter never imports the app or web UI.' }, { regex: '^(?:\\.\\./){3,}(?:app|web)(?:/|$)', message: 'A renderer adapter never imports the app or web UI.' }]),
  adapters('src/main', ['renderer', 'preload'], ['compose/.*', 'main', 'startup'], 'A desktop adapter imports the desktop application and plain shared values; never the renderer or preload, and never the compose modules, main entry or startup that wire it.'),
  adapters('src/chat', ['main', 'renderer', 'preload', 'indexer', 'db'], ['runtime', 'chat-worker'], 'A chat adapter imports the chat application and plain shared values only: no other process, and never the runtime or worker entry that composes it.'),
  ...application('src/chat/application', 2, ['chat-domain', 'chat-view', 'react-state'], 'The chat application imports only its own modules and the plain shared chat values.', ['limits', 'observe/event', 'observe/counts-hash', 'sha256-hex', 'react-part-path']),
  ...application('src/main/application', 2, ['chat-session-domain', 'settings-domain', 'auth-copy'], 'The desktop application imports only its own modules and the plain session and settings values.'),
  ...application('src/renderer/features/chat/application', 4, ['chat-view'], 'The renderer chat application imports only its own modules and the plain view values.', ['limits', 'observe/event', 'observe/counts-hash', 'round']),
  {
    // Everything under renderer/lib is a library: it knows the browser, workers, its asset files and shared values. The app, the web page,
    // the chat feature and the observation probe use it; it never reaches back into any of them or into another process.
    files: ['src/renderer/lib/**/*.ts'],
    rules: {
      'no-restricted-imports': restrict([
        { group: ['electron', 'electron/*', ...node], message: 'The renderer has no Node or Electron.' },
        ...specifierPatterns([...PROCESS_SPECIFIERS, ...LIB_UPWARD], LIB_MESSAGE),
      ]),
      'no-restricted-syntax': specifierSyntax([NODE_OR_ELECTRON, ...PROCESS_SPECIFIERS, ...LIB_UPWARD], LIB_MESSAGE),
    },
  },
  {
    files: ['src/shared/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': restrict([{ regex: `^(?!(?:\\./|@shared/domain/)(?:${PLAIN_SHARED.join('|')})$)`, message: 'Plain shared values import only each other: schemas depend on them, never the reverse.' }]),
      'no-restricted-syntax': noEscapingImports('Plain shared values import only each other.'),
    },
  },
  {
    // The innermost values stay import-free.
    files: ['src/shared/domain/chat-domain.ts'],
    rules: { 'no-restricted-imports': restrict([{ regex: '.*', message: 'Chat domain values have no framework or adapter dependencies.' }]) },
  },
];

export default tseslint.config(
  { ignores: ['.vite/**', '.run/**', 'out/**', 'node_modules/**', 'test-results/**', 'playwright-report/**', '.claude/**', '.codex/**', '.superpowers/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: { project: ['./tsconfig.json', './tsconfig.web.json', './tsconfig.e2e.json', './tsconfig.browser-store.json', './tsconfig.worker.json'], tsconfigRootDir: import.meta.dirname },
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
      // The renderer is untrusted and has no Node: only shared code and the page's own libraries; never another process.
      'no-restricted-imports': restrict([{ group: ['electron', 'electron/*', ...node], message: 'The renderer has no Node or Electron.' }, ...specifierPatterns(PROCESS_SPECIFIERS, 'The renderer reaches another process only through the preload bridge.')]),
    },
  },
  {
    // The entries (renderer/main.tsx, web/main.tsx) compose the page: they may name adapters, but still no other process.
    files: ['src/renderer/main.tsx', 'src/renderer/web/main.tsx'],
    rules: {
      'no-restricted-imports': restrict([
        { group: ['electron', 'electron/*', ...node], message: 'The renderer has no Node or Electron.' },
        ...specifierPatterns(PROCESS_SPECIFIERS, 'The page entry composes renderer code only; another process is reached through the preload bridge.'),
      ]),
      'no-restricted-syntax': specifierSyntax([NODE_OR_ELECTRON, ...PROCESS_SPECIFIERS], 'The page entry composes renderer code only; another process is reached through the preload bridge.'),
    },
  },
  {
    // UI code gets adapters injected by the entries (main.tsx, web/main.tsx) and names them through features/chat/ports.
    // An allowlist: other renderer code is reached only through the UI, the ports, the chat application and the libraries.
    files: ['src/renderer/features/chat/presentation/**/*.{ts,tsx}', 'src/renderer/app/**/*.{ts,tsx}', 'src/renderer/web/**/*.{ts,tsx}'],
    ignores: ['src/renderer/web/main.tsx'],
    rules: {
      'no-restricted-imports': restrict([
        { group: ['electron', 'electron/*', ...node], message: 'The renderer has no Node or Electron.' },
        ...specifierPatterns(UI_DENY, UI_MESSAGE),
      ]),
      'no-restricted-syntax': specifierSyntax([NODE_OR_ELECTRON, ...UI_DENY], UI_MESSAGE, { computed: true }),
    },
  },
  {
    // The contracts between UI and adapters: application ports and shared schemas only, and only types.
    files: ['src/renderer/features/chat/ports/**/*.ts'],
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      'no-restricted-imports': restrict([
        { group: ['electron', 'electron/*', ...node], message: 'The renderer has no Node or Electron.' },
        { group: ['**/adapters/**', '**/presentation/**', 'react', 'react-dom', 'react-dom/*'], message: 'A port names what UI and adapters agree on; it imports neither of them.' },
        ...specifierPatterns([...PROCESS_SPECIFIERS, '^@renderer/(?:app|web|main)(?:/|$)'], 'A port names what UI and adapters agree on; it imports neither of them.'),
      ]),
      '@typescript-eslint/consistent-type-exports': 'error',
      'no-restricted-syntax': ['error',
        ...specifierSyntax([NODE_OR_ELECTRON, ...PROCESS_SPECIFIERS], 'A port imports nothing from another process.').slice(1),
        ...PORT_TYPE_ONLY.map((selector) => ({ selector, message: PORT_MESSAGE })),
      ],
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
  ...architectureBoundaries,
  {
    files: ['src/db/**/*.ts'],
    rules: {
      'no-restricted-imports': restrict([{ group: ['**/main/**', '**/renderer/**', '**/preload/**', '**/chat/**', '**/indexer/**'], message: 'A worker imports neither main nor a sibling worker.' }]),
    },
  },
  // After the src/db/** block above: a later no-restricted-imports entry replaces an earlier one for the same file.
  adapters('src/db', ['main', 'renderer', 'preload', 'indexer', 'chat'], ['runtime', 'db-worker'], 'A db adapter imports plain shared values and other db adapters only: no other process, and never the runtime or worker entry that composes it.'),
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

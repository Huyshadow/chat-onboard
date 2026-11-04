import { FuseV1Options, FuseVersion, type FuseV1Config } from '@electron/fuses';

// Every fuse is set explicitly; a default is a decision nobody made. Forge 8's plugin-fuses takes
// @electron/fuses as a peer, so this enum and the library that flips the binary are one copy (M11).
export const FUSES = {
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  // Only protects against a writer who cannot also edit Info.plist, until the app is signed (M11).
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  // The binary's default, now stated. Trap handlers let V8 catch out-of-bounds WebAssembly memory access
  // with a signal instead of an explicit check on every access; DeskFlow ships no wasm, so turning them
  // off would only slow down wasm we might add, with no protection gained.
  [FuseV1Options.WasmTrapHandlers]: true,
} satisfies FuseV1Config;

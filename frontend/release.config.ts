import type { ForgePackagerOptions } from '@electron-forge/shared-types';

// Signing is configured only from the environment: no identity, key or password is ever in the repo.
// .env.release.example lists the names.
export const APPLE_VARS = ['APPLE_SIGN_IDENTITY', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'] as const;
export const WINDOWS_VARS = ['WINDOWS_CERTIFICATE_FILE', 'WINDOWS_CERTIFICATE_PASSWORD'] as const;

export interface Signing {
  mac: 'signed' | 'unsigned';
  windows: 'signed' | 'unsigned';
  packager: Pick<ForgePackagerOptions, 'osxSign' | 'osxNotarize' | 'windowsSign'>;
  /** For maker-squirrel: Setup.exe is a second binary and needs its own signature. */
  squirrel: { certificateFile?: string; certificatePassword?: string };
}

type Env = Readonly<Record<string, string | undefined>>;

/** A group is all-or-nothing: a half-configured signer is a release that signs some files and not others. */
function group<T extends readonly string[]>(env: Env, names: T): Record<T[number], string> | null {
  const present = names.filter((n) => (env[n] ?? '').trim() !== '');
  if (present.length === 0) return null;
  const missing = names.filter((n) => !present.includes(n));
  // Names only, never values: this message ends up in CI logs.
  if (missing.length > 0) throw new Error(`incomplete signing config: set ${missing.join(', ')} (or none of ${names.join(', ')})`);
  return Object.fromEntries(names.map((n) => [n, env[n]!.trim()])) as Record<T[number], string>;
}

export function signingFrom(env: Env): Signing {
  const apple = group(env, APPLE_VARS);
  const windows = group(env, WINDOWS_VARS);
  const release = env.DESKFLOW_RELEASE === '1';
  if (release && (!apple || !windows)) {
    const unsigned = [!apple && 'macOS', !windows && 'Windows'].filter(Boolean).join(' and ');
    throw new Error(`DESKFLOW_RELEASE=1 but ${unsigned} signing is not configured; an unsigned release is refused`);
  }

  const packager: Signing['packager'] = {};
  if (apple) {
    packager.osxSign = {
      identity: apple.APPLE_SIGN_IDENTITY,
      // Packager's default is to warn and ship an unsigned app when signing fails.
      continueOnError: false,
      optionsForFile: () => ({ hardenedRuntime: true, entitlements: 'build/entitlements.mac.plist' }),
    };
    packager.osxNotarize = {
      appleApiKey: apple.APPLE_API_KEY,
      appleApiKeyId: apple.APPLE_API_KEY_ID,
      appleApiIssuer: apple.APPLE_API_ISSUER,
    };
  }
  if (windows) {
    packager.windowsSign = { certificateFile: windows.WINDOWS_CERTIFICATE_FILE, certificatePassword: windows.WINDOWS_CERTIFICATE_PASSWORD };
  }
  return {
    mac: apple ? 'signed' : 'unsigned',
    windows: windows ? 'signed' : 'unsigned',
    packager,
    squirrel: windows ? { certificateFile: windows.WINDOWS_CERTIFICATE_FILE, certificatePassword: windows.WINDOWS_CERTIFICATE_PASSWORD } : {},
  };
}

/**
 * Where the updater looks. null until there is a server: the update service is then a no-op that says so.
 * Squirrel.Mac and Squirrel.Windows both append /<platform>/<arch>/<version> (update.electronjs.org's shape).
 */
export const UPDATE_FEED: string | null = null;

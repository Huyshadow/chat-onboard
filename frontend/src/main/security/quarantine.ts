// A file the user saves from chat came from someone else, exactly like a browser download. Chromium tags
// those so Gatekeeper / SmartScreen ask before the first open; the download policy refuses every Chromium download, so
// chat's "Save as…" is the only way such a file reaches disk and must carry the same tag itself.

export interface QuarantineDeps {
  platform: NodeJS.Platform;
  appName: string;
  /** macOS: write an extended attribute (via /usr/bin/xattr; Node has no xattr API). */
  setXattr(file: string, name: string, value: string): Promise<void>;
  /** Windows: write a file, used for the NTFS alternate data stream `<file>:Zone.Identifier`. */
  writeFile(file: string, data: string): Promise<void>;
  now?: () => number;
}

/** 0081 is what Chromium writes: "downloaded, not yet opened". */
export function quarantineValue(appName: string, nowMs: number): string {
  const seconds = Math.floor(nowMs / 1000).toString(16);
  return `0081;${seconds};${appName.replace(/;/g, '')};`;
}

// ZoneId 3 is the Internet zone, which is what makes SmartScreen check the file.
export const ZONE_IDENTIFIER = '[ZoneTransfer]\r\nZoneId=3\r\n';

/** Resolves false where there is no such tag (Linux) — never silently on a platform that has one. */
export async function markAsDownloaded(file: string, deps: QuarantineDeps): Promise<boolean> {
  switch (deps.platform) {
    case 'darwin':
      await deps.setXattr(file, 'com.apple.quarantine', quarantineValue(deps.appName, (deps.now ?? Date.now)()));
      return true;
    case 'win32':
      await deps.writeFile(`${file}:Zone.Identifier`, ZONE_IDENTIFIER);
      return true;
    default:
      return false;
  }
}

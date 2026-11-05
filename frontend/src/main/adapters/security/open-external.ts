import { shell } from 'electron';
import type { Logger } from '../../../platform/logger';
import { openExternalSafely } from './external-links';

// The only line in src/ allowed to name shell's opener; tests/unit/shell.test.ts fails on any other.
export function openExternalChecked(url: string, log: Logger): Promise<boolean> {
  return openExternalSafely(url, (u) => shell.openExternal(u), log);
}

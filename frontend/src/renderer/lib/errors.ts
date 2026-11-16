import type { ALL_CHANNELS } from '@shared/ipc/channels';
import type { FrameworkErrorCode } from '@shared/ipc/errors';

/** Every code main can answer with: the framework's, each channel's declared ones. */
export type ErrorCode = FrameworkErrorCode | BrowserErrorCode | (typeof ALL_CHANNELS)[number]['errors'][number];

/** Codes only the browser's Worker answers with; no desktop channel declares them. */
export type BrowserErrorCode = 'E_ATTACHMENT_NOT_SAVED';

/** A feature's wording; keyed by real codes, so a typo or a code nothing sends fails the typecheck. */
export type ErrorMessages = Partial<Record<ErrorCode, string>>;

const FALLBACK = 'Something went wrong. Try again.';


const DEFAULTS: ErrorMessages = {
  E_BUSY: 'A picker is already open.',
  E_TIMEOUT: 'DeskFlow took too long to answer. Try again.',
};

/** Feature wording first, then the app-wide defaults, then a generic line; never the raw code. */
export function messagesFrom(table: ErrorMessages): (code: string) => string {
  return (code) => table[code as ErrorCode] ?? DEFAULTS[code as ErrorCode] ?? FALLBACK;
}

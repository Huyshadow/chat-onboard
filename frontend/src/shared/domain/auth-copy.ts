/** The sign-in screen's wording, shared by the browser bridge and the desktop so both say the same thing. */
export const SESSION_ENDED = 'Your session ended, please sign in again';
export const SIGNED_OUT_LOCALLY = 'Signed out on this device; the server will expire the session.';
export const INVALID_CREDENTIALS = 'Invalid account name or password';
export const RATE_LIMITED = 'Too many attempts, try again in a minute';
export const SIGN_IN_UNAVAILABLE = 'Sign-in is unavailable, try again in a moment';
export const SIGN_IN_REJECTED = 'Enter an account name and password';
export const DEVICE_NOT_ALLOWED = 'This device is not allowed to sign in';

/** What a person is told when the account service refuses a login (or a refresh that cannot go on). */
export function loginFailureCopy(code: 'invalid_credentials' | 'session_ended' | 'device_revoked' | 'rate_limited' | 'bad_request' | 'unavailable'): string {
  switch (code) {
    case 'invalid_credentials':
      return INVALID_CREDENTIALS;
    case 'session_ended':
      return SESSION_ENDED;
    case 'rate_limited':
      return RATE_LIMITED;
    case 'bad_request':
      return SIGN_IN_REJECTED;
    case 'device_revoked':
      return DEVICE_NOT_ALLOWED;
    case 'unavailable':
      return SIGN_IN_UNAVAILABLE;
  }
}

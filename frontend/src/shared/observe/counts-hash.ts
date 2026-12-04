// Small hashes for the observe events (plain values only, so the Page, the chat process and the Worker all use it).
//
// `errorFields` is the `error` event's body: the stack's hash, never its message text.
// The hash is a checksum for comparing, not a security hash: FNV-1a over a canonical string, 8 hex digits.

/** FNV-1a, 32 bit, as 8 hex digits. Synchronous (the events are built on hot paths and Web Crypto is async). */
export function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** The frames of a stack, without the first line (`Error: <message>`): the message may carry text, the frames never do. */
const framesOf = (stack: string): string => {
  const lines = stack.split('\n');
  const first = lines.findIndex((l) => /^\s*at\s|@/.test(l));
  return first < 0 ? '' : lines.slice(first).join('\n');
};

export type ErrorMeta = {
  type: string;
  component: string;
  retryable: boolean;
};

/** The `error` event: what failed and where, and a hash of where it failed. A thrown value with no stack hashes by its type alone. */
export function errorFields(err: unknown, meta: ErrorMeta): ErrorMeta & { stack_hash: string } {
  const stack = err instanceof Error && typeof err.stack === 'string' ? framesOf(err.stack) : '';
  const name = err instanceof Error ? err.name : typeof err;
  return { ...meta, stack_hash: shortHash(stack !== '' ? stack : `${name}:${meta.type}:${meta.component}`) };
}

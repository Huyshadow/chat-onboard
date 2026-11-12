// Plain values, no zod: the renderer imports these too, and its bundle carries only zod/mini.

/** Client-first migration switches; DESKFLOW_CLIENT_FIRST is a comma list of `outbox-send` and `event-replay`. */
export interface ClientFirstFlags {
  outboxSendPath: boolean;
  eventReplay: boolean;
}

export const CLIENT_FIRST_OFF: Readonly<ClientFirstFlags> = Object.freeze({ outboxSendPath: false, eventReplay: false });

/** Reads the raw env value; unknown names are ignored. Always returns a fresh object, so callers may mutate it. */
export function parseClientFirstFlags(raw: string | undefined): ClientFirstFlags {
  const names = new Set((raw ?? '').split(',').map((name) => name.trim().toLowerCase()));
  return { outboxSendPath: names.has('outbox-send'), eventReplay: names.has('event-replay') };
}

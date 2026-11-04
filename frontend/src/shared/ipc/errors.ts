export const FRAMEWORK_ERROR_CODES = ['E_VALIDATION', 'E_FORBIDDEN', 'E_TIMEOUT', 'E_INTERNAL'] as const;
export type FrameworkErrorCode = (typeof FRAMEWORK_ERROR_CODES)[number];

export interface IpcErrorBody<C extends string> {
  code: C;
  message: string;
  retryable: boolean;
}

export type IpcResult<T, C extends string = never> =
  | { ok: true; data: T; correlationId: string }
  | { ok: false; error: IpcErrorBody<C | FrameworkErrorCode>; correlationId: string };

export class IpcError<C extends string = string> extends Error {
  constructor(
    readonly code: C,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'IpcError';
  }
}

export interface RequestEnvelopeShape {
  correlationId: string;
  payload: unknown;
}

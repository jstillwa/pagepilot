export class CodedError<TCode extends string = string> extends Error {
  readonly code: TCode;

  constructor(code: TCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export function getErrorMessage(
  err: unknown,
  maxLength = 500,
  fallback = 'Unexpected error',
): string {
  let raw: string | null = null;
  if (err instanceof Error && typeof err.message === 'string') {
    raw = err.message;
  } else if (typeof err === 'string') {
    raw = err;
  }

  if (raw === null) {
    return fallback;
  }
  return maxLength > 0 ? raw.slice(0, maxLength) : raw;
}

/**
 * Domain error taxonomy. The API layer maps these to HTTP status codes; the worker
 * uses them to decide retry vs. fail. Keeping them here means every layer agrees on
 * what "not found" or "quota exceeded" means.
 */

export type ErrorCode =
  | 'VALIDATION'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'UNSUPPORTED_MEDIA'
  | 'ENGINE_FAILURE'
  | 'STORAGE_FAILURE'
  | 'INTERNAL';

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(
    code: ErrorCode,
    message: string,
    opts: { httpStatus?: number; retryable?: boolean; details?: unknown; cause?: unknown } = {},
  ) {
    super(message, { cause: opts.cause });
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = opts.httpStatus ?? defaultStatus(code);
    this.retryable = opts.retryable ?? defaultRetryable(code);
    this.details = opts.details;
  }
}

function defaultStatus(code: ErrorCode): number {
  switch (code) {
    case 'VALIDATION':
      return 400;
    case 'UNAUTHENTICATED':
      return 401;
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'CONFLICT':
      return 409;
    case 'QUOTA_EXCEEDED':
      return 413;
    case 'RATE_LIMITED':
      return 429;
    case 'UNSUPPORTED_MEDIA':
      return 415;
    case 'ENGINE_FAILURE':
    case 'STORAGE_FAILURE':
    case 'INTERNAL':
      return 500;
  }
}

function defaultRetryable(code: ErrorCode): boolean {
  return code === 'ENGINE_FAILURE' || code === 'STORAGE_FAILURE' || code === 'RATE_LIMITED';
}

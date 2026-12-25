/**
 * When the storage behind the archive (an S3 bucket) fails, and how that is said.
 *
 * On 2026-12-21 the bucket's provider answered every call with "500 InternalError" for hours.
 * Uploads then failed as a generic internal error and nothing in the logs said "storage".
 * Now every failed call to the bucket writes ONE log line with the same fields, for an alert to
 * match:
 *
 *   {"level":50, "event":"storage_failure", "op":"put", "status":500, "code":"InternalError",
 *    "outage":true, "msg":"storage call failed"}
 *
 * - `op`: what was asked (put, get, getRange, stat, delete, check);
 * - `status`: the HTTP status the storage answered, or null when it did not answer (timeout,
 *   refused connection, name not found);
 * - `code`: its error code (InternalError, AccessDenied, …) or the network error's (ETIMEDOUT, …);
 * - `outage`: true when trying again later may work (5xx, timeout, network); such a failure
 *   becomes a {@link StorageUnavailableError}, which the routes answer with 503 and
 *   "storage is unavailable, try again later". False for an answer that will not change by
 *   itself (403 AccessDenied, NoSuchBucket): a setup problem, still logged, still a 500.
 *
 * "Not found" is an ordinary answer (a blob that is not there yet), not a failure: never logged.
 */

export interface StorageFailure {
  op: string;
  status: number | null;
  code: string;
  outage: boolean;
}

/** Called once per failed storage call. */
export type StorageFailureLog = (failure: StorageFailure) => void;

export const STORAGE_UNAVAILABLE_MESSAGE =
  'The archive’s storage is unavailable right now. Please try again in a few minutes.';

/** The storage could not be reached or failed on its side: worth trying again later. */
export class StorageUnavailableError extends Error {
  readonly op: string;
  readonly status: number | null;
  readonly code: string;

  constructor(failure: StorageFailure, options?: { cause?: unknown }) {
    super(STORAGE_UNAVAILABLE_MESSAGE, options);
    this.name = 'StorageUnavailableError';
    this.op = failure.op;
    this.status = failure.status;
    this.code = failure.code;
  }
}

// Network failures: the storage did not answer at all, or not in time.
const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);
const TIMEOUT_NAMES = new Set(['TimeoutError', 'RequestTimeout', 'RequestTimeoutException']);

interface SdkError {
  name?: string;
  code?: string;
  Code?: string;
  $metadata?: { httpStatusCode?: number };
  $response?: { statusCode?: number };
}

/** What a thrown error says about the storage. Null for "not found" (an ordinary answer). */
export function describeStorageError(op: string, err: unknown): StorageFailure | null {
  const e = (err ?? {}) as SdkError;
  const status = e.$metadata?.httpStatusCode ?? e.$response?.statusCode ?? null;
  const named = e.Code ?? e.name;
  // A missing bucket also answers 404, but it is no ordinary "not found": nothing can be stored.
  if (named !== 'NoSuchBucket' && (status === 404 || named === 'NoSuchKey' || named === 'NotFound')) return null;
  const code = safeCode(e.Code ?? (e.name && e.name !== 'Error' ? e.name : undefined) ?? e.code);
  const outage =
    (status !== null && status >= 500) ||
    TIMEOUT_NAMES.has(e.name ?? '') ||
    NETWORK_CODES.has(e.code ?? '') ||
    NETWORK_CODES.has(e.name ?? '');
  return { op, status: status ?? null, code: NETWORK_CODES.has(e.code ?? '') ? String(e.code) : code, outage };
}

/** A code as the storage gave it, if it looks like one (InternalError, ETIMEDOUT); else "Unknown".
 *  It is shown to anyone (/healthz/storage), so free text from the storage never passes. */
function safeCode(code: unknown): string {
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(code) ? code : 'Unknown';
}

/** Without a logger of the process's own (the derive worker): the same line, as pino writes it. */
export const consoleStorageFailureLog: StorageFailureLog = (f) => {
  // eslint-disable-next-line no-console
  console.error(
    JSON.stringify({ level: 50, time: Date.now(), event: 'storage_failure', ...f, msg: 'storage call failed' }),
  );
};

/** A pino logger's way of writing the line (the API's `app.log`). */
export function pinoStorageFailureLog(log: { error: (obj: object, msg: string) => void }): StorageFailureLog {
  return (f) => log.error({ event: 'storage_failure', ...f }, 'storage call failed');
}

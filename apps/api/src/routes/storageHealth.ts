import type { FastifyInstance, FastifyReply } from 'fastify';
import type { BlobStore } from '../storage/blobStore.js';
import { StorageUnavailableError, describeStorageError } from '../storage/storageFailure.js';

/**
 * GET /healthz/storage: can the storage holding item files be reached now?
 *
 *   200 {"status":"ok","checked":"2026-12-22T18:00:00Z"}
 *   503 {"status":"unavailable","reason":"storage answered 500 InternalError","checked":"…"}
 *
 * For a monitor (Uptime Kuma), not for the container's health check: storage being down must not
 * make Docker treat the API as broken, since everything that does not need a file still works.
 * The answer is kept for 30 s and probes that arrive together share one call, so a monitor or a
 * visitor cannot make the archive call its storage more than about twice a minute. The reason names
 * the storage's status and error code only: never its address, bucket or keys.
 */
export function registerStorageHealthRoute(
  app: FastifyInstance,
  blobStore: BlobStore,
  opts: { ttlMs?: number; timeoutMs?: number; now?: () => number } = {},
): void {
  app.get('/healthz/storage', storageHealthHandler(blobStore, opts));
}

interface Answer {
  ok: boolean;
  reason?: string;
  checked: string;
}

export function storageHealthHandler(
  blobStore: BlobStore,
  opts: { ttlMs?: number; timeoutMs?: number; now?: () => number } = {},
) {
  const ttl = opts.ttlMs ?? 30_000;
  const timeout = opts.timeoutMs ?? 10_000;
  const now = opts.now ?? Date.now;
  let last: { at: number; answer: Answer } | null = null;
  let inFlight: Promise<Answer> | null = null;

  const probe = async (): Promise<Answer> => {
    const checked = new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
    if (!blobStore.check) return { ok: true, checked };
    let timer: NodeJS.Timeout | undefined;
    // On timeout the call itself is broken off too, so probes that hang cannot pile up.
    const abort = new AbortController();
    try {
      await Promise.race([
        blobStore.check(abort.signal),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('timeout'));
            abort.abort();
          }, timeout);
        }),
      ]);
      return { ok: true, checked };
    } catch (err) {
      return { ok: false, reason: reasonOf(err, timeout), checked };
    } finally {
      clearTimeout(timer);
    }
  };

  return async (_req: unknown, reply: FastifyReply) => {
    if (!last || now() - last.at >= ttl) {
      inFlight ??= probe().finally(() => {
        inFlight = null;
      });
      const answer = await inFlight;
      last = { at: now(), answer };
    }
    const { answer } = last;
    return reply
      .status(answer.ok ? 200 : 503)
      .header('cache-control', 'no-store')
      .send(
        answer.ok
          ? { status: 'ok', checked: answer.checked }
          : { status: 'unavailable', reason: answer.reason, checked: answer.checked },
      );
  };
}

function reasonOf(err: unknown, timeoutMs: number): string {
  if (err instanceof Error && err.message === 'timeout') return `no answer within ${timeoutMs / 1000} s`;
  if (err instanceof StorageUnavailableError) {
    return err.status !== null ? `storage answered ${err.status} ${err.code}` : `no answer (${err.code})`;
  }
  const f = describeStorageError('check', err);
  if (f) return f.status !== null ? `storage answered ${f.status} ${f.code}` : `storage failed (${f.code})`;
  return 'the storage has no such bucket';
}

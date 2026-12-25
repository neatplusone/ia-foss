import type { ItemPushRunner } from './export/itemPushJobs.js';
import type { KeypairVerifier } from './ias3/auth.js';
import type { BlobStore } from './storage/blobStore.js';
import type { ItemRepository } from './repo/types.js';
import type { DeriveQueue } from './derive/queue.js';
import type { PrismaClient } from '@ia-foss/db';
import type { ItemImportRunner } from './import/itemImportJobs.js';
import type { FetchFn } from './import/iaImport.js';

/**
 * Per-visitor view de-duplication backend (CONTRACT §6, D-stats). `POST /services/view/{id}` counts
 * at most one view per visitor per item per 24h window. The implementations live in
 * `routes/services.ts`: `RedisViewDedup` (production — `SET view:{id}:{hash} 1 NX EX 86400`) and
 * `InMemoryViewDedup` (the deterministic test double). The visitor hash is computed in the route (a
 * salted SHA-256 of the client IP — the raw IP is NEVER stored); this backend only sees the hash.
 */
export interface ViewDedup {
  /**
   * Mark a view for `(identifier, visitorHash)`. Returns true IFF this is the FIRST view in the TTL
   * window (the dedup key was newly set) — the only case the caller then counts. Returns false when
   * the key already existed OR on ANY backend error, so a Redis outage degrades to "not counted"
   * rather than failing the request.
   */
  markView(identifier: string, visitorHash: string, ttlSeconds: number): Promise<boolean>;
}

/**
 * Pluggable runtime dependencies for the ITEMS engine routes. Passed into
 * `buildServer(config, deps)` so tests inject in-memory/temp doubles and production wires
 * DB + S3 adapters behind the same interfaces (CONTRACT §6, §7, §8). All optional:
 * `buildServer` fills defaults (temp-FS blob store, in-memory repo, empty verifier, lazy Redis
 * view-dedup) so the existing `/healthz` test — `buildServer(loadConfig(env))` — keeps working
 * unchanged.
 */
export interface AppDeps {
  blobStore: BlobStore;
  repo: ItemRepository;
  keypairVerifier: KeypairVerifier;
  viewDedup: ViewDedup;
  /**
   * Best-effort derive queue (CONTRACT §8, D24). A successful ORIGINAL upload enqueues one derive
   * job here; the worker consumes it. OPTIONAL and best-effort by design: `undefined` (tests, or
   * derive disabled) means uploads simply enqueue nothing, and a live queue's failure never fails
   * the upload (see `enqueueDerive`). `buildServer` wires the BullMQ-backed default only when
   * `IA_DERIVE_ENABLED` is set, so the existing suites stay Redis-free.
   */
  deriveQueue?: DeriveQueue;
  /**
   * Imports of archive.org items for the web app: the job list (database) and the runner. Absent
   * on an in-memory install, where the import endpoints do not exist. Tests inject one with a
   * fake `fetchImpl` so nothing is ever requested from archive.org.
   */
  importJobs?: { prisma: PrismaClient; runner: ItemImportRunner; fetchImpl?: FetchFn };
  /** Sending items to archive.org (same rule: tests pass a runner with a fake `fetchImpl`). */
  pushJobs?: { prisma: PrismaClient; runner: ItemPushRunner };
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: AppDeps;
  }
}

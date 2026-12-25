import Fastify, { type FastifyInstance } from 'fastify';
import { type AppConfig, AppError } from '@ia-foss/core';
import type { AppDeps } from './deps.js';
import { getPrisma, type PrismaClient } from '@ia-foss/db';
import { InMemoryKeypairVerifier, PrismaKeypairVerifier } from './ias3/auth.js';
import type { KeypairVerifier } from './ias3/auth.js';
import { InMemoryItemRepository } from './repo/memory.js';
import { PrismaItemRepository } from './repo/prisma.js';
import type { ItemRepository } from './repo/types.js';
import { S3BlobStore, createBlobStore, sweepStaging } from './storage/blobStore.js';
import { STORAGE_UNAVAILABLE_MESSAGE, StorageUnavailableError, pinoStorageFailureLog } from './storage/storageFailure.js';
import { registerStorageHealthRoute } from './routes/storageHealth.js';
import { createWriteRateLimiter, registerRateLimiting } from './rate-limit.js';
import { registerIas3Routes } from './routes/ias3.js';
import { ensureDefaultCollections } from './native/collections.js';
import { registerImportItemRoutes } from './routes/importItems.js';
import { registerAdminItemRoutes } from './routes/adminItems.js';
import path from 'node:path';
import { ItemImportRunner, type ImportRunnerDeps } from './import/itemImportJobs.js';
import { WebSourceRunner } from './web/webSources.js';
import { RunnerLock } from './import/runnerLock.js';
import { registerPushItemRoutes } from './routes/pushItems.js';
import { registerStorageInfoRoutes } from './routes/storageInfo.js';
import { ItemPushRunner } from './export/itemPushJobs.js';
import { registerMetadataRoutes } from './routes/metadata.js';
import { registerDownloadRoutes } from './routes/download.js';
import { registerCompressRoutes } from './routes/compress.js';
import { registerViewArchiveRoutes } from './routes/viewArchive.js';
import { registerSearchRoutes } from './routes/search.js';
import { registerImgRoutes } from './routes/img.js';
import { registerServicesRoutes, RedisViewDedup } from './routes/services.js';
import { BullmqDeriveQueue, type DeriveQueue } from './derive/queue.js';

/**
 * Build the ITEMS-engine HTTP gateway (CONTRACT §6/§7). Pure factory so tests can
 * construct a server without binding a port.
 *
 * `deps` are the pluggable storage/repo/auth backends (see deps.ts). They are optional:
 * when omitted, infra-light defaults are used (content-addressed blob store — persistent
 * under `IA_BLOB_DIR`, else a throwaway temp dir; in-memory item repo; empty keypair
 * verifier) so the wire contract runs without live Postgres/S3. The DB + S3 adapters slot
 * behind the same interfaces later.
 */
/** A request address safe to write to a log: the value of any `token` parameter is removed. */
export function redactUrl(url: string | undefined): string | undefined {
  return url?.replace(/([?&]token=)[^&#]*/gi, '$1[removed]');
}

/**
 * rclone (and other S3 clients) send an upload's address as ONE encoded segment:
 * `PUT /item%2Fdir%2Ffile.txt`. archive.org's upload server reads the first encoded slash as the
 * one between item and file; an item name never contains a slash, so here too. Without this the
 * address reads as an item called `item/dir/file.txt` and the upload is refused as malformed.
 * Only the first segment is touched; the rest of the address is left exactly as sent.
 */
export function splitEncodedItemPath(url: string): string {
  const m = /^\/([^/?#]*?)%2[Ff]([^?#]*)(.*)$/s.exec(url);
  if (!m) return url;
  return `/${m[1]}/${m[2]}${m[3]}`;
}

export function buildServer(config: AppConfig, deps?: Partial<AppDeps>): FastifyInstance {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      // A signed link (`?token=…`) opens a file for as long as it is valid; anyone who can read the
      // logs must not be able to lift one out of them. Log the address without it.
      serializers: {
        req: (req: { method?: string; url?: string; host?: string; ip?: string }) => ({
          method: req.method,
          url: redactUrl(req.url),
          host: req.host,
          remoteAddress: req.ip,
        }),
      },
    },
    // IA sends long identifiers/filenames on ias3 PUT; keep the route param length generous.
    routerOptions: { maxParamLength: 1024 },
    rewriteUrl: (req) => splitEncodedItemPath(req.url ?? '/'),
  });

  app.decorate('config', config);
  // The per-keypair WRITE limiter (slice f, review #1): built once, null when rate limiting is off.
  // Enforced AFTER credential verification in the ias3 write handlers so an unverified/forged
  // credential can never consume (or exhaust) a real keypair's bucket. Always present on the root
  // instance so `req.server.writeRateLimiter` resolves in every scope.
  app.decorate('writeRateLimiter', createWriteRateLimiter(config));

  const resolvedDeps: AppDeps = {
    blobStore: deps?.blobStore ?? createBlobStore(),
    repo: deps?.repo ?? defaultRepo(),
    keypairVerifier: deps?.keypairVerifier ?? defaultKeypairVerifier(),
    // View-dedup backend for POST /services/view. RedisViewDedup is LAZY — it opens no connection
    // until a view is actually counted (only when config.stats.views is on), so building a server
    // never touches Redis and the existing suites keep running with no live Redis.
    viewDedup: deps?.viewDedup ?? new RedisViewDedup(config.redisUrl),
    // Derive queue: injected double in tests, else a lazy BullMQ queue ONLY when derive is enabled
    // (IA_DERIVE_ENABLED) — so the default no-DB/no-Redis suites enqueue nothing and open no socket.
    deriveQueue: deps?.deriveQueue ?? defaultDeriveQueue(config.redisUrl),
  };
  if (!deps?.blobStore) {
    // Each failed call to the bucket: one line in this server's log (storageFailure.ts).
    if (resolvedDeps.blobStore instanceof S3BlobStore) {
      resolvedDeps.blobStore.onFailure = pinoStorageFailureLog(app.log);
    }
    // Staging files no upload will come back for (left by uploads broken off, or by a stop).
    const incoming = resolvedDeps.blobStore.incomingDir;
    if (incoming) {
      app.addHook('onReady', async () => {
        const swept = await sweepStaging(incoming).catch(() => null);
        if (swept?.removed) app.log.info({ event: 'staging_sweep', ...swept }, 'removed leftover upload staging files');
      });
    }
  }

  // A file is recorded only while its content is still in the store (see repo watchContent).
  // Only for the store and the database this server set up itself, which belong together.
  if (!deps?.repo && !deps?.blobStore && resolvedDeps.repo instanceof PrismaItemRepository) {
    resolvedDeps.repo.watchContent(resolvedDeps.blobStore);
  }

  app.decorate('deps', resolvedDeps);

  // Every archive has the community collections (one per kind of upload). Missing ones are created
  // when the service starts, so a new install and an existing one both get them with no manual step;
  // an identifier that is already taken is never touched. Skipped for an injected repo (tests).
  if (!deps?.repo) {
    app.addHook('onReady', async () => {
      try {
        const created = await ensureDefaultCollections(resolvedDeps.repo);
        if (created.length) app.log.info({ created }, 'created the default collections');
      } catch (err) {
        app.log.warn({ err }, 'could not create the default collections');
      }
    });
  }

  // Release the derive queue's Redis connection on shutdown (no-op when unset / for an injected
  // double whose close() is a no-op).
  app.addHook('onClose', async () => {
    await resolvedDeps.deriveQueue?.close();
  });

  // ias3 uploads (CONTRACT §7, D28) are a single whole-body PUT — NO multipart. Stream the
  // raw body straight to the blob store rather than buffering it: these content-type parsers
  // hand the route the request stream as `request.body`. `*` catches octet-stream/image/*/
  // etc.; `text/plain` is overridden because Fastify's built-in text parser would otherwise
  // buffer (and lossily re-encode) binary payloads sent with that type. `application/json`
  // keeps its default parser for native routes — no ias3 client uploads raw bytes as JSON.
  const streamBody = (_req: unknown, payload: unknown, done: (err: Error | null, body?: unknown) => void) => {
    done(null, payload);
  };
  app.addContentTypeParser('*', streamBody);
  app.addContentTypeParser('text/plain', streamBody);

  app.get('/healthz', async () => ({ status: 'ok', engine: 'items' }));
  // For a monitor: can item files be stored and read now? (Not the container's health check.)
  registerStorageHealthRoute(app, resolvedDeps.blobStore);

  // Native JSON APIs use our envelope; the ias3 + CDX compat surfaces override this
  // per-route with IA's shapes (S3 XML / bare `error`) — see CONTRACT §1, §7.
  app.setErrorHandler((err, _req, reply) => {
    // The storage failed on its side or did not answer: already logged by the store, and worth
    // trying again later, which is what the answer says (and the header, for this archive's web app).
    if (err instanceof StorageUnavailableError) {
      return reply
        .status(503)
        .header('retry-after', '60')
        .header('x-ia-storage', 'unavailable')
        .send({ error: { code: 'STORAGE_UNAVAILABLE', message: STORAGE_UNAVAILABLE_MESSAGE } });
    }
    if (err instanceof AppError) {
      return reply.status(err.httpStatus).send({
        error: { code: err.code, message: err.message, details: err.details },
      });
    }
    app.log.error(err);
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Internal error' } });
  });

  // Compat surfaces (CONTRACT §5/§6/§7). ias3 is an encapsulated scope with its own S3-XML error
  // handler; metadata/download are native-JSON IA shapes.
  //
  // All routes live inside ONE bootstrap plugin so rate limiting (slice f), when enabled, is fully
  // loaded BEFORE any route is registered — @fastify/rate-limit attaches its limiter via an
  // `onRoute` hook, so a route defined before the plugin finishes loading would never be limited.
  // `/healthz` stays on the root (an always-unlimited liveness probe). Root decorators
  // (`config`/`deps`), the content-type parsers, and the default error handler all propagate into
  // this child scope. When `rateLimiting` is off, `registerRateLimiting` is a no-op and nothing is
  // limited.
  app.register(async (scope) => {
    await registerRateLimiting(scope, config);
    registerMetadataRoutes(scope);
    registerDownloadRoutes(scope);
    // `/compress/{id}` streams a ZIP of an item's originals (archive.org parity). `compress` is a
    // reserved identifier (ias3.ts), so this static route never collides with an upload bucket.
    registerCompressRoutes(scope);
    registerViewArchiveRoutes(scope);
    registerSearchRoutes(scope);
    registerImgRoutes(scope);
    // Engagement + aggregate endpoints (POST /services/view, GET /services/collection-stats).
    // `services` is a reserved identifier, so these never collide with an ias3 bucket.
    registerServicesRoutes(scope);
    // Imports of archive.org items for the web app (signed internal calls only). They need the
    // database for their job list, so they exist only on a persistent install.
    const importJobs = deps?.importJobs ?? defaultImportJobs(config, resolvedDeps, app.log);
    if (importJobs) {
      registerImportItemRoutes(scope, importJobs);
      // Moving items between accounts and into collections, for administrators (same condition).
      registerAdminItemRoutes(scope, {
        prisma: importJobs.prisma,
        blobStore: resolvedDeps.blobStore,
        ...(resolvedDeps.deriveQueue ? { deriveQueue: resolvedDeps.deriveQueue } : {}),
      });
      if (!deps?.importJobs) {
        app.addHook('onReady', async () => {
          // Imports cut off by the last stop go back in the queue and carry on by themselves.
          await importJobs.runner.recoverInterrupted().catch((err) => app.log.warn(err));
          importJobs.runner.kick();
        });
        // Asked to stop (a deploy): before anything else closes, the import in progress is
        // broken off and put back in the queue for the next start.
        app.addHook('preClose', async () => {
          await importJobs.runner.shutdown().catch((err) => app.log.warn(err));
        });
      }
    }
    // Sending items to archive.org for their owners: same condition, same shape.
    const pushJobs =
      deps?.pushJobs ??
      (importJobs && !deps?.importJobs
        ? {
            prisma: importJobs.prisma,
            runner: new ItemPushRunner({
              prisma: importJobs.prisma,
              repo: resolvedDeps.repo,
              blobStore: resolvedDeps.blobStore,
              authSecret: config.authSecret,
              log: app.log,
            }),
          }
        : null);
    if (pushJobs) {
      registerPushItemRoutes(scope, pushJobs);
      if (!deps?.pushJobs) {
        app.addHook('onReady', async () => {
          await pushJobs.runner.recoverInterrupted().catch((err) => app.log.warn(err));
          pushJobs.runner.kick();
        });
      }
    }
    // WARC files in items, shown in the web archive (CONTRACT §11.1): only on a persistent install
    // that knows where the web archive is.
    const webBase = process.env.IA_WEB_BASE_URL?.trim();
    if (importJobs && !deps?.importJobs && webBase) {
      const webSources = new WebSourceRunner({
        prisma: importJobs.prisma,
        blobStore: resolvedDeps.blobStore,
        webBase: webBase.replace(/\/+$/, ''),
        token: process.env.IA_FOSS_INTERNAL_TOKEN?.trim() || undefined,
        log: app.log,
      });
      app.addHook('onReady', async () => webSources.start());
      // A file deleted, replaced or locked, an item darkened or made private: its pages go out
      // of view at once, not at the next pass. (Changes made by the website straight in the
      // database are seen at the next pass, within 15 seconds.)
      app.addHook('onResponse', async (req, reply) => {
        if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && reply.statusCode < 400) {
          webSources.kick();
        }
      });
      app.addHook('preClose', async () => webSources.stop());
    }
    registerStorageInfoRoutes(scope);
    registerIas3Routes(scope);
  });

  return app;
}

/**
 * Default ItemRepository when none is injected. Persistence is used when a real
 * `DATABASE_URL` is present in the process environment (production / seed / DB tests);
 * otherwise the in-memory double is used so the wire contract — and the existing suite,
 * which passes DATABASE_URL only in the config object, never the process env — runs with
 * no live Postgres. `IA_ITEMS_REPO=memory` forces in-memory even with a DATABASE_URL set;
 * `IA_ITEMS_REPO=prisma` forces persistence. A real DB client is constructed lazily, only
 * on the Prisma branch, so the in-memory path never opens a connection.
 */
function defaultImportJobs(
  config: AppConfig,
  deps: AppDeps,
  log: ImportRunnerDeps['log'],
): { prisma: PrismaClient; runner: ItemImportRunner } | null {
  const mode = process.env.IA_ITEMS_REPO;
  if (mode === 'memory' || !(mode === 'prisma' || process.env.DATABASE_URL)) return null;
  const prisma = getPrisma();
  // One process works the import queue; a database lock says which (see runnerLock.ts). Without
  // a DATABASE_URL to open a second connection with, the runner assumes it is the only one.
  const holder: { runner?: ItemImportRunner } = {};
  const blobDir = process.env.IA_BLOB_DIR?.trim();
  const lock = process.env.DATABASE_URL
    ? new RunnerLock(process.env.DATABASE_URL, { onLost: () => holder.runner?.abandon() })
    : undefined;
  const runner = new ItemImportRunner({
    prisma,
    repo: deps.repo,
    blobStore: deps.blobStore,
    ...(deps.deriveQueue ? { deriveQueue: deps.deriveQueue } : {}),
    maxUploadBytes: config.quotas.maxUploadBytes,
    maxStorageBytesPerUser: config.quotas.maxStorageBytesPerUser,
    recordCollections: config.importCollections,
    log,
    ...(lock ? { lock } : {}),
    // Downloads in progress live next to the stored files, so they are still there after a
    // restart. Without a lasting place for files there is nothing to carry on from.
    ...(blobDir ? { partialDir: path.join(blobDir, 'uploads', 'import-partial') } : {}),
  });
  holder.runner = runner;
  lock?.watch();
  return { prisma, runner };
}

function defaultRepo(): ItemRepository {
  const mode = process.env.IA_ITEMS_REPO;
  if (mode === 'memory') return new InMemoryItemRepository();
  if (mode === 'prisma' || process.env.DATABASE_URL) {
    // getPrisma constructs the client lazily (and connects only on first query), so the
    // in-memory branch above never opens a DB connection.
    return new PrismaItemRepository(getPrisma());
  }
  return new InMemoryItemRepository();
}

/**
 * Default KeypairVerifier when none is injected. Mirrors `defaultRepo()`: a real
 * `PrismaKeypairVerifier` (verifies LOW secrets against the Argon2id `auth.api_keypair`
 * hashes and yields the owning user + role) when a `DATABASE_URL` is present or persistence is
 * forced, else the in-memory double so the wire contract runs with no live Postgres. The
 * Prisma client is the same lazily-constructed singleton as the repo, so no connection opens
 * until a verify() actually queries.
 */
/**
 * Default derive queue when none is injected. Returns the lazy BullMQ-backed queue ONLY when
 * `IA_DERIVE_ENABLED` is truthy (the `api`/`worker` compose services set it); otherwise `undefined`,
 * so a plain `buildServer(config)` — every existing suite — enqueues nothing and never touches Redis.
 * Mirrors `defaultRepo()`/`defaultKeypairVerifier()` gating their live backends on the environment.
 */
function defaultDeriveQueue(redisUrl: string): DeriveQueue | undefined {
  const flag = process.env.IA_DERIVE_ENABLED;
  const enabled = flag === '1' || flag === 'true';
  return enabled ? new BullmqDeriveQueue(redisUrl) : undefined;
}

function defaultKeypairVerifier(): KeypairVerifier {
  const mode = process.env.IA_ITEMS_REPO;
  if (mode === 'memory') return new InMemoryKeypairVerifier();
  if (mode === 'prisma' || process.env.DATABASE_URL) {
    return new PrismaKeypairVerifier(getPrisma());
  }
  return new InMemoryKeypairVerifier();
}

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
  }
}

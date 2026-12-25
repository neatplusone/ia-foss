import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { loadConfig, validateConfig } from '@ia-foss/core';
import { getPrisma } from '@ia-foss/db';
import { PrismaItemRepository } from './repo/prisma.js';
import { createBlobStore, sweepStaging } from './storage/blobStore.js';
import { createDefaultDeriverRegistry } from './derive/registry.js';
import { processDeriveJob } from './derive/runner.js';
import { DERIVE_QUEUE_NAME, type DeriveJobData } from './derive/queue.js';

/**
 * Derive WORKER — standalone process (CONTRACT §6/§8, D24). Reuses the API image (NO separate
 * Dockerfile): the `worker` compose service runs `node dist/worker.js` with the same DATABASE_URL +
 * REDIS_URL + blob volume as `api`, so derivatives land in the SAME content-addressed store the
 * download/replay origins read from.
 *
 * It constructs its own Prisma repo + blob store + deriver registry and a BullMQ `Worker` on the
 * "derive" queue; each job is handed to the transport-free {@link processDeriveJob}. The BullMQ
 * attempts/backoff policy (set at enqueue) retries a thrown job; idempotency in the runner makes a
 * retry a no-op for outputs already committed.
 */

// Boot-time config validation mirrors apps/api/src/index.ts: refuse to start on a hard error.
const config = loadConfig(process.env);
for (const problem of validateConfig(config)) {
  const line = `[config:${problem.severity}] ${problem.path}: ${problem.message}`;
  if (problem.severity === 'error') {
    // eslint-disable-next-line no-console
    console.error(line);
    process.exit(1);
  }
  // eslint-disable-next-line no-console
  console.warn(line);
}

const blobStore = createBlobStore();
const repo = new PrismaItemRepository(getPrisma()).watchContent(blobStore);
// Staging files no upload will come back for (the API does the same when it starts; they share it).
if (blobStore.incomingDir) {
  void sweepStaging(blobStore.incomingDir)
    .then((swept) => {
      // eslint-disable-next-line no-console
      if (swept.removed) console.log(JSON.stringify({ level: 30, time: Date.now(), event: 'staging_sweep', ...swept, msg: 'removed leftover upload staging files' }));
    })
    .catch(() => {});
}
const registry = createDefaultDeriverRegistry();

// A tiny console logger adapter matching the runner's {info,warn,error}(obj, msg?) sink.
const log = {
  // eslint-disable-next-line no-console
  info: (obj: unknown, msg?: string) => console.log(msg ?? '', obj),
  // eslint-disable-next-line no-console
  warn: (obj: unknown, msg?: string) => console.warn(msg ?? '', obj),
  // eslint-disable-next-line no-console
  error: (obj: unknown, msg?: string) => console.error(msg ?? '', obj),
};

// BullMQ requires `maxRetriesPerRequest: null` on a Worker's (blocking) connection.
const connection = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
const concurrency = Math.max(1, Number(process.env.IA_DERIVE_CONCURRENCY ?? 2) || 2);

const worker = new Worker<DeriveJobData>(
  DERIVE_QUEUE_NAME,
  async (job) => {
    const res = await processDeriveJob({ repo, blobStore, registry, log }, job.data);
    // BullMQ JSON-serializes the return value, so project out the bigint taskIds.
    return { produced: res.produced, alreadyPresent: res.alreadyPresent, skipped: res.skipped ?? null };
  },
  { connection, concurrency },
);

worker.on('completed', (job, ret) => {
  // eslint-disable-next-line no-console
  console.log('derive completed', { jobId: job.id, ...(ret as object) });
});
worker.on('failed', (job, err) => {
  // eslint-disable-next-line no-console
  console.error('derive failed', { jobId: job?.id, err: err?.message });
});

// eslint-disable-next-line no-console
console.log(`derive worker started (queue=${DERIVE_QUEUE_NAME}, concurrency=${concurrency})`);

async function shutdown(signal: string): Promise<void> {
  // eslint-disable-next-line no-console
  console.log(`derive worker shutting down (${signal})`);
  try {
    await worker.close();
  } finally {
    await connection.quit().catch(() => undefined);
    process.exit(0);
  }
}
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => void shutdown(sig));
}

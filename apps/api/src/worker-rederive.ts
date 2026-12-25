import { loadConfig, validateConfig } from '@ia-foss/core';
import { getPrisma } from '@ia-foss/db';
import { PrismaItemRepository } from './repo/prisma.js';
import { createBlobStore } from './storage/blobStore.js';
import { createDefaultDeriverRegistry } from './derive/registry.js';
import { rederiveItem } from './derive/rederive.js';

/**
 * One-shot re-derive (thumbnails, full text) for items that already exist. Same environment as the
 * derive worker (DATABASE_URL + blob store settings); needs no Redis and does not need the worker to
 * be running.
 *
 *   node dist/worker-rederive.js --all            every item
 *   node dist/worker-rederive.js <id> [<id> ...]  the named items
 *
 * Safe to repeat: derivatives that already exist are skipped. Exits 1 if any file failed.
 */
/* eslint-disable no-console */

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('usage: worker-rederive (--all | <identifier> [<identifier> ...])');
  process.exit(2);
}

const config = loadConfig(process.env);
for (const problem of validateConfig(config)) {
  const line = `[config:${problem.severity}] ${problem.path}: ${problem.message}`;
  if (problem.severity === 'error') {
    console.error(line);
    process.exit(1);
  }
  console.warn(line);
}

const prisma = getPrisma();
const deps = {
  repo: new PrismaItemRepository(prisma),
  blobStore: createBlobStore(),
  registry: createDefaultDeriverRegistry(),
  log: { error: (obj: unknown, msg?: string) => console.error(msg ?? '', obj) },
};

const identifiers = args.includes('--all')
  ? (await prisma.item.findMany({ select: { identifier: true }, orderBy: { identifier: 'asc' } })).map(
      (i) => i.identifier,
    )
  : args;

let produced = 0;
let failed = 0;
for (const identifier of identifiers) {
  const res = await rederiveItem(deps, identifier);
  produced += res.produced;
  failed += res.failed.length;
  if (res.produced > 0 || res.failed.length > 0) {
    console.log('rederive', { identifier, produced: res.produced, failed: res.failed });
  }
}
console.log(`rederive done: ${identifiers.length} item(s), ${produced} derivative(s) made, ${failed} file(s) failed`);
await prisma.$disconnect();
process.exit(failed > 0 ? 1 : 0);

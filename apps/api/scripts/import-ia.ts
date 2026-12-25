/**
 * Operator CLI: import ONE archive.org item into this ITEMS engine, through the existing repo +
 * content-addressed blob store (the ITEMS analog of the planned WEB `import-wayback`). Importing is
 * an operator action, not a public endpoint — this is a thin wrapper around `src/import/iaImport.ts`.
 *
 * SAFE BY DEFAULT: the plan (file count, sources, sizes, TOTAL bytes a real run would download) is
 * always printed first, so the operator sees the size before any bytes move. `--dry-run` stops there
 * and never touches the DB or blob store.
 *
 * Run (inside the project's dev container). Dry-run needs NO database (metadata-only):
 *   pnpm --filter @ia-foss/api exec tsx scripts/import-ia.ts <identifier> --dry-run
 *
 * Real import — persist to Postgres + a shared blob dir (set IA_BLOB_DIR to the SAME directory the
 * API serves from, or the imported bytes will not be downloadable):
 *   DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items" IA_BLOB_DIR=/var/ia-foss/blobs \
 *     pnpm --filter @ia-foss/api exec tsx scripts/import-ia.ts <identifier> [--originals-only] \
 *       [--max-bytes N] [--concurrency N]
 *
 * Idempotent: re-running merges metadata and skips files already present whose advertised digest
 * matches (no duplicate revisions), and repairs a present-row/missing-bytes gap.
 */
import {
  fetchIaMetadata,
  planImport,
  runImport,
  type FileOutcome,
  type ImportPlan,
} from '../src/import/iaImport.js';

interface Args {
  identifier: string;
  dryRun: boolean;
  originalsOnly: boolean;
  maxBytes?: number;
  concurrency: number;
}

function parseArgs(argv: string[]): Args {
  const out: Args = {
    identifier: '',
    dryRun: false,
    originalsOnly: false,
    concurrency: 2,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--originals-only') out.originalsOnly = true;
    else if (a === '--max-bytes') out.maxBytes = parsePositiveInt(argv[++i], '--max-bytes');
    else if (a === '--concurrency') out.concurrency = parsePositiveInt(argv[++i], '--concurrency') ?? 2;
    else if (a.startsWith('--')) throw new Error(`unknown flag: ${a}`);
    else if (!out.identifier) out.identifier = a;
    else throw new Error(`unexpected extra argument: ${a} (import one identifier at a time)`);
  }
  if (!out.identifier) {
    throw new Error(
      'usage: import-ia.ts <identifier> [--dry-run] [--originals-only] [--max-bytes N] [--concurrency N]',
    );
  }
  return out;
}

function parsePositiveInt(v: string | undefined, flag: string): number | undefined {
  if (v == null) throw new Error(`${flag} requires a value`);
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} must be a positive integer, got ${v}`);
  return n;
}

const log = (s: string): void => {
  // eslint-disable-next-line no-console
  console.log(s);
};
const warn = (s: string): void => {
  // eslint-disable-next-line no-console
  console.warn(s);
};

/** Human-readable byte size (powers of 1024). */
function humanBytes(n: bigint): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = Number(n);
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return `${u === 0 ? v : v.toFixed(2)} ${units[u]}`;
}

/** Print the plan the operator is about to authorize (always, dry-run or not). */
function printPlan(plan: ImportPlan, args: Args): void {
  const { mapped, files } = plan;
  const originals = files.filter((f) => f.source === 'original').length;
  const derivatives = files.length - originals;
  const total = BigInt(plan.totalBytes);

  log(`\nImport plan for "${mapped.identifier}" (mediatype=${mapped.mediatype}):`);
  log(
    `  ${files.length} file(s): ${originals} original, ${derivatives} derivative` +
      (args.originalsOnly ? '  [--originals-only]' : ''),
  );
  log(`  total bytes a real run WOULD download: ${total.toString()} (${humanBytes(total)})`);
  if (args.maxBytes != null) log(`  per-file cap: ${args.maxBytes} bytes (--max-bytes)`);
  log('');
  for (const f of files) {
    const size = f.size ? `${f.size} B` : '(size unknown)';
    log(`    [${f.source === 'original' ? 'orig' : 'deriv'}] ${f.name}  ${size}`);
  }
  log('');
}

function describeOutcome(o: FileOutcome): string {
  const where = `[${o.source === 'original' ? 'orig' : 'deriv'}] ${o.name}`;
  switch (o.status) {
    case 'imported':
      return `  imported rev${o.revision} ${where} (${o.size} B)`;
    case 'unverified-imported':
      return `  imported (UNVERIFIED) rev${o.revision} ${where} (${o.size} B) — ${o.reason}`;
    case 'skipped':
      return `  skipped (already present) ${where}`;
    case 'skipped-too-large':
      return `  skipped (too large) ${where} — ${o.reason}`;
    case 'rejected':
      return `  REJECTED ${where} — ${o.reason} (expected md5=${o.expected?.md5}, got ${o.actual?.md5})`;
    case 'errored':
      return `  ERROR ${where} — ${o.reason}`;
    default:
      return `  ${o.status} ${where}`;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  // Metadata-only fetch (no bytes) → map + plan. This path needs no DB.
  const iaMeta = await fetchIaMetadata(args.identifier);
  const plan = planImport(iaMeta, { originalsOnly: args.originalsOnly });
  printPlan(plan, args);

  if (args.dryRun) {
    log('--dry-run: no bytes downloaded, nothing written. Re-run without --dry-run to import.');
    return;
  }

  if (plan.files.length === 0) {
    log('Nothing to import (no files selected). Done.');
    return;
  }

  // Only now do we need the database + blob store. Imported lazily so a dry-run never requires them.
  const { getPrisma } = await import('@ia-foss/db');
  const { PrismaItemRepository } = await import('../src/repo/prisma.js');
  const { createBlobStore } = await import('../src/storage/blobStore.js');

  const prisma = getPrisma();
  const deps = { repo: new PrismaItemRepository(prisma), blobStore: createBlobStore() };

  log(`Importing ${plan.files.length} file(s) (concurrency ${args.concurrency})...`);
  try {
    const result = await runImport(plan, deps, {
      concurrency: args.concurrency,
      ...(args.maxBytes != null ? { maxBytesPerFile: args.maxBytes } : {}),
      onOutcome: (o) => (o.status === 'rejected' || o.status === 'errored' ? warn : log)(describeOutcome(o)),
    });

    log(
      `\nDone: ${result.filesImported} imported, ${result.filesSkipped} skipped, ` +
        `${result.filesRejected} rejected, ${result.filesErrored} errored. ` +
        `Wrote ${result.totalBytesImported} byte(s).`,
    );
    if (result.filesRejected > 0 || result.filesErrored > 0) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

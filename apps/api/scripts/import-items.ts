/**
 * Operator CLI: import item(s) from a remote IA-FOSS / archive.org-compatible instance into
 * this ITEMS engine, through the existing repo + content-addressed blob store (design:
 * docs/design/items-import.md). Importing is an operator action, not a public endpoint — this
 * is a function + CLI, not a route. A later authenticated admin route (CONTRACT §11.3) would be
 * a thin wrapper around the same `ingestRemoteItem`.
 *
 * Run (inside the project's dev container), persisting to Postgres + a shared blob dir:
 *   DATABASE_URL="postgresql://items:items@127.0.0.1:5432/ia_items" IA_BLOB_DIR=/var/ia-foss/blobs \
 *     pnpm --filter @ia-foss/api exec tsx scripts/import-items.ts \
 *       --source https://archive.org <identifier> [<identifier> ...]
 *
 * Enumerate + import a query's results instead of listing identifiers:
 *   ... scripts/import-items.ts --source https://archive.org --search 'collection:foo' --rows 20
 *
 * What is kept is what the web app's import page keeps (the rules are `planImport` in
 * `src/import/iaImport.ts`, shared by both): the source's own bookkeeping keys (`uploader`,
 * `curation`, `scanner`, ...) and bare email addresses are left out of the item's metadata, the
 * files the source generates about the item (`_meta.xml`, `_files.xml`, `_meta.sqlite`,
 * `_reviews.xml`, `_archive.torrent`) are not copied, and each file keeps its details (track
 * title, length, picture size, ...).
 *
 * Idempotent: re-running skips files already present whose advertised digest matches (no
 * duplicate revisions), fills in the date and details such a file is missing, and removes the
 * bookkeeping keys an earlier run of this command left on the item. It does not delete files an
 * earlier run copied. Set IA_BLOB_DIR to the SAME directory the API serves from, or the imported
 * bytes will not be downloadable.
 */
import { getPrisma } from '@ia-foss/db';
import { PrismaItemRepository } from '../src/repo/prisma.js';
import { createBlobStore } from '../src/storage/blobStore.js';
import { RemoteItemsClient, ingestRemoteItem, type ImportReport } from '../src/import/remote-items.js';

interface Args {
  source: string;
  identifiers: string[];
  search?: string;
  rows: number;
  concurrency: number;
}

const USAGE = `Copy items from archive.org, or from another archive that works like it, into this one.

  import-items.ts --source <address> <identifier> [<identifier> ...]
  import-items.ts --source <address> --search <query> [--rows <how many>]

  --source <address>   where to copy from, for example https://archive.org
  --search <query>     copy the items a search finds there, instead of naming them
  --rows <number>      how many search results to take (50 unless said)
  --concurrency <n>    how many files to fetch at once (2 unless said)

Each item's description and files are copied. Email addresses and the source's own
bookkeeping are left out of the description, and so are the files the source generates
about an item (its metadata files and torrent). Running it again for the same item
fetches only what is missing or has changed.`;

function parseArgs(argv: string[]): Args {
  const out: Args = { source: '', identifiers: [], rows: 50, concurrency: 2 };
  if (argv.includes('--help') || argv.includes('-h')) {
    // eslint-disable-next-line no-console
    console.log(USAGE);
    process.exit(0);
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--source') out.source = argv[++i] ?? '';
    else if (a === '--search') out.search = argv[++i] ?? '';
    else if (a === '--rows') out.rows = Number.parseInt(argv[++i] ?? '50', 10) || 50;
    else if (a === '--concurrency') out.concurrency = Number.parseInt(argv[++i] ?? '2', 10) || 2;
    else if (a.startsWith('--')) throw new Error(`unknown flag: ${a}`);
    else out.identifiers.push(a);
  }
  if (!out.source) throw new Error('--source <base-url> is required (e.g. https://archive.org)');
  if (!out.search && out.identifiers.length === 0) {
    throw new Error('give at least one <identifier>, or --search <query>');
  }
  return out;
}

function printReport(report: ImportReport): void {
  const line = `${report.identifier} (${report.mediatype ?? '?'}): ${report.filesImported} imported, ${report.filesSkipped} skipped, ${report.filesRejected} rejected, ${report.filesErrored} errored`;
  // eslint-disable-next-line no-console
  console.log(line);
  for (const f of report.files) {
    if (f.status === 'rejected') {
      // eslint-disable-next-line no-console
      console.warn(`  REJECTED ${f.filename}: ${f.reason} (expected md5=${f.expected?.md5}, got ${f.actual?.md5})`);
    } else if (f.status === 'errored') {
      // eslint-disable-next-line no-console
      console.warn(`  ERROR ${f.filename}: ${f.reason}`);
    } else if (f.status === 'unverified-imported') {
      // eslint-disable-next-line no-console
      console.warn(`  unverified ${f.filename}: ${f.reason}`);
    }
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const prisma = getPrisma();
  const deps = {
    repo: new PrismaItemRepository(prisma),
    blobStore: createBlobStore(),
    client: new RemoteItemsClient({ baseUrl: args.source }),
  };

  let identifiers = args.identifiers;
  if (args.search) {
    const found = await deps.client.searchIdentifiers(args.search, args.rows);
    // eslint-disable-next-line no-console
    console.log(`search "${args.search}" → ${found.length} identifier(s)`);
    identifiers = [...identifiers, ...found];
  }

  let imported = 0;
  let rejected = 0;
  let errored = 0;
  for (const identifier of identifiers) {
    try {
      const report = await ingestRemoteItem(deps, { identifier, concurrency: args.concurrency });
      printReport(report);
      imported += report.filesImported;
      rejected += report.filesRejected;
      errored += report.filesErrored;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`  FAILED ${identifier}: ${(err as Error).message}`);
    }
  }

  // eslint-disable-next-line no-console
  console.log(`\nDone: ${identifiers.length} item(s), ${imported} file(s) imported, ${rejected} rejected, ${errored} errored.`);
  await prisma.$disconnect();
}

main().catch(async (err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});

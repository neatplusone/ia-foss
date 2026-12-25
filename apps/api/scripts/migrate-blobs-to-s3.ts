/**
 * Copy a local blob directory into the configured S3 bucket — the one-off step when switching an
 * existing instance from `IA_BLOB_BACKEND=local` to `s3`.
 *
 *   IA_BLOB_DIR=/data/blobs S3_...=... pnpm --filter @ia-foss/api exec tsx scripts/migrate-blobs-to-s3.ts          # dry run
 *   IA_BLOB_DIR=/data/blobs S3_...=... pnpm --filter @ia-foss/api exec tsx scripts/migrate-blobs-to-s3.ts --apply
 *
 * Safe to re-run and to interrupt: blobs are content-addressed, so an object already in the bucket
 * with the right size is skipped, and nothing is ever deleted locally. Each local file is re-hashed
 * on the way up; a file whose bytes do not match its own name (bit rot, truncated write) is reported
 * and NOT uploaded. Exit code 1 if any blob failed. The database is not touched — it stores content
 * addresses, which are the same in both backends.
 */
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { s3BlobStoreFromEnv } from '../src/storage/s3BlobStore.js';

const SHA256_HEX = /^[0-9a-f]{64}$/;

async function* walk(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && SHA256_HEX.test(e.name)) yield p;
  }
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const root = process.env.IA_BLOB_DIR?.trim();
  if (!root) throw new Error('IA_BLOB_DIR must point at the local blob directory to copy from');
  const store = s3BlobStoreFromEnv(process.env);
  await store.check();

  const counts = { total: 0, present: 0, uploaded: 0, wouldUpload: 0, corrupt: 0, failed: 0 };
  let bytes = 0;
  for await (const file of walk(path.join(root, 'blobs'))) {
    const sha = path.basename(file);
    counts.total += 1;
    try {
      const size = (await fs.stat(file)).size;
      const remote = await store.stat(sha);
      if (remote && remote.size === size) {
        counts.present += 1;
        continue;
      }
      if (!apply) {
        counts.wouldUpload += 1;
        bytes += size;
        continue;
      }
      const sealed = await store.put(createReadStream(file));
      if (sealed.sha256 !== sha) {
        // The local file is not what its name claims. `put` stored it under its TRUE address; remove
        // that stray object and report — the item referencing `sha` needs a re-upload or a backup.
        await store.delete(sealed.sha256);
        counts.corrupt += 1;
        console.error(`CORRUPT ${sha}: local bytes hash to ${sealed.sha256}; not migrated`);
        continue;
      }
      counts.uploaded += 1;
      bytes += size;
    } catch (err) {
      counts.failed += 1;
      console.error(`FAILED ${sha}: ${(err as Error).message}`);
    }
  }
  store.destroy();

  console.log(
    apply
      ? `done: ${counts.total} local blobs — ${counts.uploaded} uploaded (${bytes} bytes), ${counts.present} already in bucket, ${counts.corrupt} corrupt, ${counts.failed} failed`
      : `dry run: ${counts.total} local blobs — ${counts.wouldUpload} to upload (${bytes} bytes), ${counts.present} already in bucket. Re-run with --apply to copy.`,
  );
  if (counts.corrupt > 0 || counts.failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});

import { processDeriveJob, type DeriveRunnerDeps } from './runner.js';

/**
 * Re-run the derivers over every ORIGINAL file of one item — for items uploaded while the derive
 * worker was not running, or before a deriver learned to handle their files. Runs in-process through
 * the same {@link processDeriveJob} the worker uses (no queue), so it is idempotent: derivatives that
 * already exist are left alone. One file failing does not stop the others.
 */
export interface RederiveResult {
  /** Original files examined. */
  files: number;
  /** Derivative files committed. */
  produced: number;
  /** Outputs skipped because the derivative already existed. */
  alreadyPresent: number;
  /** Files whose deriver threw, with the error message. */
  failed: { filename: string; error: string }[];
}

export async function rederiveItem(deps: DeriveRunnerDeps, identifier: string): Promise<RederiveResult> {
  const out: RederiveResult = { files: 0, produced: 0, alreadyPresent: 0, failed: [] };
  const item = await deps.repo.getItem(identifier);
  if (!item) return out;
  const originals: { filename: string; sha256: string }[] = [];
  for (const [filename, file] of item.files) {
    const rev = file.currentRevision;
    if (rev && rev.state === 'complete' && rev.source === 'original') {
      originals.push({ filename, sha256: rev.sha256 });
    }
  }
  for (const o of originals) {
    out.files += 1;
    try {
      const res = await processDeriveJob(deps, { identifier, ...o });
      out.produced += res.produced;
      out.alreadyPresent += res.alreadyPresent;
    } catch (err) {
      out.failed.push({ filename: o.filename, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

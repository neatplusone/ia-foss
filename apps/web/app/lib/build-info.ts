/**
 * Which build of IA-FOSS this is, fixed when the web app was built (next.config.mjs `env`): the
 * commit and when it was made, which is the version; and when the build itself ran.
 */
export interface BuildInfo {
  /** Short commit id, or null when the build did not know it. */
  commit: string | null;
  /** When that commit was made (the version), as `YYYY-MM-DD hh:mm` UTC, or null. */
  version: string | null;
  /** When this copy was built, as `YYYY-MM-DD hh:mm` UTC, or null. */
  built: string | null;
}

/** `2026-11-26T18:04:05+01:00` → `2026-11-26 17:04` (UTC); anything else → null. */
export function utcMinute(value: string | undefined): string | null {
  if (!value) return null;
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toISOString().slice(0, 16).replace('T', ' ');
}

export function buildInfo(env: Record<string, string | undefined> = {
  IA_BUILD_COMMIT: process.env.IA_BUILD_COMMIT,
  IA_BUILD_COMMIT_TIME: process.env.IA_BUILD_COMMIT_TIME,
  IA_BUILD_TIME: process.env.IA_BUILD_TIME,
}): BuildInfo {
  const commit = (env.IA_BUILD_COMMIT ?? '').trim();
  return {
    commit: /^[0-9a-f]{7,40}$/i.test(commit) ? commit.slice(0, 12).toLowerCase() : null,
    version: utcMinute(env.IA_BUILD_COMMIT_TIME),
    built: utcMinute(env.IA_BUILD_TIME),
  };
}

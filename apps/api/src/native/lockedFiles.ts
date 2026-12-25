import {
  effectivelyLockedNames,
  isStaffRole,
  LOCKED_FILE_KEY,
  verifyLockedFileToken,
  type LockCandidateFile,
} from '@ia-foss/core';
import type { VerifiedKeypair } from '../ias3/auth.js';

/**
 * Per-file locks (archive.org: "Files marked with lock are not available for download").
 *
 * The item's `locked-file` metadata lists exact file names. The lock also covers every file MADE
 * FROM a listed one — a re-encoded copy, still frames, extracted text, a thumbnail — so locking a
 * file never leaves its content readable under another name (the shared rule is
 * `effectivelyLockedNames` in @ia-foss/core; {@link lockCandidates} feeds it the recorded lineage).
 * A locked file is still LISTED (metadata, the file browser), but its bytes are served only to:
 *   - the item's recorded owner or an admin/moderator, presenting their own keypair; or
 *   - a request carrying a `locked`-scope token for exactly this identifier+filename, which the web
 *     app mints only for the owner's browser session.
 * Unlike the login gate (`access-restricted-item`), "any signed-in user" is NOT enough, and the
 * ordinary file token of a login-gated item does not open a locked file (different signing scope).
 * Enforced identically on /download, ias3 GET, /compress, the thumbnail redirect, the derive worker
 * and what is sent to archive.org; a null-owner item's locked files are
 * readable by privileged roles only (same non-widening rule as private reads).
 */
type Principal = Pick<VerifiedKeypair, 'userId' | 'role'> | null;
interface LockableRevision {
  id?: string | undefined;
  source: string;
  derivedFromId?: string | undefined;
}
interface LockableItem {
  metadata: Record<string, readonly string[] | undefined>;
  createdById?: string | null;
  /** The item's files. Absent ⇒ only the listed names are known to be locked. */
  files?: ReadonlyMap<
    string,
    { filename: string; currentRevision?: LockableRevision | undefined; revisions: readonly LockableRevision[] }
  >;
}

/**
 * The item's files as the shared lock rule wants them: each current file with its source and, for a
 * derivative, the NAME of the file it was made from. That name comes from the recorded lineage
 * (`derivedFromId` → the file owning that revision, whichever revision of it — a copy made from an
 * earlier upload of a file is still a copy of that file).
 */
export function lockCandidates(item: LockableItem): LockCandidateFile[] {
  if (!item.files) return [];
  const ownerOfRevision = new Map<string, string>();
  for (const file of item.files.values()) {
    for (const rev of file.revisions) if (rev.id !== undefined) ownerOfRevision.set(rev.id, file.filename);
    const cur = file.currentRevision;
    if (cur?.id !== undefined) ownerOfRevision.set(cur.id, file.filename);
  }
  const out: LockCandidateFile[] = [];
  for (const file of item.files.values()) {
    const cur = file.currentRevision;
    if (!cur) continue;
    const parent = cur.derivedFromId !== undefined ? ownerOfRevision.get(cur.derivedFromId) : undefined;
    out.push({
      name: file.filename,
      source: cur.source,
      ...(parent !== undefined ? { original: parent } : {}),
    });
  }
  return out;
}

/** Every file name the item's locks close: the listed names and everything made from them. */
export function lockedNamesOf(item: LockableItem): Set<string> {
  const value = item.metadata[LOCKED_FILE_KEY];
  // Nothing listed ⇒ nothing locked; skip walking the file list on the common path.
  if (!value || value.length === 0) return new Set();
  return effectivelyLockedNames(value, lockCandidates(item));
}

/** Whether this file is locked: listed by name, or made from a listed file. For several files of one
 *  item, take {@link lockedNamesOf} once instead. */
export function isFileLocked(item: LockableItem, filename: string): boolean {
  return lockedNamesOf(item).has(filename);
}

/** Owner (non-empty id match) or privileged role. */
export function mayReadLockedFiles(principal: Principal, item: LockableItem): boolean {
  if (principal == null) return false;
  if (isStaffRole(principal.role)) return true;
  return (
    typeof principal.userId === 'string' &&
    principal.userId.length > 0 &&
    typeof item.createdById === 'string' &&
    item.createdById.length > 0 &&
    principal.userId === item.createdById
  );
}

/** Whether THIS request may read THIS locked file (principal, or a valid `locked` token). */
export function lockedFileAllowed(
  principal: Principal,
  item: LockableItem,
  bound: { identifier: string; filename: string },
  token: unknown,
  secret: string,
): boolean {
  if (mayReadLockedFiles(principal, item)) return true;
  return (
    typeof token === 'string' &&
    token.length > 0 &&
    verifyLockedFileToken(token, bound, secret, Math.floor(Date.now() / 1000))
  );
}

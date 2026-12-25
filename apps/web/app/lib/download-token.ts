import {
  ACCESS_RESTRICTED_KEY,
  LOCKED_FILE_KEY,
  downloadTokenExpiry,
  effectivelyLockedNames,
  isRestrictedValue,
  lockedFileNames,
  signCompressToken,
  signDownloadToken,
  signLockedFileToken,
  signStaffFileToken,
} from '@ia-foss/core';

/**
 * Login-gated downloads (archive.org's `access-restricted-item`). SERVER-ONLY helpers: `isItemRestricted`
 * reads the metadata flag, `mintDownloadToken` signs a short-lived token (shared IA_AUTH_SECRET, same
 * module the ITEMS engine verifies with) authorizing one identifier+filename, and `mintCompressToken`
 * signs the whole-item ZIP ("download all") in its own scope. Mint ONLY for an authenticated session —
 * an anonymous viewer gets a "log in to download" wall instead of a link.
 */

/** Default TTL for a minted token (seconds) — long enough to start a large download, short enough to leak little. */
const TOKEN_TTL_SECONDS = 60 * 60;

/** The configured shared secret, or null when none usable (links then degrade to unsigned, never throw). */
function usableSecret(): string | null {
  const secret = process.env.IA_AUTH_SECRET;
  return secret && secret.length >= 32 ? secret : null;
}

function nextExpiry(): number {
  return downloadTokenExpiry(Math.floor(Date.now() / 1000), TOKEN_TTL_SECONDS);
}

/** Whether an item's metadata marks it access-restricted (sign-in required to download its bytes). */
export function isItemRestricted(
  metadata: Record<string, string | string[]> | undefined,
): boolean {
  const v = metadata?.[ACCESS_RESTRICTED_KEY];
  return isRestrictedValue(Array.isArray(v) ? v[0] : v);
}

/**
 * Mint a signed download token for one identifier+filename, or null when no usable secret is
 * configured. Call only for a signed-in viewer.
 */
export function mintDownloadToken(identifier: string, filename: string): string | null {
  const secret = usableSecret();
  if (!secret) return null;
  return signDownloadToken({ identifier, filename, exp: nextExpiry() }, secret);
}

/**
 * Mint a signed token authorizing the whole-item ZIP ("download all") for `identifier`, or null when
 * no usable secret is configured. Signed in its own scope, so it cannot be used as a file token. Call
 * only for a signed-in viewer.
 */
export function mintCompressToken(identifier: string): string | null {
  const secret = usableSecret();
  if (!secret) return null;
  return signCompressToken({ identifier, exp: nextExpiry() }, secret);
}

/**
 * The item's locked file names (archive.org's per-file lock).
 *
 * With the item's `files`, this is every file the lock CLOSES: the names the owner listed plus
 * everything made from them (a re-encoded copy, still frames, a thumbnail) — the same rule the file
 * service enforces (`effectivelyLockedNames` in @ia-foss/core). Pass `files` wherever the result
 * decides what a visitor is shown or which link the owner gets; a visitor's link to a made copy is
 * refused, and the owner's needs its own signed token.
 *
 * Without `files`, only the names the owner listed: what the lock editor toggles.
 */
export function lockedFilesOf(
  metadata: Record<string, string | string[]> | undefined,
  files?: readonly { name: string; source?: string | undefined; original?: string | undefined }[],
): Set<string> {
  const listed = metadata?.[LOCKED_FILE_KEY];
  return files ? effectivelyLockedNames(listed, files) : lockedFileNames(listed);
}

/**
 * Mint a token for one LOCKED file. Call ONLY after confirming the session user owns the item — the
 * engine accepts this token as proof of exactly that.
 */
export function mintLockedFileToken(identifier: string, filename: string): string | null {
  const secret = usableSecret();
  if (!secret) return null;
  return signLockedFileToken({ identifier, filename, exp: nextExpiry() }, secret);
}

/** Seconds a staff link stays valid: long enough to click it, short enough to be worthless later. */
const STAFF_TOKEN_TTL_SECONDS = 5 * 60;

/**
 * Mint a staff link for one file of someone else's private item. Call ONLY with the result of
 * `staffAccess(...)`: it checks the role in the database and records the access.
 */
export function mintStaffFileToken(identifier: string, filename: string): string | null {
  const secret = usableSecret();
  if (!secret) return null;
  const exp = downloadTokenExpiry(Math.floor(Date.now() / 1000), STAFF_TOKEN_TTL_SECONDS);
  return signStaffFileToken({ identifier, filename, exp }, secret);
}

/**
 * The one place that decides which token (if any) a viewer's link to a file carries:
 *   private item → an owner token for the OWNER (`ownerOfPrivate`): a browser cannot show the file
 *                  service who is signed in, so without it the owner could not open their own files;
 *   locked file  → the same token for the OWNER, nothing for anyone else (their link will be refused);
 *   login-gated  → the ordinary file token for any signed-in viewer;
 *   otherwise    → no token.
 * `isOwner` / `ownerOfPrivate` MUST come from a database check that the signed-in user created the
 * item — the file service takes the token as proof of exactly that.
 */
export function tokenForFile(
  identifier: string,
  filename: string,
  ctx: {
    locked: ReadonlySet<string>;
    isOwner: boolean;
    restricted: boolean;
    signedIn: boolean;
    ownerOfPrivate?: boolean;
    /** A moderator/administrator who asked to open this private item (lib/staff-access.ts). */
    staffGranted?: boolean;
  },
): string | undefined {
  if (ctx.staffGranted) return mintStaffFileToken(identifier, filename) ?? undefined;
  if (ctx.ownerOfPrivate && ctx.isOwner) {
    return mintLockedFileToken(identifier, filename) ?? undefined;
  }
  if (ctx.locked.has(filename)) {
    return ctx.isOwner ? (mintLockedFileToken(identifier, filename) ?? undefined) : undefined;
  }
  return ctx.restricted && ctx.signedIn
    ? (mintDownloadToken(identifier, filename) ?? undefined)
    : undefined;
}

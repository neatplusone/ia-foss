import { createHash, timingSafeEqual } from 'node:crypto';
import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import { isStaffRole, type Visibility } from '@ia-foss/core';
import type { PrismaClient } from '@ia-foss/db';

/**
 * ias3 authentication (CONTRACT §7, D28). The `internetarchive` 5.12.1 client builds
 * exactly ONE auth scheme on the S3 surface: `Authorization: LOW {access}:{secret}`
 * (auth.py:73-74). It never signs (whole-tree grep for aws4/sigv/hmac/signature/boto is
 * empty). So the `ia` acceptance gate only has to treat `LOW {access}:{secret}` as a
 * bearer pair: look up `access`, compare `secret` against the stored hash. SigV2/V4 +
 * `secret_enc` is a separate, out-of-gate "non-`ia` S3 client" target (D28) and is not
 * implemented here.
 */

export interface LowCredentials {
  accessKey: string;
  secretKey: string;
}

/**
 * Parse `Authorization: LOW {access}:{secret}`. The access key cannot contain a colon;
 * the secret is everything after the first colon. Returns null for a missing/malformed
 * header or an empty secret (caller maps null → IA 403 S3-XML).
 */
export function parseLowAuthorization(header: string | undefined): LowCredentials | null {
  if (!header) return null;
  const m = /^LOW\s+([^:\s]+):(.+)$/.exec(header.trim());
  if (!m) return null;
  const accessKey = m[1]!;
  const secretKey = m[2]!;
  if (!accessKey || !secretKey) return null;
  return { accessKey, secretKey };
}

/**
 * Global role, mirroring the Postgres `Role` enum on `auth.user.role`
 * (`schema.prisma:26-33,41`; NOT `Membership.role`, which is per-org tenancy). The DB-backed
 * verifier reads it off the keypair's owning user; the in-memory double supplies it per key.
 * `admin`/`moderator` are the privileged roles for mutation authorization (addendum §SESSION-01).
 */
export type PrincipalRole = 'owner' | 'admin' | 'moderator' | 'uploader' | 'viewer';

export interface VerifiedKeypair {
  accessKey: string;
  /**
   * Owning user (`auth.api_keypair.userId` → `auth.user.id`). Optional on the wire type because
   * the in-memory test double may register unowned/legacy keys; the DB-backed
   * `PrismaKeypairVerifier` ALWAYS populates it. When present it is the create-owner stamped on
   * new items and the subject of the ownership check (addendum §SESSION-01).
   */
  userId?: string;
  /** Global role of the owning user. Drives admin/moderator privilege on mutations. */
  role: PrincipalRole;
  /**
   * Whether the owning user's email is verified (`auth.user.emailVerified`). Slice f gates
   * privileged actions (ias3 writes) on this. The DB-backed verifier always populates it; the
   * in-memory double leaves it `undefined` (treated as not-gated), so the wire-contract tests that
   * register bare keys keep passing. Only an explicit `false` rejects.
   */
  emailVerified?: boolean;
  scopes: string[];
  label?: string;
}

export type VerifyResult =
  | { ok: true; keypair: VerifiedKeypair }
  | { ok: false; reason: 'unknown_key' | 'bad_secret' | 'revoked' };

/**
 * Mutation authorization (addendum §SESSION-01). A verified keypair may PUT/DELETE/modify an
 * item when:
 *   - its owning user is the item's creator (`principal.userId === item.createdById`), OR
 *   - its owning user is a global `admin` or `moderator`.
 *
 * An item with NO recorded owner (`createdById == null` — imported, seeded, or its account is
 * gone) is shown as uploaded by "unknown" and can be changed ONLY by an admin or moderator. It used
 * to be writable by any keypair (write back-compat); that let any account edit or delete items
 * nobody owns, so the fallback was removed (owner decision, 2026-11-16). Both sides of the owner
 * match must be non-empty, so a key with no user can never match a null owner.
 * Read paths (GET) are gated by the separate {@link canReadItem} predicate (slice e), NOT here.
 */
export function keypairCanMutateItem(
  principal: Pick<VerifiedKeypair, 'userId' | 'role'>,
  item: { createdById?: string | null },
): boolean {
  if (isStaffRole(principal.role)) return true;
  return (
    typeof principal.userId === 'string' &&
    principal.userId !== '' &&
    principal.userId === item.createdById
  );
}

/**
 * Read authorization (slice e — the user's authoritative read-access model). Decides whether a
 * caller may READ an item's metadata/bytes on EVERY ITEMS read path (`/download`, `/metadata`
 * GET, ias3 `GET /{id}/*`, `/compress`). The `principal` is the FULL verified keypair owner
 * (userId + role) resolved from the `LOW` credential, or `null` for an anonymous caller.
 *
 *   - **public**   → readable by anyone (principal may be null).
 *   - **unlisted** → readable by ANYONE with the direct identifier, exactly like public here — it is
 *                    excluded from search/browse/CDX (the repo's search filters drop non-public), but
 *                    a DIRECT read by identifier is NOT behind auth. So this predicate treats
 *                    unlisted == public for direct reads.
 *   - **private**  → readable ONLY by its OWNER (`principal.userId === item.createdById`) or a
 *                    privileged role (`admin`/`moderator`). Everyone else (including an anonymous
 *                    caller and any OTHER authenticated keypair) is refused, so the route returns its
 *                    normal non-disclosing response (404 / `{}` / AccessDenied) — the fix for the
 *                    bug where ANY valid keypair could read ANYONE's private item.
 *
 * NULL-owner (legacy/seeded) PRIVATE item — the conservative decision (slice e): a private item with
 * NO recorded owner (`createdById == null`) is readable ONLY by a privileged role, NEVER by a null
 * principal and NEVER by an ordinary keypair (an owner match requires a real `createdById`, so the
 * final clause below can never be satisfied when `createdById == null`). Writes follow
 * the same rule (`keypairCanMutateItem`): only admin/moderator may read OR change a null-owner
 * private item.
 */
export function canReadItem(
  principal: Pick<VerifiedKeypair, 'userId' | 'role'> | null,
  item: { visibility: Visibility; createdById?: string | null },
): boolean {
  // public + unlisted: a direct read by identifier is open to anyone (unlisted is only hidden from
  // search/browse/CDX, not gated for direct reads).
  if (item.visibility !== 'private') return true;
  // private: requires an authenticated owner or a privileged role.
  if (principal == null) return false;
  if (isStaffRole(principal.role)) return true;
  // Ownership match. BOTH sides must be a NON-EMPTY string: a `null`/`undefined`/`''` userId or
  // createdById must never match (an empty-string owner would otherwise let an empty-string-id
  // principal read it, and a null-owner legacy/seeded private item can never satisfy this). So a
  // null-owner private item stays readable by privileged roles only (handled above).
  return (
    typeof principal.userId === 'string' &&
    principal.userId.length > 0 &&
    typeof item.createdById === 'string' &&
    item.createdById.length > 0 &&
    principal.userId === item.createdById
  );
}

/**
 * Verifies an ias3 `LOW` access/secret pair. Mirrors the shape of
 * `auth.api_keypair` (D24): a row keyed by `access_key`, carrying `secret_hash`,
 * `scopes`, `label`, `revoked_at`. The DB-backed implementation lands with the ITEMS
 * persistence milestone; `InMemoryKeypairVerifier` below is the test/dev double.
 */
export interface KeypairVerifier {
  verify(accessKey: string, secretKey: string): Promise<VerifyResult>;
}

/**
 * Default hash for `secret_hash`. SHA-256 hex is a placeholder shape — a production
 * `auth.api_keypair.secret_hash` should use a slow KDF (Argon2id), swapped in behind
 * this same interface when the dependency is approved. Kept dependency-free here so the
 * wire contract can be exercised now (without new dependencies).
 */
export function hashSecretSha256(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * Production `auth.api_keypair.secret_hash` KDF: Argon2id (@node-rs/argon2, prebuilt native).
 * Produces a self-describing PHC string (`$argon2id$v=19$m=...$...`) that `argon2Verify`
 * parses, so no separate params need storing. `Argon2id` is this library's documented default
 * algorithm, so it is used without an explicit option (the const-enum value cannot be imported
 * under `verbatimModuleSyntax`). Used to seed keypairs and by the keypair-issuance path;
 * `PrismaKeypairVerifier` verifies against it. Async because the KDF is intentionally slow.
 */
export function hashSecretArgon2id(secret: string): Promise<string> {
  return argon2Hash(secret);
}

export interface KeypairRecord {
  accessKey: string;
  /** Hash of the secret, produced by the verifier's `hash` function (default SHA-256 hex). */
  secretHash: string;
  /** Owning user id (optional for the test double; see VerifiedKeypair.userId). */
  userId?: string;
  /** Global role of the owning user. Defaults to `uploader` when unset. */
  role?: PrincipalRole;
  /** Owning user's email-verified state (slice f gate). Unset ⇒ not gated (test double default). */
  emailVerified?: boolean;
  scopes?: string[];
  label?: string;
  revoked?: boolean;
}

export class InMemoryKeypairVerifier implements KeypairVerifier {
  private readonly byAccess = new Map<string, KeypairRecord>();
  private readonly hash: (secret: string) => string;

  constructor(records: KeypairRecord[] = [], hash: (secret: string) => string = hashSecretSha256) {
    this.hash = hash;
    for (const r of records) this.byAccess.set(r.accessKey, r);
  }

  /** Convenience for tests: register a key by its raw secret (hashed with this verifier's hash). */
  addKey(accessKey: string, secret: string, extra: Omit<KeypairRecord, 'accessKey' | 'secretHash'> = {}): void {
    this.byAccess.set(accessKey, { accessKey, secretHash: this.hash(secret), ...extra });
  }

  async verify(accessKey: string, secretKey: string): Promise<VerifyResult> {
    const rec = this.byAccess.get(accessKey);
    if (!rec) return { ok: false, reason: 'unknown_key' };
    if (rec.revoked) return { ok: false, reason: 'revoked' };
    if (!constantTimeEqualHex(this.hash(secretKey), rec.secretHash)) {
      return { ok: false, reason: 'bad_secret' };
    }
    return {
      ok: true,
      keypair: {
        accessKey: rec.accessKey,
        userId: rec.userId,
        role: rec.role ?? 'uploader',
        emailVerified: rec.emailVerified,
        scopes: rec.scopes ?? [],
        label: rec.label,
      },
    };
  }
}

/**
 * DB-backed ias3 keypair verifier (CONTRACT §7, D24; plan slice a). Looks up
 * `auth.api_keypair` by `accessKey`, rejects unknown/revoked keys, and verifies the presented
 * secret against the stored **Argon2id** `secretHash`. On success it returns the full principal
 * — `userId` (the keypair's owner) + the owner's global `role` (`auth.user.role`) — so
 * ownership/role authorization (addendum §SESSION-01) can run in the routes. `lastUsedAt` is
 * touched best-effort (a write failure never fails verification). A malformed stored hash is
 * treated as a bad secret, never thrown.
 */
export class PrismaKeypairVerifier implements KeypairVerifier {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  async verify(accessKey: string, secretKey: string): Promise<VerifyResult> {
    const row = await this.prisma.apiKeypair.findUnique({
      where: { accessKey },
      include: { user: { select: { role: true, emailVerified: true } } },
    });
    if (!row) return { ok: false, reason: 'unknown_key' };
    if (row.revokedAt) return { ok: false, reason: 'revoked' };

    let valid = false;
    try {
      valid = await argon2Verify(row.secretHash, secretKey);
    } catch {
      // A stored hash that is not a parseable Argon2 PHC string → never a match, never a throw.
      valid = false;
    }
    if (!valid) return { ok: false, reason: 'bad_secret' };

    try {
      await this.prisma.apiKeypair.update({
        where: { accessKey },
        data: { lastUsedAt: new Date() },
      });
    } catch {
      // Best-effort usage stamp; do not fail an otherwise-valid verification on a write error.
    }

    return {
      ok: true,
      keypair: {
        accessKey: row.accessKey,
        userId: row.userId,
        role: row.user.role,
        emailVerified: row.user.emailVerified,
        scopes: row.scopes,
        label: row.label ?? undefined,
      },
    };
  }
}

/** Constant-time compare of two equal-length-ish hex strings (length-safe). */
function constantTimeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    // Still touch timingSafeEqual on a fixed buffer to avoid trivial length oracle.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

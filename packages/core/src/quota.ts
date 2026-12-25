/**
 * Quota accounting — PURE decision logic (CONTRACT §6.1, D8; session-subsystem addendum
 * §SESSION-04). No DB, no IO, unit-testable in isolation. The repo layer applies these under a
 * per-user `items.quota` row lock; the ias3 upload route calls them around the staged reservation.
 *
 * Two independent caps come from `QuotaConfig` (both use the project-wide `0 = unlimited`
 * convention, matching `maxStorageBytesPerUser === 0` in `validateConfig`):
 *
 *   - **maxUploadBytes** — a per-PUT / per-file ceiling. Checked against the DECLARED
 *     `content-length` early (reject before streaming) AND against the ACTUAL sealed size
 *     (a client can lie about / omit content-length, so the sealed size is authoritative).
 *
 *   - **maxStorageBytesPerUser** — a per-OWNER logical-storage ceiling. Accounting is dedup- and
 *     overwrite-aware: a user is charged the DELTA their upload adds to the item's *logical* size.
 *     Logical item size (CONTRACT §6.1) is the sum of the item's CURRENT complete revision sizes,
 *     so:
 *       • a PUT whose bytes dedup to an already-stored blob still counts its logical bytes (IA
 *         charges logical item bytes, not physical blob storage); and
 *       • an overwrite of an existing filename is charged only the GROWTH over the revision it
 *         replaces — `max(0, newSize - currentRevisionSize)`.
 *
 * These functions decide; they never mutate. The authoritative guarantee that two concurrent
 * uploads cannot jointly exceed the cap comes from the repo running {@link fitsStorageQuota} at
 * COMMIT time under the quota row lock on the ACTUAL sealed size (see the repo's atomicity note).
 */

/** The `0 = unlimited` convention shared by every cap (bytes). */
export function isUnlimited(cap: number | bigint): boolean {
  return cap === 0 || cap === 0n;
}

/**
 * Bytes an upload ADDS to the owner's logical storage: the growth of this file over its current
 * revision (0 for a brand-new filename). An overwrite with the same-or-smaller size adds nothing
 * (`max(0, newSize - currentRevisionSize)`). The freed bytes of a shrink are reflected when the
 * repo recomputes the owner's committed total from truth on commit — never surfaced here as a
 * negative "credit" that a caller could accumulate and game.
 */
export function storageChargeBytes(currentRevisionSize: bigint, newSize: bigint): bigint {
  const delta = newSize - currentRevisionSize;
  return delta > 0n ? delta : 0n;
}

/** Would a single PUT of `size` bytes exceed the per-file cap? `0` (unlimited) ⇒ never. */
export function exceedsUploadCap(size: bigint, maxUploadBytes: number): boolean {
  if (isUnlimited(maxUploadBytes)) return false;
  return size > BigInt(maxUploadBytes);
}

export interface StorageDecisionInput {
  /** `maxStorageBytesPerUser` (0 = unlimited). */
  cap: number;
  /** Committed logical storage already attributed to the owner (Σ of their items' sizes). */
  committedBytes: bigint;
  /**
   * Outstanding reservations held for the owner's OTHER in-flight uploads — i.e. EXCLUDING this
   * upload's own reservation. At reserve time this is every outstanding reservation; at commit
   * time the repo subtracts this upload's reservation before calling, so its own bytes are not
   * double-counted against itself.
   */
  reservedBytes: bigint;
  /** Bytes THIS upload would add ({@link storageChargeBytes}). */
  charge: bigint;
}

/**
 * Admit this upload's storage charge iff: the cap is unlimited, OR the charge adds nothing, OR
 * `committed + reserved + charge ≤ cap`.
 *
 * A zero charge (overwrite shrink / same size / exact dedup with no growth) is ALWAYS admitted —
 * even for an owner already at or over the cap — because it never increases usage; blocking it
 * would only stop a user from reducing or maintaining their footprint (e.g. after an operator
 * lowered the cap).
 */
export function fitsStorageQuota(input: StorageDecisionInput): boolean {
  if (isUnlimited(input.cap)) return true;
  if (input.charge <= 0n) return true;
  return input.committedBytes + input.reservedBytes + input.charge <= BigInt(input.cap);
}

/**
 * Remaining storage headroom for an owner: `max(0, cap - committed - reserved)`, or `null` when the
 * cap is unlimited. Used to size a reservation for an UNKNOWN-length (chunked) upload, where there
 * is no declared content-length to charge — the repo reserves the whole remaining headroom and caps
 * the stream, so concurrent unknown-length uploads cannot jointly exceed the cap either.
 */
export function storageHeadroom(
  cap: number,
  committedBytes: bigint,
  reservedBytes: bigint,
): bigint | null {
  if (isUnlimited(cap)) return null;
  const left = BigInt(cap) - committedBytes - reservedBytes;
  return left > 0n ? left : 0n;
}

/**
 * The hard byte ceiling a staged blob may reach before it MUST be aborted mid-stream, combining the
 * per-file cap with (when storage is enforced) the max logical size the owner's headroom allows.
 * `null` ⇒ no practical cap (both axes unlimited) — only possible when the operator chose unlimited
 * on both. A cap above `Number.MAX_SAFE_INTEGER` is treated as "no practical cap" (the stream
 * limiter counts bytes with a Number).
 */
export function streamByteCap(maxUploadBytes: number, maxByStorage: bigint | null): number | null {
  const caps: bigint[] = [];
  if (!isUnlimited(maxUploadBytes)) caps.push(BigInt(maxUploadBytes));
  if (maxByStorage !== null) caps.push(maxByStorage < 0n ? 0n : maxByStorage);
  if (caps.length === 0) return null;
  let min = caps[0]!;
  for (const c of caps) if (c < min) min = c;
  return min > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(min);
}

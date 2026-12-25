/**
 * Per-user storage usage for the account page (slice f, read-only display).
 *
 * SERVER ONLY. Reports how much of the instance's per-user storage quota the signed-in user has
 * consumed. The "used" figure is the sum of the LOGICAL size of every item the user owns
 * (`item.itemSize` over `createdById`) — the same quantity the engine charges a quota reservation
 * against (apps/api repo layer `ownerCommittedStorage`). We aggregate the items directly rather
 * than read the `quota.storageBytes` truth cache so the display is correct even for an account that
 * predates the reservation bookkeeping. In-flight reservations (`quota.reservedBytes`) are transient
 * and deliberately excluded — this shows committed, on-disk usage.
 *
 * The ceiling is `IA_QUOTA_STORAGE_BYTES` (public mode); `0` means unlimited (no quota), matching
 * the engine convention. The web shell reads the env var directly, like the rest of app/lib.
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';

export interface StorageUsage {
  /** Committed bytes: Σ item.itemSize over the user's owned items. */
  usedBytes: bigint;
  /** Per-user ceiling in bytes (IA_QUOTA_STORAGE_BYTES). 0 ⇒ unlimited. */
  limitBytes: bigint;
  /** True when no quota applies on this instance (limit 0). */
  unlimited: boolean;
  /** Used fraction in [0, 1], clamped; null when unlimited. */
  fraction: number | null;
  /** Used percentage 0–100 (rounded); null when unlimited. */
  percent: number | null;
}

/** Parse the per-user storage ceiling from the environment. Unset/blank/non-numeric ⇒ 0 (unlimited). */
export function storageLimitBytes(env: Record<string, string | undefined> = process.env): bigint {
  const raw = env.IA_QUOTA_STORAGE_BYTES?.trim();
  if (!raw || !/^\d+$/.test(raw)) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

/** Fraction used in [0, 1]; 0 when the limit is non-positive (caller treats that as unlimited). */
function usedFraction(used: bigint, limit: bigint): number {
  if (limit <= 0n) return 0;
  if (used <= 0n) return 0;
  if (used >= limit) return 1;
  // Fold to Number only after the ratio is bounded to [0,1], so a > 2^53 total still displays right.
  return Number((used * 10000n) / limit) / 10000;
}

/**
 * The signed-in user's storage usage vs. the instance quota. Pure over its injected `prisma`/`env`
 * (defaults to the shared client + `process.env`) so it is unit-testable without a live database.
 */
export async function getUserStorageUsage(
  userId: string,
  prisma: PrismaClient = getPrisma(),
  env: Record<string, string | undefined> = process.env,
): Promise<StorageUsage> {
  const agg = await prisma.item.aggregate({
    where: { createdById: userId },
    _sum: { itemSize: true },
  });
  const usedBytes = agg._sum.itemSize ?? 0n;
  const limitBytes = storageLimitBytes(env);
  const unlimited = limitBytes <= 0n;
  const fraction = unlimited ? null : usedFraction(usedBytes, limitBytes);
  const percent = fraction === null ? null : Math.round(fraction * 100);
  return { usedBytes, limitBytes, unlimited, fraction, percent };
}

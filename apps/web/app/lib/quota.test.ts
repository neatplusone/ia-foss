import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '@ia-foss/db';
import { getUserStorageUsage, storageLimitBytes } from './quota';

/**
 * Per-user storage usage (slice f, read-only account display). `getUserStorageUsage` is pure over an
 * injected Prisma stub + env, so these exercise the usage math without a live database: the engine's
 * `0 = unlimited` convention, clamping at/over the cap, and the committed-bytes aggregate.
 */

/** A minimal Prisma stub whose `item.aggregate` returns a fixed itemSize sum (bigint | null). */
function fakePrisma(sum: bigint | null): PrismaClient {
  return {
    item: {
      aggregate: async () => ({ _sum: { itemSize: sum } }),
    },
  } as unknown as PrismaClient;
}

describe('storageLimitBytes', () => {
  it('reads a numeric IA_QUOTA_STORAGE_BYTES', () => {
    expect(storageLimitBytes({ IA_QUOTA_STORAGE_BYTES: '1048576' })).toBe(1048576n);
  });
  it('treats unset / blank / non-numeric as 0 (unlimited)', () => {
    expect(storageLimitBytes({})).toBe(0n);
    expect(storageLimitBytes({ IA_QUOTA_STORAGE_BYTES: '' })).toBe(0n);
    expect(storageLimitBytes({ IA_QUOTA_STORAGE_BYTES: 'lots' })).toBe(0n);
  });
});

describe('getUserStorageUsage', () => {
  it('reports unlimited when the quota is 0', async () => {
    const u = await getUserStorageUsage('u1', fakePrisma(5000n), {});
    expect(u.unlimited).toBe(true);
    expect(u.usedBytes).toBe(5000n);
    expect(u.fraction).toBeNull();
    expect(u.percent).toBeNull();
  });

  it('computes a bounded fraction/percent under a quota', async () => {
    const u = await getUserStorageUsage('u1', fakePrisma(250n), { IA_QUOTA_STORAGE_BYTES: '1000' });
    expect(u.unlimited).toBe(false);
    expect(u.limitBytes).toBe(1000n);
    expect(u.fraction).toBeCloseTo(0.25, 5);
    expect(u.percent).toBe(25);
  });

  it('clamps at 100% when usage meets or exceeds the cap', async () => {
    const over = await getUserStorageUsage('u1', fakePrisma(4000n), { IA_QUOTA_STORAGE_BYTES: '1000' });
    expect(over.fraction).toBe(1);
    expect(over.percent).toBe(100);
  });

  it('treats a null aggregate (no owned items) as 0 bytes used', async () => {
    const u = await getUserStorageUsage('u1', fakePrisma(null), { IA_QUOTA_STORAGE_BYTES: '1000' });
    expect(u.usedBytes).toBe(0n);
    expect(u.percent).toBe(0);
  });

  it('keeps the ratio correct for a > 2^53 total', async () => {
    const huge = 9_000_000_000_000_000_000n; // ~9 EB, exceeds Number.MAX_SAFE_INTEGER
    const u = await getUserStorageUsage('u1', fakePrisma(huge / 2n), {
      IA_QUOTA_STORAGE_BYTES: huge.toString(),
    });
    expect(u.percent).toBe(50);
  });
});

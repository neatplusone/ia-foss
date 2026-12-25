import { describe, expect, it } from 'vitest';
import {
  exceedsUploadCap,
  fitsStorageQuota,
  isUnlimited,
  storageChargeBytes,
  storageHeadroom,
  streamByteCap,
} from './quota.js';

describe('quota: isUnlimited (0 = unlimited convention)', () => {
  it('treats 0 / 0n as unlimited and any positive cap as bounded', () => {
    expect(isUnlimited(0)).toBe(true);
    expect(isUnlimited(0n)).toBe(true);
    expect(isUnlimited(1)).toBe(false);
    expect(isUnlimited(1024n)).toBe(false);
  });
});

describe('quota: storageChargeBytes (dedup- and overwrite-aware delta, CONTRACT §6.1)', () => {
  it('charges the full size for a brand-new file (no current revision)', () => {
    expect(storageChargeBytes(0n, 500n)).toBe(500n);
  });

  it('charges only the GROWTH on an overwrite that grows the file', () => {
    expect(storageChargeBytes(200n, 500n)).toBe(300n);
  });

  it('charges NOTHING on an overwrite with the same size (e.g. exact re-upload / dedup)', () => {
    expect(storageChargeBytes(500n, 500n)).toBe(0n);
  });

  it('charges NOTHING (never a negative credit) on an overwrite that shrinks the file', () => {
    expect(storageChargeBytes(500n, 10n)).toBe(0n);
  });

  it('charges logical bytes even when the bytes dedup (size is logical, not physical)', () => {
    // A PUT of bytes that already exist physically still adds logical item bytes.
    expect(storageChargeBytes(0n, 1_000_000n)).toBe(1_000_000n);
  });
});

describe('quota: exceedsUploadCap (per-file cap, 0 = unlimited)', () => {
  it('never exceeds when unlimited', () => {
    expect(exceedsUploadCap(1n << 60n, 0)).toBe(false);
  });
  it('is false at exactly the cap, true one byte over', () => {
    expect(exceedsUploadCap(1024n, 1024)).toBe(false);
    expect(exceedsUploadCap(1025n, 1024)).toBe(true);
  });
});

describe('quota: fitsStorageQuota (admission decision)', () => {
  it('always fits when the cap is unlimited', () => {
    expect(
      fitsStorageQuota({ cap: 0, committedBytes: 10n ** 18n, reservedBytes: 0n, charge: 10n ** 18n }),
    ).toBe(true);
  });

  it('fits a zero charge even when already AT or OVER the cap (reductions/no-ops allowed)', () => {
    expect(fitsStorageQuota({ cap: 100, committedBytes: 100n, reservedBytes: 0n, charge: 0n })).toBe(true);
    expect(fitsStorageQuota({ cap: 100, committedBytes: 250n, reservedBytes: 0n, charge: 0n })).toBe(true);
  });

  it('fits exactly at the cap, rejects one byte over', () => {
    expect(fitsStorageQuota({ cap: 100, committedBytes: 40n, reservedBytes: 0n, charge: 60n })).toBe(true);
    expect(fitsStorageQuota({ cap: 100, committedBytes: 41n, reservedBytes: 0n, charge: 60n })).toBe(false);
  });

  it('counts OTHER in-flight reservations against this upload (concurrency)', () => {
    // committed 0, another upload reserved 60, this one wants 60 → 120 > 100 → reject.
    expect(fitsStorageQuota({ cap: 100, committedBytes: 0n, reservedBytes: 60n, charge: 60n })).toBe(false);
    // ...but 40 fits alongside the reserved 60.
    expect(fitsStorageQuota({ cap: 100, committedBytes: 0n, reservedBytes: 60n, charge: 40n })).toBe(true);
  });
});

describe('quota: storageHeadroom', () => {
  it('is null when unlimited', () => {
    expect(storageHeadroom(0, 50n, 10n)).toBeNull();
  });
  it('is the remaining space, clamped at 0 when over', () => {
    expect(storageHeadroom(100, 30n, 10n)).toBe(60n);
    expect(storageHeadroom(100, 120n, 0n)).toBe(0n);
  });
});

describe('quota: streamByteCap (abort ceiling for the staged blob)', () => {
  it('is null when both axes are unlimited', () => {
    expect(streamByteCap(0, null)).toBeNull();
  });
  it('is the per-file cap when storage is unlimited', () => {
    expect(streamByteCap(1024, null)).toBe(1024);
  });
  it('is the storage-derived max when the per-file cap is unlimited', () => {
    expect(streamByteCap(0, 777n)).toBe(777);
  });
  it('is the MIN of the two when both are set', () => {
    expect(streamByteCap(1024, 500n)).toBe(500);
    expect(streamByteCap(300, 500n)).toBe(300);
  });
  it('clamps a negative storage max to 0', () => {
    expect(streamByteCap(0, -5n)).toBe(0);
  });
});

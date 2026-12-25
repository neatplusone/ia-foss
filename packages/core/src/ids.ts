import { z } from 'zod';

/**
 * Identifier conventions (see docs/CONTRACT.md §1, §6).
 */

export const IdSchema = z.string().min(1).max(64);
export type Id = z.infer<typeof IdSchema>;

/** Org slug — internal, URL-safe, lowercase. Distinct from an IA item identifier. */
export const SlugSchema = z
  .string()
  .min(2)
  .max(100)
  .regex(/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/, 'lowercase alphanumeric with . _ - separators');
export type Slug = z.infer<typeof SlugSchema>;

/**
 * IA item identifier (CONTRACT §1/§6; matches archive.org's `validate_s3_identifier`,
 * confirmed against the `internetarchive` lib): 3–100 chars from `[A-Za-z0-9._-]`,
 * case-sensitive and globally unique, and it may NOT begin with a period, underscore, or
 * dash — those are legal only after the first character. A user-item identifier may begin
 * with `@`. Rejecting a leading `._-` is what keeps an `ia` upload drop-in compatible
 * (the client refuses such identifiers before it ever reaches us).
 */
export const IdentifierSchema = z
  .string()
  .regex(
    /^(@[A-Za-z0-9._-]{2,99}|[A-Za-z0-9][A-Za-z0-9._-]{2,99})$/,
    'must be 3–100 chars of [A-Za-z0-9._-], not beginning with . _ or - (user items may begin with @)',
  );
export type Identifier = z.infer<typeof IdentifierSchema>;

/** 14-digit Wayback timestamp YYYYMMDDhhmmss (UTC). */
export const TimestampSchema = z.string().regex(/^\d{14}$/, 'must be a 14-digit UTC timestamp');
export type Timestamp = z.infer<typeof TimestampSchema>;

export function toWaybackTimestamp(date: Date): Timestamp {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return (
    `${p(date.getUTCFullYear(), 4)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`
  );
}

/**
 * Parse a 14-digit timestamp to a Date, REJECTING impossible dates (e.g. month 13,
 * day 31 of February) instead of silently normalizing through Date.UTC.
 */
export function fromWaybackTimestamp(ts: Timestamp): Date {
  TimestampSchema.parse(ts);
  const n = (a: number, b: number) => Number(ts.slice(a, b));
  const [y, mo, d, h, mi, s] = [n(0, 4), n(4, 6), n(6, 8), n(8, 10), n(10, 12), n(12, 14)];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== mo - 1 ||
    date.getUTCDate() !== d ||
    date.getUTCHours() !== h ||
    date.getUTCMinutes() !== mi ||
    date.getUTCSeconds() !== s
  ) {
    throw new Error(`invalid timestamp: ${ts}`);
  }
  return date;
}

import type { MetadataMap } from './domain.js';

/**
 * PII scrubbing for item metadata — an IA-FOSS-exclusive privacy guarantee.
 *
 * archive.org stamps the authenticated account's EMAIL ADDRESS into item metadata (the
 * `uploader` field, and occasionally `updater`/`curation`/custom keys), so an item's
 * `/metadata` JSON and its `_meta.xml` export leak the uploader's email. IA-FOSS must never
 * do this: nothing we SERVE from `/metadata/{id}` (the `metadata` object) or EXPORT as a
 * future `{id}_meta.xml` may contain a bare email address.
 *
 * This module centralizes email DETECTION (one conservative regex) + a metadata SCRUB so the
 * import path and a future `_meta.xml` exporter share exactly one definition of "this value
 * leaks an email". A value is leakable when it IS an email, or CONTAINS one inside free text.
 *
 * The regex is deliberately conservative/pragmatic (not RFC 5322-complete): `local@domain.tld`
 * with a 2+ char TLD. It uses simple character classes with no nested quantifiers, so it cannot
 * catastrophically backtrack on hostile input.
 */

// `local@domain.tld` — simple classes only (no backtracking). Not anchored; reused for both the
// "contains" scan (global) and the "is exactly" check (full-string match after trimming).
const EMAIL_SOURCE = String.raw`[A-Za-z0-9._%+\-]+@[A-Za-z0-9](?:[A-Za-z0-9.\-]*[A-Za-z0-9])?\.[A-Za-z]{2,}`;

const EMAIL_EXACT = new RegExp(`^${EMAIL_SOURCE}$`);

/** True when the ENTIRE (trimmed) value is a single email address, e.g. a stamped `uploader`. */
export function isEmailAddress(value: string): boolean {
  return EMAIL_EXACT.test(value.trim());
}

/** True when an email address appears ANYWHERE in the value (free text, bracketed, etc.). */
export function containsEmailAddress(value: string): boolean {
  // Fresh RegExp per call: a shared /g instance carries `lastIndex` across calls (stateful bug).
  return new RegExp(EMAIL_SOURCE).test(value);
}

/** Every email address found in the value, in order (for a future exporter / free-text redaction). */
export function findEmailAddresses(value: string): string[] {
  return value.match(new RegExp(EMAIL_SOURCE, 'g')) ?? [];
}

/** The local-part (before `@`) of an exact-email value, or undefined when the value isn't an email. */
export function emailLocalPart(value: string): string | undefined {
  const trimmed = value.trim();
  if (!isEmailAddress(trimmed)) return undefined;
  return trimmed.slice(0, trimmed.indexOf('@'));
}

/** How an email-only metadata value is replaced. `drop` removes it; `localpart` keeps the handle. */
export type EmailScrubMode = 'drop' | 'localpart';

export interface ScrubMetadataOptions {
  /**
   * `drop` (default, most protective): an email-only value is removed entirely; a key left with no
   * values is dropped. `localpart`: the value is replaced with its handle (before `@`) so the
   * display name survives without the address.
   */
  mode?: EmailScrubMode;
}

export interface ScrubMetadataResult {
  /** The scrubbed metadata (a new map; the input is not mutated). */
  metadata: MetadataMap;
  /** Keys that had at least one email value dropped/replaced (for operator logging). */
  redactedKeys: string[];
}

/**
 * Remove bare email addresses from a MetadataMap. A value whose ENTIRE content is an email address
 * (e.g. a stamped `uploader`, or any other field) is dropped (default) or reduced to its local-part.
 *
 * Free text that merely CONTAINS an email (e.g. a `description` with a contact line) is left intact
 * by default — mangling descriptive prose is a separate policy call for the operator. Detection of
 * that case is available via `containsEmailAddress`/`findEmailAddresses` for a caller that opts in.
 */
export function scrubMetadataEmails(
  map: MetadataMap,
  options: ScrubMetadataOptions = {},
): ScrubMetadataResult {
  const mode = options.mode ?? 'drop';
  const out: MetadataMap = {};
  const redactedKeys = new Set<string>();

  for (const [key, values] of Object.entries(map)) {
    const kept: string[] = [];
    for (const value of values) {
      if (isEmailAddress(value)) {
        redactedKeys.add(key);
        if (mode === 'localpart') {
          const handle = emailLocalPart(value);
          if (handle) kept.push(handle);
        }
        // mode === 'drop': the email value is omitted entirely.
      } else {
        kept.push(value);
      }
    }
    if (kept.length > 0) out[key] = kept;
  }

  return { metadata: out, redactedKeys: [...redactedKeys] };
}

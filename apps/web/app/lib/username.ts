/**
 * Public @handle (username) rules — shared by the signup form (client) and the Better-Auth
 * `user.create.before` hook (server, app/lib/auth.ts). Pure: NO server-only imports, so it is
 * safe to import into a client component and is unit-testable without a database.
 *
 * Handle shape (archive.org-style, documented): `^[a-z][a-z0-9_]{2,29}$`
 *   - lowercase letters, digits, and underscore only;
 *   - 3–30 characters total;
 *   - must START WITH A LETTER (so never a leading digit, and never a leading underscore).
 * Input is normalized (trim + lowercase) before validation, so "Ada_Lovelace" → "ada_lovelace".
 * The column is `auth.user.username` (`@unique`), so uniqueness is enforced by the DB; this module
 * only governs the *shape*.
 */
export const USERNAME_MIN = 3;
export const USERNAME_MAX = 30;

/** The canonical handle pattern. First char a letter; remaining 2–29 of [a-z0-9_]. */
export const USERNAME_PATTERN = /^[a-z][a-z0-9_]{2,29}$/;

/**
 * Names nobody may claim: they read as the people who run the archive, so a stranger holding one
 * could pass for staff. Checked at sign-up and when an address is claimed later; an account an
 * administrator creates on the server is not limited by this list.
 */
export const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  'admin', 'administrator', 'admins', 'moderator', 'moderators', 'mod', 'mods', 'staff', 'support',
  'help', 'helpdesk', 'root', 'system', 'sysadmin', 'official', 'security', 'abuse', 'postmaster',
  'webmaster', 'hostmaster', 'owner', 'operator', 'archive', 'internetarchive', 'internet_archive',
  'wayback', 'anonymous', 'everyone', 'null', 'undefined',
]);

/** Trim + lowercase. A typed "Alice" becomes the stored/looked-up "alice". */
export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Validate a (raw, un-normalized) handle. Returns a human-readable error message when invalid,
 * or `null` when it is a well-formed handle. Normalizes first so case/whitespace never matter.
 */
export function validateUsername(raw: string): string | null {
  const u = normalizeUsername(raw);
  if (u.length < USERNAME_MIN || u.length > USERNAME_MAX) {
    return `Username must be ${USERNAME_MIN}–${USERNAME_MAX} characters.`;
  }
  if (RESERVED_USERNAMES.has(u)) return 'That name is reserved. Please choose another.';
  if (/^[0-9]/.test(u)) return 'Username must start with a letter.';
  if (/^_/.test(u)) return 'Username must start with a letter, not an underscore.';
  if (!USERNAME_PATTERN.test(u)) {
    return 'Use only lowercase letters, digits, and underscores (starting with a letter).';
  }
  return null;
}

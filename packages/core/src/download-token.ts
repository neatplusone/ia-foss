import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Short-lived signed download tokens for access-restricted items (CONTRACT §5 — login-gated
 * downloads). A browser fetches file bytes straight from the ITEMS origin, which has no access to
 * the web app's session, so a UI "log in to download" wall alone would not protect the bytes. Instead
 * the web app — having verified a user's session — mints a token that the ITEMS engine verifies with
 * the shared `IA_AUTH_SECRET`. Both engines use THIS one module so there is a single definition of a
 * valid token.
 *
 * Token = `${exp}.${sigB64url}`, sig = HMAC-SHA256(secret, `${scope}\n${identifier}\n${filename}\n${exp}`),
 * `exp` an absolute UNIX time in seconds. The signed material leads with a `scope` label
 * (`file` for one file's bytes, `zip` for the whole-item "download all") so the two operations live
 * in disjoint signing namespaces: a file token can never authorize the ZIP, nor vice versa, no matter
 * what a file happens to be named. Within a scope the signature binds the token to EXACTLY one
 * identifier (+filename for `file`) and expiry, so a token minted for one file cannot unlock another
 * or outlive `exp`.
 */

/** Metadata key marking an item as access-restricted (archive.org's own `access-restricted-item`). */
export const ACCESS_RESTRICTED_KEY = 'access-restricted-item';

/** Signing-namespace labels. A `file` token authorizes one file's bytes; a `zip` token authorizes
 *  the whole-item compress ("download all") endpoint, which has no single filename. Because the scope
 *  is the FIRST field of the signed material and the two have different field counts, a signature in
 *  one scope can never be reused in the other — independent of any filename a real file may carry. */
const SCOPE_FILE = 'file';
const SCOPE_ZIP = 'zip';
/** A `locked` token authorizes one LOCKED file's bytes (see LOCKED_FILE_KEY). Its own scope, so the
 *  ordinary `file` token every signed-in viewer of a login-gated item receives can never open one. */
const SCOPE_LOCKED = 'locked';
/** A `staff` token lets a moderator or administrator open one file of someone else's PRIVATE item
 *  from a browser. Its own scope: it is minted only after an explicit, recorded action, is much
 *  shorter-lived, and must never be confused with what an owner or a signed-in viewer holds. */
const SCOPE_STAFF = 'staff';

/**
 * Metadata key listing the item's LOCKED files (multi-valued, one exact file name per value) —
 * archive.org's per-file lock ("Files marked with lock are not available for download"). A locked
 * file stays in the listing, but its bytes are served only to the item's owner or a privileged role.
 */
export const LOCKED_FILE_KEY = 'locked-file';

/** The set of locked file names from a metadata value (scalar, list or absent). */
export function lockedFileNames(value: string | readonly string[] | undefined | null): Set<string> {
  if (value == null) return new Set();
  return new Set((typeof value === 'string' ? [value] : value).filter((v) => v.length > 0));
}

/** The file fields the lock rule looks at (a structural subset of a `/metadata` file entry). */
export interface LockCandidateFile {
  /** Item-relative file name. */
  name: string;
  /** `original` (someone gave this file) or `derivative` (made from another file). */
  source?: string | undefined;
  /** For a derivative: the name of the file it was made from, when that is on record. */
  original?: string | undefined;
}

/** A path's last segment. */
function leafOfPath(name: string): string {
  const slash = name.lastIndexOf('/');
  return slash < 0 ? name : name.slice(slash + 1);
}

/** A path's folder, with its trailing slash ('' for a top-level file). */
function dirOfPath(name: string): string {
  const slash = name.lastIndexOf('/');
  return slash < 0 ? '' : name.slice(0, slash + 1);
}

/** A file name without its last extension (`a.b.mp4` → `a.b`; `.hidden` and `plain` unchanged). */
function stemOfLeaf(leaf: string): string {
  const dot = leaf.lastIndexOf('.');
  return dot > 0 ? leaf.slice(0, dot) : leaf;
}

/**
 * Whether a derivative with NO recorded parent looks, by its name, like it was made from the file
 * `lockedName`. Deliberately broad (a wrong "yes" only hides a made copy from visitors; a wrong
 * "no" hands out a locked file's content), and case-sensitive like the lock list itself:
 *   - same folder, and the name continues the locked file's base name with `.` or `_`
 *     (`X.webm` → `X.mp4`, `X.ia.mp4`, `X.ogv`, `X.png`, `X_thumb.jpg`, `X_512kb.mp4`, `X.webm.txt`);
 *   - a still frame `<anything>.thumbs/X_NNNNNN.<ext>` in any folder.
 */
export function nameSuggestsMadeFrom(derivativeName: string, lockedName: string): boolean {
  if (derivativeName === lockedName) return false;
  const lockedLeaf = leafOfPath(lockedName);
  const stem = stemOfLeaf(lockedLeaf);
  if (stem.length === 0) return false;
  const leaf = leafOfPath(derivativeName);

  if (dirOfPath(derivativeName) === dirOfPath(lockedName)) {
    for (const base of stem === lockedLeaf ? [stem] : [stem, lockedLeaf]) {
      if (leaf.startsWith(`${base}.`) || leaf.startsWith(`${base}_`)) return true;
    }
  }

  const folders = derivativeName.split('/').slice(0, -1);
  if (folders.some((dir) => dir.toLowerCase().endsWith('.thumbs'))) {
    const frame = /^(.*)_\d+\.[^.]+$/.exec(leaf);
    if (frame && (frame[1] === stem || frame[1] === lockedLeaf)) return true;
  }
  return false;
}

/** A file the engine (or archive.org) makes for the item as a whole: `__ia_thumb.jpg` and friends. */
function isItemLevelName(name: string): boolean {
  return leafOfPath(name).startsWith('__ia_');
}

/**
 * The ONE definition of which files a per-file lock closes: every listed name, PLUS every file made
 * from a locked file. Without the second part, locking `talk.webm` would leave its re-encoded copy,
 * its still frames, its extracted text or a thumbnail made from it open to everyone.
 *
 * Only a file whose `source` is `derivative` can be closed this way; a file someone gave (an
 * original) is locked only when it is listed by name, however similar its name is. For a derivative:
 *   1. a recorded parent (`original`) decides: closed when that parent is closed (followed through
 *      copies of copies), open when it is not — a similar name does not override a known parent;
 *   2. with no recorded parent (files that came with an import), the name decides
 *      ({@link nameSuggestsMadeFrom}), against the listed names;
 *   3. an item-wide made file (`__ia_thumb.jpg`, `__ia_fulltext.txt`) with no recorded parent is
 *      closed whenever the item has any locked file: it may have been made from one, and nothing
 *      says otherwise. The same name given as an original stays open.
 * A recorded parent that is no longer in `files` counts as recorded only if it is a listed name.
 */
export function effectivelyLockedNames(
  value: string | readonly string[] | undefined | null,
  files: Iterable<LockCandidateFile> | undefined | null,
): Set<string> {
  const listed = lockedFileNames(value);
  const closed = new Set(listed);
  if (listed.size === 0 || files == null) return closed;

  const all = [...files];
  const present = new Set(all.map((f) => f.name));
  const pending: LockCandidateFile[] = [];
  for (const f of all) {
    if (f.source !== 'derivative' || closed.has(f.name)) continue;
    const parent = f.original;
    if (parent !== undefined && parent !== f.name && (present.has(parent) || listed.has(parent))) {
      pending.push(f); // rule 1, settled below once every parent's own state is known
      continue;
    }
    if (isItemLevelName(f.name)) {
      closed.add(f.name); // rule 3
      continue;
    }
    for (const lockedName of listed) {
      if (nameSuggestsMadeFrom(f.name, lockedName)) {
        closed.add(f.name); // rule 2
        break;
      }
    }
  }
  // Rule 1, to a fixed point so a copy of a closed copy is closed too.
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of pending) {
      if (!closed.has(f.name) && closed.has(f.original!)) {
        closed.add(f.name);
        changed = true;
      }
    }
  }
  return closed;
}

/** True when a metadata flag value means "on" (true/1/yes/on, case-insensitive). */
export function isRestrictedValue(value: string | undefined | null): boolean {
  return typeof value === 'string' && /^(true|1|yes|on)$/i.test(value.trim());
}

const FIELD_SEP = '\n';

function toB64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** HMAC over the scope-led, newline-joined fields. `fields` excludes the leading scope and trailing
 *  exp, which are added here so every signed message has the same shape. */
function signature(scope: string, fields: string[], exp: number, secret: string): string {
  const mac = createHmac('sha256', secret)
    .update([scope, ...fields, String(exp)].join(FIELD_SEP))
    .digest();
  return toB64Url(mac);
}

/** Parse `${exp}.${sig}`, returning the numeric exp and raw sig, or null when malformed/expired. */
function parseToken(token: unknown, nowSeconds: number): { exp: number; sig: string } | null {
  if (typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const expStr = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^\d+$/.test(expStr) || sig.length === 0) return null;
  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp) || exp <= nowSeconds) return null;
  return { exp, sig };
}

/** Constant-time compare of a presented sig against the expected one (length-gated — a length
 *  mismatch is not itself secret, and timingSafeEqual throws on unequal lengths). */
function sigMatches(sig: string, expected: string): boolean {
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface DownloadTokenInput {
  identifier: string;
  filename: string;
  /** Absolute expiry as a UNIX time in seconds. */
  exp: number;
}

/** Mint a signed token authorizing download of exactly one identifier+filename until `exp`. */
export function signDownloadToken(input: DownloadTokenInput, secret: string): string {
  return `${input.exp}.${signature(SCOPE_FILE, [input.identifier, input.filename], input.exp, secret)}`;
}

/**
 * Verify a file-download token against the identifier+filename it must be bound to. Returns true only
 * when the token parses, has not expired at `nowSeconds`, and its HMAC matches (constant-time compare).
 */
export function verifyDownloadToken(
  token: string,
  bound: { identifier: string; filename: string },
  secret: string,
  nowSeconds: number,
): boolean {
  const parsed = parseToken(token, nowSeconds);
  if (!parsed) return false;
  const expected = signature(SCOPE_FILE, [bound.identifier, bound.filename], parsed.exp, secret);
  return sigMatches(parsed.sig, expected);
}

/** Mint a staff token for one file. Mint ONLY for a moderator/administrator, after recording it. */
export function signStaffFileToken(input: DownloadTokenInput, secret: string): string {
  return `${input.exp}.${signature(SCOPE_STAFF, [input.identifier, input.filename], input.exp, secret)}`;
}

/** Verify a staff token against the identifier+filename it must be bound to. */
export function verifyStaffFileToken(
  token: string,
  bound: { identifier: string; filename: string },
  secret: string,
  nowSeconds: number,
): boolean {
  const parsed = parseToken(token, nowSeconds);
  if (!parsed) return false;
  const expected = signature(SCOPE_STAFF, [bound.identifier, bound.filename], parsed.exp, secret);
  return sigMatches(parsed.sig, expected);
}

/** Mint a token authorizing one LOCKED file. Mint ONLY for the item's owner / a privileged viewer. */
export function signLockedFileToken(input: DownloadTokenInput, secret: string): string {
  return `${input.exp}.${signature(SCOPE_LOCKED, [input.identifier, input.filename], input.exp, secret)}`;
}

/** Verify a locked-file token against the identifier+filename it must be bound to. */
export function verifyLockedFileToken(
  token: string,
  bound: { identifier: string; filename: string },
  secret: string,
  nowSeconds: number,
): boolean {
  const parsed = parseToken(token, nowSeconds);
  if (!parsed) return false;
  const expected = signature(SCOPE_LOCKED, [bound.identifier, bound.filename], parsed.exp, secret);
  return sigMatches(parsed.sig, expected);
}

export interface CompressTokenInput {
  identifier: string;
  /** Absolute expiry as a UNIX time in seconds. */
  exp: number;
}

/** Mint a signed token authorizing the whole-item ZIP ("download all") for `identifier` until `exp`.
 *  Signed in the `zip` scope, so it is NOT interchangeable with any single-file download token. */
export function signCompressToken(input: CompressTokenInput, secret: string): string {
  return `${input.exp}.${signature(SCOPE_ZIP, [input.identifier], input.exp, secret)}`;
}

/** Verify a whole-item ZIP token against the identifier it must be bound to. */
export function verifyCompressToken(
  token: string,
  bound: { identifier: string },
  secret: string,
  nowSeconds: number,
): boolean {
  const parsed = parseToken(token, nowSeconds);
  if (!parsed) return false;
  const expected = signature(SCOPE_ZIP, [bound.identifier], parsed.exp, secret);
  return sigMatches(parsed.sig, expected);
}

/** Default short TTL helper: an absolute expiry `ttlSeconds` (default 1h) from `nowSeconds`. */
export function downloadTokenExpiry(nowSeconds: number, ttlSeconds = 3600): number {
  return nowSeconds + ttlSeconds;
}

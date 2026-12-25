import net from 'node:net';
import tls from 'node:tls';
import { createHash } from 'node:crypto';
import type { AppConfig } from '@ia-foss/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ViewDedup } from '../deps.js';
import { resolveOptionalNativeAuth } from '../native/auth.js';
import { sendBareError } from '../native/errors.js';
import { BadCursorError, isDarkened, type SearchDoc, type SearchQuery } from '../repo/types.js';
import { parseQuery, parseSort } from './search.js';

/**
 * `/services/*` engagement + aggregate endpoints (CONTRACT §6, D-stats).
 *
 *  - `POST /services/view/{identifier}` — passive view counter. Gated by `config.stats.views`. When
 *    on, it counts at most one view per visitor per item per 24h, deduped in Redis
 *    (`SET view:{identifier}:{visitorHash} 1 NX EX 86400`), then atomically bumps `item.viewCount`.
 *    The visitor hash is a SALTED SHA-256 of the client IP (header `x-ia-client-ip`, else the socket
 *    address) — the raw IP is NEVER stored. A Redis outage degrades to "not counted", never an error.
 *      → `{ views: <count>, counted: <bool> }`; unknown identifier → 404.
 *
 *  - `GET /services/collection-stats/{identifier}` — structural aggregate over a collection's MEMBER
 *    items (NOT gated by the stats toggles). → `{ item_count, file_count, storage_size }`; an
 *    unknown/empty/non-collection id → all zeros.
 *
 *  - `GET /services/my-items` — the AUTHED "list my uploads" feed. REQUIRES a valid ias3 `LOW`
 *    credential and returns ONLY the caller's own items (`createdById === principal.userId`), across
 *    every visibility (public/unlisted/private) and state (draft/active/darked), darkened included —
 *    the owner-only complement to the public-only `/advancedsearch.php` (D16′). No credential (or a
 *    malformed header) → 401; an invalid credential → 403 (sent by `resolveOptionalNativeAuth`). The
 *    listing is scoped strictly by the VERIFIED keypair's `userId`; it never reads an id from the
 *    request, so one user can never enumerate another's items. → `{ items: OwnedItemDoc[] }`.
 *
 * `services` is a reserved identifier (CONTRACT §6.1), so these static routes never collide with an
 * ias3 bucket, and their static path segments outrank the ias3 `/:identifier/*` wildcard in the
 * router (same precedence `/download/*` already relies on).
 */

/** One view per visitor per item per 24h. */
const VIEW_TTL_SECONDS = 86_400;

export function registerServicesRoutes(app: FastifyInstance): void {
  app.post('/services/view/:identifier', viewHandler);
  app.get('/services/collection-stats/:identifier', collectionStatsHandler);
  app.get('/services/my-items', myItemsHandler);
  // The scrape API (default `ia search` backend). The `internetarchive` client POSTs with params in
  // the query string (`search.py:_scrape`), and archive.org also serves it over GET — register both,
  // one handler, params always read from the query string.
  app.get('/services/search/v1/scrape', scrapeHandler);
  app.post('/services/search/v1/scrape', scrapeHandler);
}

// --- Scrape API (`/services/search/v1/scrape`) -----------------------------

/** IA's scrape `count` bounds (verified live): a value outside [100, 10000] is a RangeException. */
const SCRAPE_MIN_COUNT = 100;
const SCRAPE_MAX_COUNT = 10_000;
/** Page size when `count` is omitted/non-numeric. The real `ia` client always sends `count=10000`;
 *  this conservative default only applies to ad-hoc callers and keeps a stray request bounded. */
const SCRAPE_DEFAULT_COUNT = SCRAPE_MIN_COUNT;

/** The fields a scrape doc can carry — the projection the repo actually has (identifier/title/
 *  mediatype + the engagement counts). A `fields` CSV is intersected with this; anything else is
 *  dropped, and an empty/all-invalid selection defaults to `identifier` (archive.org's default). */
const SCRAPE_FIELDS = new Set(['identifier', 'title', 'mediatype', 'downloads', 'views', 'favorites']);

/**
 * `GET|POST /services/search/v1/scrape` — the native scrape API the `internetarchive` client + `ia
 * search` use by default (matrix §5.2). Returns IA's `{ items, count, total, cursor? }`: `items` is
 * the requested-fields projection of this keyset page, `count` the page size, `total` the FULL
 * authz-filtered match count, and `cursor` the opaque next-page token — ABSENT on the last page
 * (what ends the client's paging loop). Errors use IA's `{ error, errorType }` object + HTTP 400.
 *
 * AUTHZ (the security crux): the optional native principal is resolved the SAME
 * way `/metadata` does (`resolveOptionalNativeAuth`), so an INVALID credential is rejected with 403
 * exactly like the other native read routes rather than silently read as anonymous. The VISIBILITY
 * FILTER, however, is advancedsearch's — public + active only, darkened excluded — applied in
 * `repo.scrape` for EVERY caller (anonymous or authed, owner or not). The principal is deliberately
 * NOT used to widen visibility: mirroring advancedsearch exactly means scrape can never become a way
 * to enumerate or page past the non-public items search already hides (unlisted/private/darkened are
 * neither returned nor counted in `total`). Scrape mirrors advancedsearch's filtering exactly rather than adding a looser query path; the
 * owner-visible feed is
 * the separate, auth-REQUIRED `/services/my-items`.
 */
async function scrapeHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const deps = req.server.deps;
  // Auth transport parity with /metadata: an invalid credential → 403 (authSent); absent/malformed →
  // anonymous. The resolved principal does NOT relax the visibility filter below (see the doc above).
  const auth = await resolveOptionalNativeAuth(req, reply, deps);
  if (auth.authSent) return;

  const q = req.query as Record<string, unknown>;
  const rawQ = firstQueryParam(q['q']) ?? '*:*';
  const parsed = parseQuery(rawQ);

  // `count`: IA enforces a min of 100 (and a max of 10000); outside the range is a RangeException 400
  // carrying the exact value the caller sent.
  const countResult = parseScrapeCount(firstQueryParam(q['count']));
  if ('error' in countResult) {
    sendScrapeError(reply, countResult.error, 'RangeException');
    return;
  }
  const count = countResult.count;

  const fields = parseScrapeFields(firstQueryParam(q['fields']));
  const cursor = firstQueryParam(q['cursor']);

  const query: SearchQuery = { rows: count };
  if (parsed.mediatype !== undefined) query.mediatype = parsed.mediatype;
  if (parsed.collection !== undefined) query.collection = parsed.collection;
  if (parsed.uploader !== undefined) query.uploader = parsed.uploader;
  // Field and year clauses must narrow scrape exactly as they narrow advancedsearch.
  if (parsed.fields !== undefined) query.fields = parsed.fields;
  if (parsed.year !== undefined) query.year = parsed.year;
  if (parsed.text !== undefined) query.text = parsed.text;
  // `sorts`/`sort` is parsed (reusing advancedsearch's parser, so a malformed value is tolerated, not
  // an error) but does NOT change scrape's ordering in v1: scrape pages by a STABLE keyset over
  // `identifier` — the only provably-stable total order across both repos and the full-text path.
  // Honoring a mutable/relevance sort would risk a non-stable cursor (skipped/duplicated rows), the
  // exact hazard a cursor must avoid; archive.org's scrape defaults to identifier order anyway.
  // Open question: keep accepting-but-ignoring sort, or extend to a compound (sortKey, identifier) keyset?
  void parseSort(firstQueryParam(q['sorts']) ?? firstQueryParam(q['sort']));

  // `total_only=true` ⇒ the client wants ONLY the count (matrix §5.2). Take the count-only path: it
  // runs just the authz-filtered COUNT, skipping the keyset page it would discard — and the cursor
  // entirely, since `total` is cursor-independent (a `total_only` request pages nothing, so a cursor
  // is meaningless here and is not decoded). The number is identical to a full scrape's `total`.
  if (isTruthyFlag(firstQueryParam(q['total_only']))) {
    reply.status(200).send({ total: await deps.repo.scrapeCount(query) });
    return;
  }

  let result;
  try {
    result = await deps.repo.scrape(query, cursor !== undefined ? { count, cursor } : { count });
  } catch (err) {
    // A tampered/garbled cursor is a 400 error object — never a crash, and never a silent reset to
    // page 1 (which would let a cursor page past the authz filter).
    if (err instanceof BadCursorError) {
      sendScrapeError(reply, 'cursor is invalid', 'BadRequest');
      return;
    }
    throw err;
  }

  const items = result.items.map((d) => projectScrapeFields(d, fields));
  const body: Record<string, unknown> = { items, count: items.length, total: result.total };
  // IA OMITS the cursor key on the last page (does not send null) — the client loops until the key
  // disappears (`search.py:_scrape`), so only set it when another page remains.
  if (result.nextCursor !== undefined) body.cursor = result.nextCursor;
  reply.status(200).send(body);
}

type ScrapeCount = { count: number } | { error: string };

/** Parse + range-check the `count` param. Omitted/non-integer ⇒ the default page size. A valid
 *  integer outside [100, 10000] yields IA's exact RangeException message carrying the raw value.
 *  A NEGATIVE integer is a valid integer below the minimum, so it errors (too small) rather than
 *  silently falling back to the default: the `-?` keeps the sign in the digit test. */
function parseScrapeCount(raw: string | undefined): ScrapeCount {
  if (raw === undefined || !/^-?\d+$/.test(raw)) return { count: SCRAPE_DEFAULT_COUNT };
  const n = Number(raw);
  if (n < SCRAPE_MIN_COUNT) {
    return { error: `count '${raw}' is too small (min count=${SCRAPE_MIN_COUNT})` };
  }
  if (n > SCRAPE_MAX_COUNT) {
    return { error: `count '${raw}' is too large (max count=${SCRAPE_MAX_COUNT})` };
  }
  return { count: n };
}

/** `fields` CSV → the ordered, deduped subset we can actually project; empty/all-invalid ⇒
 *  `['identifier']` (archive.org's default scrape field). */
function parseScrapeFields(raw: string | undefined): string[] {
  if (!raw) return ['identifier'];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const f = part.trim();
    if (f && SCRAPE_FIELDS.has(f) && !seen.has(f)) {
      seen.add(f);
      out.push(f);
    }
  }
  return out.length > 0 ? out : ['identifier'];
}

/** Project a repo `SearchDoc` down to the requested scrape fields (order preserved). */
function projectScrapeFields(doc: SearchDoc, fields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    switch (f) {
      case 'identifier':
        out.identifier = doc.identifier;
        break;
      case 'title':
        out.title = doc.title;
        break;
      case 'mediatype':
        out.mediatype = doc.mediatype;
        break;
      case 'downloads':
        out.downloads = doc.downloads ?? 0;
        break;
      case 'views':
        out.views = doc.views;
        break;
      case 'favorites':
        out.favorites = doc.favorites;
        break;
    }
  }
  return out;
}

/** Send a native scrape error: IA's `{ error, errorType }` object (verified live) + HTTP 400. The
 *  `ia` client reads `error` (`search.py:178`); `errorType` matches archive.org's wire shape. */
function sendScrapeError(reply: FastifyReply, message: string, errorType: string): FastifyReply {
  return reply.status(400).send({ error: message, errorType });
}

function isTruthyFlag(v: string | undefined): boolean {
  return v === 'true' || v === '1';
}

/** First value of a (possibly repeated) query-string parameter, as a string. */
function firstQueryParam(v: unknown): string | undefined {
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : undefined;
  return typeof v === 'string' ? v : undefined;
}

/**
 * Authed "list my uploads" feed. Resolves the FULL verified principal (owner/role) from the ias3
 * `LOW` credential and returns the caller's OWN items only — across every visibility and state — so
 * the owner's profile grid can show private/unlisted/darkened uploads that public search omits.
 *
 * Auth is REQUIRED here (unlike the optional-auth read routes): an invalid credential already got a
 * 403 from `resolveOptionalNativeAuth` (then `authSent`), and an ABSENT or malformed credential
 * (principal null) — or the defensive case of a verified keypair with no/empty `userId` — gets a
 * 401. Only a verified NON-EMPTY `userId` reaches the repo, which scopes the listing to exactly that
 * owner; no request field selects the owner, so this can never enumerate another user's items.
 */
async function myItemsHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const auth = await resolveOptionalNativeAuth(req, reply, req.server.deps);
  if (auth.authSent) return; // invalid credential — 403 already sent
  const principal = auth.principal;
  if (!principal || typeof principal.userId !== 'string' || principal.userId === '') {
    sendBareError(reply, 401, 'authentication required');
    return;
  }
  const items = await req.server.deps.repo.listOwnedItems(principal.userId);
  reply.status(200).send({ items });
}

async function viewHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const deps = req.server.deps;
  const config = req.server.config;
  const identifier = (req.params as Record<string, string>).identifier!;

  const item = await deps.repo.getItem(identifier);
  // Visibility authz (STATS-02): an item that is not public+active must be indistinguishable from a
  // missing one. Return the SAME 404 as a missing item BEFORE revealing any count or touching Redis,
  // so an anonymous caller cannot observe, distinguish, or increment a private/darkened item. There
  // is no auth transport on this endpoint (owner/private reads are a future slice), so public+active
  // is the only safe gate.
  if (!item || item.visibility !== 'public' || item.state !== 'active' || isDarkened(item)) {
    // A DARKENED item (moderation 451, D27) is treated like a missing one here — never counted and
    // never revealing its view count or existence (indistinguishable from absent).
    sendBareError(reply, 404, 'item not found');
    return;
  }

  // Toggle off ⇒ never count or touch Redis; just report the current (frozen) count.
  if (!config.stats.views) {
    reply.status(200).send({ views: item.viewCount, counted: false });
    return;
  }

  // Dedup one view per visitor per 24h. The hash — never the raw IP — is all the backend sees. A
  // backend failure degrades to "not counted" (never an error): the SET-NX is the authority, so if
  // we cannot establish "first view in window" we do not count.
  const visitorHash = computeVisitorHash(req, config);
  let first = false;
  try {
    first = await deps.viewDedup.markView(identifier, visitorHash, VIEW_TTL_SECONDS);
  } catch {
    first = false;
  }
  if (!first) {
    // Already counted this visitor within the window, or Redis was unreachable (degrade to not
    // counting). Either way the stored count is unchanged.
    reply.status(200).send({ views: item.viewCount, counted: false });
    return;
  }

  const newCount = await deps.repo.incrementViewCount(identifier);
  // newCount is null only if the item vanished between the existence check and the increment.
  reply.status(200).send({ views: newCount ?? item.viewCount, counted: newCount != null });
}

async function collectionStatsHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const identifier = (req.params as Record<string, string>).identifier!;
  const stats = await req.server.deps.repo.getCollectionStats(identifier);
  reply.status(200).send(stats);
}

/**
 * Salted SHA-256 of the client IP, used only as the per-visitor dedup bucket. The raw IP is hashed
 * and discarded — only the digest reaches Redis (privacy, CONTRACT §6).
 *
 * TRUST BOUNDARY (STATS-01): the `x-ia-client-ip` forwarding header is honored ONLY when the
 * immediate socket peer (`req.ip`) is a configured trusted proxy (`config.trustedProxies`, default
 * loopback — the single-host topology where the web app calls the API over localhost). From any
 * other peer that header is attacker-controlled: a direct caller could set it to unlimited distinct
 * values and mint unlimited Redis dedup keys → unlimited view increments. So from an untrusted peer
 * we IGNORE the header and bucket by the real connection IP (`req.ip`), which they cannot vary — a
 * direct caller then inflates the count by at most their own single real view, like any viewer.
 * Defense-in-depth: the edge (deploy/compose/Caddyfile) strips inbound `x-ia-client-ip` on
 * public-facing routes, so only internal callers can set it at all.
 */
function computeVisitorHash(req: FastifyRequest, config: AppConfig): string {
  const ip = resolveClientIp(req, config.trustedProxies);
  return createHash('sha256').update(`${config.authSecret}:${ip}`).digest('hex');
}

/**
 * The client IP to attribute a request to, honoring the `IA_TRUSTED_PROXIES` trust boundary
 * (STATS-01). The forwarding header `x-ia-client-ip` is honored ONLY when the immediate socket peer
 * (`req.ip`) is a configured trusted proxy; from any other (untrusted) peer the header is
 * attacker-controlled, so it is IGNORED and the real connection IP is used — which the caller cannot
 * vary. Exported so every per-identity feature (view-counter dedup, rate limiting) derives the IP
 * the SAME way and no path re-opens the spoofing hole. Returns the raw IP string (never a hash).
 */
export function resolveClientIp(req: FastifyRequest, trustedProxies: string[]): string {
  const peer = req.ip || 'unknown';
  if (isTrustedProxy(peer, trustedProxies)) {
    const headerIp = firstHeader(req.headers['x-ia-client-ip']);
    if (headerIp && headerIp.trim() !== '') return headerIp.trim();
  }
  return peer;
}

function firstHeader(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : undefined;
  return v;
}

interface ParsedIp {
  value: bigint;
  version: 4 | 6;
}

/**
 * Parse an IPv4/IPv6 literal to a numeric value + version, normalizing a zone id (`%eth0`) and
 * IPv4-mapped IPv6 (`::ffff:a.b.c.d` → the v4 address) so a loopback peer that Node surfaces as
 * `::ffff:127.0.0.1` still matches a `127.0.0.1` trust entry. Returns null on anything malformed.
 */
function parseIp(raw: string): ParsedIp | null {
  let s = raw.trim();
  if (s === '') return null;
  const pct = s.indexOf('%');
  if (pct !== -1) s = s.slice(0, pct);
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(s);
  if (mapped) s = mapped[1]!;
  if (net.isIPv4(s)) {
    const octets = s.split('.').map((p) => Number(p));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    let v = 0n;
    for (const o of octets) v = (v << 8n) | BigInt(o);
    return { value: v, version: 4 };
  }
  if (net.isIPv6(s)) {
    const v = ipv6ToBigInt(s);
    return v === null ? null : { value: v, version: 6 };
  }
  return null;
}

/** Expand a (validated) IPv6 literal, including an embedded IPv4 tail and `::` compression. */
function ipv6ToBigInt(s: string): bigint | null {
  let head = s;
  const lastColon = head.lastIndexOf(':');
  const tail = head.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!net.isIPv4(tail)) return null;
    const p = tail.split('.').map((n) => Number(n));
    const hi = ((p[0]! << 8) | p[1]!).toString(16);
    const lo = ((p[2]! << 8) | p[3]!).toString(16);
    head = `${head.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = head.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
  let groups: string[];
  if (halves.length === 1) {
    groups = left;
  } else {
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  }
  if (groups.length !== 8) return null;
  let v = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    v = (v << 16n) | BigInt(parseInt(g, 16));
  }
  return v;
}

/**
 * Is `ip` (the socket peer) one of the trusted proxies — a bare IP or a CIDR range? Fails closed
 * (no match) on a malformed address or entry, so a parse failure means the `x-ia-client-ip` header
 * is NOT honored. Exported for unit testing the trust boundary.
 */
export function isTrustedProxy(ip: string, trusted: string[]): boolean {
  const addr = parseIp(ip);
  if (!addr) return false;
  for (const entry of trusted) {
    const slash = entry.indexOf('/');
    if (slash === -1) {
      const t = parseIp(entry);
      if (t && t.version === addr.version && t.value === addr.value) return true;
      continue;
    }
    // Fail CLOSED on a malformed CIDR entry rather than treating it as `/0` (REINSPECT-01): the
    // prefix must be a NON-EMPTY, purely decimal string. `Number('')` is 0 and `Number(' 8')` is 8,
    // so a bare `127.0.0.1/` or an odd prefix would otherwise collapse to `/0` and trust EVERYONE,
    // defeating STATS-01. A digits-only guard admits only a real decimal prefix.
    const prefixStr = entry.slice(slash + 1);
    if (!/^[0-9]+$/.test(prefixStr)) continue;
    const network = parseIp(entry.slice(0, slash));
    const prefix = Number(prefixStr);
    if (!network || network.version !== addr.version) continue;
    const totalBits = network.version === 4 ? 32 : 128;
    if (prefix > totalBits) continue; // prefix >= 0 is guaranteed by the digits-only guard
    const shift = BigInt(totalBits - prefix);
    if (addr.value >> shift === network.value >> shift) return true;
  }
  return false;
}

// --- View-dedup backends ----------------------------------------------------

/**
 * Deterministic in-process ViewDedup (the test/dev double, and the fallback when no Redis is wired).
 * Mirrors `SET key 1 NX EX ttl`: the first `markView` in the TTL window returns true, later ones
 * within the window return false. Not shared across processes (that's Redis's job in production).
 */
export class InMemoryViewDedup implements ViewDedup {
  private readonly seen = new Map<string, number>(); // key → expiry epoch ms

  async markView(identifier: string, visitorHash: string, ttlSeconds: number): Promise<boolean> {
    const key = `${identifier}:${visitorHash}`;
    const now = Date.now();
    const exp = this.seen.get(key);
    if (exp !== undefined && exp > now) return false; // still within the window
    this.seen.set(key, now + ttlSeconds * 1000);
    return true;
  }
}

/**
 * Redis-backed ViewDedup. Lazily opens a short-lived connection per counted view and runs an atomic
 * `SET view:{id}:{hash} 1 NX EX ttl`: `+OK` ⇒ newly set (first view in the window) ⇒ count; a nil
 * reply (`$-1`/`_`) ⇒ the key already existed ⇒ do not count. ANY connection/parse error resolves to
 * false, so a Redis outage silently degrades to "not counting" rather than failing the request.
 *
 * A hand-rolled minimal RESP client keeps the engine dependency-free (no Redis client in the tree);
 * the per-view connection is acceptable for this low-frequency, toggle-gated path and can be pooled
 * later. Only the single-line reply types SET/AUTH/SELECT produce are parsed.
 */
export class RedisViewDedup implements ViewDedup {
  constructor(private readonly url: string) {}

  async markView(identifier: string, visitorHash: string, ttlSeconds: number): Promise<boolean> {
    const key = `view:${identifier}:${visitorHash}`;
    try {
      return await redisSetNxEx(this.url, key, ttlSeconds);
    } catch {
      return false;
    }
  }
}

interface RedisTarget {
  host: string;
  port: number;
  tls: boolean;
  username?: string;
  password?: string;
  db?: number;
}

function parseRedisUrl(url: string): RedisTarget {
  const u = new URL(url);
  const isTls = u.protocol === 'rediss:';
  const target: RedisTarget = {
    host: u.hostname || '127.0.0.1',
    port: u.port ? Number(u.port) : 6379,
    tls: isTls,
  };
  if (u.username) target.username = decodeURIComponent(u.username);
  if (u.password) target.password = decodeURIComponent(u.password);
  const dbPath = u.pathname.replace(/^\//, '');
  if (dbPath && /^\d+$/.test(dbPath)) target.db = Number(dbPath);
  return target;
}

/** Encode one command as a RESP array of bulk strings. */
function respCommand(args: string[]): string {
  let out = `*${args.length}\r\n`;
  for (const a of args) out += `$${Buffer.byteLength(a)}\r\n${a}\r\n`;
  return out;
}

/**
 * Open a connection, (optionally AUTH/SELECT, then) `SET key 1 NX EX ttl`, and resolve true iff the
 * SET reply is `+OK` (key newly set). Any error/timeout/early close resolves false. Replies for
 * these commands are all single-line (simple string, error, or null), so completed replies are just
 * the count of `\r\n` terminators and the SET reply is the last one.
 *
 * FAIL-CLOSED (STATS-06): EVERY setup reply (AUTH, SELECT) must be exactly `+OK`. Because the
 * commands are pipelined in one write, a failing AUTH/SELECT (e.g. wrong password, out-of-range db)
 * does NOT stop the SET from running on db 0, where it can return `+OK` and WRONGLY count. So if any
 * setup reply is not `+OK` we return false (do not count) rather than trusting the SET reply alone.
 */
function redisSetNxEx(url: string, key: string, ttl: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let target: RedisTarget;
    try {
      target = parseRedisUrl(url);
    } catch {
      resolve(false);
      return;
    }

    const commands: string[] = [];
    if (target.password !== undefined) {
      commands.push(
        respCommand(
          target.username ? ['AUTH', target.username, target.password] : ['AUTH', target.password],
        ),
      );
    }
    if (target.db !== undefined) commands.push(respCommand(['SELECT', String(target.db)]));
    commands.push(respCommand(['SET', key, '1', 'NX', 'EX', String(ttl)]));
    const expected = commands.length;

    const socket: net.Socket = target.tls
      ? tls.connect({ host: target.host, port: target.port, servername: target.host })
      : net.connect({ host: target.host, port: target.port });

    let settled = false;
    const done = (v: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(v);
    };

    socket.setTimeout(2_000);
    let buf = '';
    socket.on(target.tls ? 'secureConnect' : 'connect', () => {
      socket.write(commands.join(''));
    });
    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const parts = buf.split('\r\n');
      const complete = parts.length - 1; // number of \r\n-terminated replies so far
      if (complete < expected) return;
      // Validate every setup reply (AUTH/SELECT — all replies before the final SET) is exactly
      // `+OK`; if any is an error/unexpected, fail closed (do not count) so a failed SELECT can't
      // leave the SET counting on the wrong db.
      for (let i = 0; i < expected - 1; i++) {
        if (parts[i] !== '+OK') {
          done(false);
          return;
        }
      }
      const setReply = parts[expected - 1] ?? '';
      done(setReply.startsWith('+')); // +OK ⇒ newly set; nil/error ⇒ not set
    });
    socket.on('error', () => done(false));
    socket.on('timeout', () => done(false));
    socket.on('close', () => done(false));
  });
}

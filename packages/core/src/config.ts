import net from 'node:net';
import { z } from 'zod';

/**
 * Validate ONE `IA_TRUSTED_PROXIES` entry (REINSPECT-01): a bare IPv4/IPv6 literal, or `IP/prefix`
 * with a NON-EMPTY decimal prefix in range (0–32 for v4, 0–128 for v6). Rejecting malformed entries
 * at boot — rather than letting `isTrustedProxy` silently drop them — turns a typo like `127.0.0.1/`
 * (which an arithmetic `Number('')===0` would read as `/0`, trusting every IPv4) into a clear config
 * error, so an operator cannot accidentally widen the view-counter trust boundary (STATS-01).
 */
export function isValidTrustedProxyEntry(entry: string): boolean {
  const slash = entry.indexOf('/');
  if (slash === -1) return net.isIP(entry) !== 0;
  const version = net.isIP(entry.slice(0, slash));
  if (version === 0) return false;
  const prefixStr = entry.slice(slash + 1);
  if (!/^[0-9]+$/.test(prefixStr)) return false; // non-empty, decimal only
  const prefix = Number(prefixStr);
  return prefix <= (version === 4 ? 32 : 128); // >= 0 guaranteed by the digits-only guard
}

/**
 * Runtime configuration — the single switchboard that makes one codebase serve both
 * a trusted single-org self-host and a hardened public-internet instance.
 *
 * `mode: 'self-host'` ships safe, closed defaults (no open registration, no anon
 * uploads, moderation off). `mode: 'public'` is opt-in and turns on the machinery a
 * public instance needs. Individual feature flags can still override either way.
 *
 * All values come from environment variables; see loadConfig() and .env.example.
 */

export const StorageConfig = z.object({
  /** S3 endpoint. Empty for AWS. Set for Garage/SeaweedFS/Mega S4/R2/Wasabi. */
  endpoint: z.string().optional(),
  region: z.string().default('us-east-1'),
  bucket: z.string().min(1),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  /** Path-style addressing is required by most self-hosted S3 servers. */
  forcePathStyle: z.boolean().default(true),
  /** Public base URL for objects served directly (CDN/bucket), if any. */
  publicBaseUrl: z.string().url().optional(),
});
export type StorageConfig = z.infer<typeof StorageConfig>;

export const QuotaConfig = z.object({
  /** Per-user storage ceiling in bytes (public mode). 0 = unlimited. */
  maxStorageBytesPerUser: z.number().int().nonnegative().default(0),
  maxUploadBytes: z.number().int().nonnegative().default(10 * 1024 * 1024 * 1024),
  maxCrawlPagesPerJob: z.number().int().nonnegative().default(5000),
  maxConcurrentJobsPerUser: z.number().int().nonnegative().default(2),
});
export type QuotaConfig = z.infer<typeof QuotaConfig>;

/**
 * Rate-limit knobs (slice f). Only consulted when `features.rateLimiting` is on (public mode).
 * A lenient GLOBAL ceiling applies per identity to every route; a stricter WRITE ceiling applies to
 * the expensive/write endpoints (ias3 PUT/DELETE/make-bucket, /compress). Windows are in seconds.
 */
export const RateLimitConfig = z.object({
  globalMax: z.number().int().positive().default(300),
  globalWindowSeconds: z.number().int().positive().default(60),
  writeMax: z.number().int().positive().default(60),
  writeWindowSeconds: z.number().int().positive().default(60),
});
export type RateLimitConfig = z.infer<typeof RateLimitConfig>;

/**
 * Operator engagement-stats toggles (archive.org-style view/favorite/download counters).
 * All default FALSE — a fresh instance counts nothing until the operator opts in, matching the
 * privacy-respecting default of the denormalized counters in the schema. When a toggle is off the
 * matching metric is NEVER counted or stored (the counting code paths short-circuit on it):
 *   - views:     POST /services/view/{id} increments item.viewCount (24h/visitor dedup via Redis).
 *   - favorites: the web app owns the favorite WRITE; this flag reserves the counter's semantics.
 *   - downloads: the audited file-bytes serve fire-and-forget increments the download counters +
 *                logs a download_event row.
 */
export const StatsConfig = z.object({
  views: z.boolean().default(false),
  favorites: z.boolean().default(false),
  downloads: z.boolean().default(false),
});
export type StatsConfig = z.infer<typeof StatsConfig>;

export const FeatureFlags = z.object({
  openRegistration: z.boolean(),
  anonymousUploads: z.boolean(),
  anonymousCrawls: z.boolean(),
  moderationQueue: z.boolean(),
  takedowns: z.boolean(),
  virusScan: z.boolean(),
  rateLimiting: z.boolean(),
});
export type FeatureFlags = z.infer<typeof FeatureFlags>;

export const AppConfigInput = z.object({
  mode: z.enum(['self-host', 'public']).default('self-host'),
  /**
   * How far apart the app / replay / download origins must be (`IA_ORIGIN_ISOLATION`).
   *  - `site` (default): three distinct SITES (registrable domains) — the browser's own cross-site
   *    boundary separates archived content from the app.
   *  - `subdomain`: the archive.org layout — three distinct HOSTS that may share a registrable
   *    domain (`archive.example` + `web.archive.example`). An explicit operator opt-in to a weaker
   *    boundary; it relies on `__Host-` session cookies (apps/web), the opaque-origin replay
   *    sandbox and the edge stripping replay `Set-Cookie` (deploy/compose/Caddyfile).
   */
  originIsolation: z.enum(['site', 'subdomain']).default('site'),
  /** Primary app origin, e.g. https://archive.example.org */
  baseUrl: z.string().url(),
  /**
   * Isolated replay origin, e.g. https://replay.example.org — MUST be a different
   * site/eTLD+1 from baseUrl so archived JS/cookies cannot reach the app. Enforced
   * by validateConfig() in public mode.
   */
  replayBaseUrl: z.string().url(),
  /**
   * Untrusted raw-bytes origin for `id_`/active downloads, e.g. https://dl.example.org
   * — MUST be a different site from BOTH baseUrl and replayBaseUrl (CONTRACT §5, D15′/D29:
   * three distinct origins; a frame is not isolation). Enforced by validateConfig().
   */
  downloadBaseUrl: z.string().url(),
  databaseUrl: z.string().min(1),
  redisUrl: z.string().min(1),
  /**
   * Immediate-peer IPs/CIDRs trusted to set the `x-ia-client-ip` forwarding header (STATS-01).
   * The passive view counter (`POST /services/view`) buckets a visitor by `x-ia-client-ip` ONLY
   * when the socket peer (`req.ip`) matches one of these; from any other peer the header is
   * attacker-controlled (a direct caller could set it to unlimited distinct values and mint
   * unlimited Redis dedup keys → unlimited view increments), so it is ignored and the real socket
   * IP is used instead — then a direct caller inflates a count by at most their own single real
   * view, like any viewer. Default = loopback only (the single-host dev/self-host topology where
   * the web app calls the API over localhost); a reverse-proxy deploy lists the proxy's address.
   * Supports bare IPv4/IPv6 and CIDR ranges; IPv4-mapped IPv6 peers (`::ffff:a.b.c.d`) are matched.
   */
  trustedProxies: z
    .array(z.string())
    .superRefine((list, ctx) => {
      // Reject a malformed proxy entry at boot (REINSPECT-01) rather than silently trusting all or
      // nothing at request time. Each must be a bare IP or `IP/prefix` with a decimal prefix in range.
      list.forEach((entry, i) => {
        if (!isValidTrustedProxyEntry(entry)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [i],
            message:
              `Invalid IA_TRUSTED_PROXIES entry "${entry}": expected a bare IP or IP/prefix with a ` +
              'non-empty decimal prefix in range (0-32 for IPv4, 0-128 for IPv6).',
          });
        }
      });
    })
    .default(['127.0.0.1', '::1']),
  storage: StorageConfig,
  authSecret: z.string().min(32),
  quotas: QuotaConfig.default({}),
  rateLimit: RateLimitConfig.default({}),
  stats: StatsConfig.default({}),
  /**
   * Operator opt-in for the per-item "Download all as ZIP" convenience (`GET /compress/{id}`).
   * Default FALSE: streaming a whole item as a ZIP is compute-heavy and multiplies S3 class-A/B
   * transactions (one blob GET per original file, e.g. on Backblaze B2), so a fresh instance keeps
   * it off until the operator accepts that cost. When off the route is an indistinguishable 404.
   */
  enableZipDownload: z.boolean().default(false),
  /**
   * Operator opt-in (`IA_ITEM_XML=on`) for archive.org's two per-item catalog files,
   * `{id}_meta.xml` and `{id}_files.xml`: listed in `/metadata` and written on request by
   * `/download`. Default FALSE: an item then lists and serves only its stored files. Uploading a
   * file under either name is refused whatever this says, so turning it on later never collides.
   */
  itemXml: z.boolean().default(false),
  /**
   * After an item is imported from archive.org, record the collections it names that are not here
   * yet: an empty collection with archive.org's title and description, owned by the importing
   * account. Default TRUE (the item page then names its collections as archive.org does).
   */
  importCollections: z.boolean().default(true),
  features: FeatureFlags.partial().optional(),
});
export type AppConfigInput = z.input<typeof AppConfigInput>;

export type AppConfig = z.infer<typeof AppConfigInput> & { features: FeatureFlags };

function defaultFeatures(mode: 'self-host' | 'public'): FeatureFlags {
  if (mode === 'public') {
    return {
      openRegistration: true,
      anonymousUploads: false,
      anonymousCrawls: false,
      moderationQueue: true,
      takedowns: true,
      virusScan: true,
      rateLimiting: true,
    };
  }
  // self-host: trusted operators, minimum friction, minimum attack surface.
  return {
    openRegistration: false,
    anonymousUploads: false,
    anonymousCrawls: false,
    moderationQueue: false,
    takedowns: false,
    virusScan: false,
    rateLimiting: false,
  };
}

/** Lower-cased hostname (no port — cookies ignore ports, so ports of one host are ONE host). */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }
}

/** eTLD+1-ish site extraction good enough to assert replay runs on a different site. */
function siteOf(url: string): string {
  try {
    return new URL(url).hostname.split('.').slice(-2).join('.');
  } catch {
    return url;
  }
}

export interface ConfigProblem {
  path: string;
  message: string;
  severity: 'error' | 'warning';
}

/**
 * The IA_AUTH_SECRET placeholders shipped in the tracked `.env*.example` files. Each is >= 32 chars
 * so it clears the length check, but it is world-known — IA_AUTH_SECRET signs sessions and download
 * tokens and wraps the per-user ias3 keypair secrets, so booting with a shipped value allows session
 * and download-token forgery and keypair decryption. Keep in sync with the example files.
 */
const PLACEHOLDER_AUTH_SECRETS = new Set([
  'change-me-change-me-change-me-32chars', // .env.example
  'change-me-change-me-change-me-32chars-min', // deploy/compose/.env.prod.example
  'GENERATE-WITH-openssl-rand-hex-32', // deploy/compose/.env.selfhost.example
]);

/** True for a shipped placeholder or an obvious change-me/generate value. A real high-entropy secret
 *  (e.g. `openssl rand -hex 32`) never contains these words, so the heuristic can't reject a good one. */
function isPlaceholderSecret(secret: string): boolean {
  return (
    PLACEHOLDER_AUTH_SECRETS.has(secret) ||
    /change[-_ ]?me|generate-with|example-secret|placeholder/i.test(secret)
  );
}

/**
 * True for a secret that clears the length check yet is trivially guessable: a tiny alphabet
 * (`"0".repeat(64)`) or a short unit repeated to length (`"a3f1".repeat(16)`, `"abab…"`). Both floors
 * sit far below any random secret: `openssl rand -hex 32` yields ~14 distinct characters and is never
 * periodic, so a legitimate value is never rejected.
 */
function isLowEntropySecret(secret: string): boolean {
  // Degenerate alphabet — fewer than 5 distinct characters (random hex yields ~14).
  if (new Set(secret).size < 5) return true;
  // A short unit (<= 8 chars) repeated to fill the whole string — periodic, so not random.
  const maxUnit = Math.min(8, Math.floor(secret.length / 2));
  for (let unit = 1; unit <= maxUnit; unit++) {
    if (secret.length % unit === 0 && secret.slice(0, unit).repeat(secret.length / unit) === secret) {
      return true;
    }
  }
  return false;
}

/**
 * Cross-field validation beyond the schema. Returns problems; the app should refuse
 * to boot on any 'error' in production.
 */
export function validateConfig(cfg: AppConfig): ConfigProblem[] {
  const problems: ConfigProblem[] = [];

  // Refuse to boot on a shipped placeholder IA_AUTH_SECRET (all modes). A world-known signing/KEK
  // secret is unsafe even behind a VPN, and the length check alone accepts it.
  if (isPlaceholderSecret(cfg.authSecret)) {
    problems.push({
      path: 'authSecret',
      message:
        'IA_AUTH_SECRET is a shipped placeholder; generate a unique secret ' +
        '(openssl rand -hex 32) before booting.',
      severity: 'error',
    });
  } else if (isLowEntropySecret(cfg.authSecret)) {
    problems.push({
      path: 'authSecret',
      message:
        'IA_AUTH_SECRET has almost no character diversity (not random); generate a unique secret ' +
        '(openssl rand -hex 32) before booting.',
      severity: 'error',
    });
  }

  // CONTRACT §5 / D15′ / D29: app, replay, and download must be three distinct sites — or, when the
  // operator opted in with IA_ORIGIN_ISOLATION=subdomain (the archive.org layout), three distinct
  // HOSTS. A later origin that clashes with any earlier one is flagged on its own field.
  const bySubdomain = cfg.originIsolation === 'subdomain';
  const keyOf = bySubdomain ? hostOf : siteOf;
  const origins = [
    { path: 'baseUrl', label: 'app', key: keyOf(cfg.baseUrl) },
    { path: 'replayBaseUrl', label: 'replay', key: keyOf(cfg.replayBaseUrl) },
    { path: 'downloadBaseUrl', label: 'download', key: keyOf(cfg.downloadBaseUrl) },
  ];
  for (let i = 1; i < origins.length; i++) {
    const cur = origins[i]!;
    const clash = origins.slice(0, i).find((o) => o.key === cur.key);
    if (clash) {
      problems.push({
        path: cur.path,
        message: bySubdomain
          ? `The ${cur.label} origin is the same host (${cur.key}) as the ${clash.label} origin; ` +
            'archived content would run with the app\'s own cookies. Even with ' +
            'IA_ORIGIN_ISOLATION=subdomain, app/replay/download need three different hostnames.'
          : `The ${cur.label} origin shares a site (${cur.key}) with the ${clash.label} origin; ` +
            'archived content could reach trusted cookies. Give app/replay/download three distinct ' +
            'sites, or opt in to the archive.org layout with IA_ORIGIN_ISOLATION=subdomain.',
        severity: cfg.mode === 'public' ? 'error' : 'warning',
      });
    }
  }
  // The subdomain layout leans on `__Host-` cookies, which browsers only accept over HTTPS.
  if (bySubdomain && cfg.mode === 'public' && !cfg.baseUrl.startsWith('https://')) {
    problems.push({
      path: 'baseUrl',
      message:
        'IA_ORIGIN_ISOLATION=subdomain requires an https:// app origin (the session cookie uses ' +
        'the __Host- prefix, which needs HTTPS).',
      severity: 'error',
    });
  }

  if (cfg.mode === 'public') {
    if (cfg.quotas.maxStorageBytesPerUser === 0) {
      problems.push({
        path: 'quotas.maxStorageBytesPerUser',
        message: 'Public instance has no per-user storage quota (0 = unlimited).',
        severity: 'warning',
      });
    }
    if (cfg.features.anonymousCrawls) {
      problems.push({
        path: 'features.anonymousCrawls',
        message: 'Anonymous crawling on a public instance is an SSRF/abuse risk.',
        severity: 'warning',
      });
    }
  }

  return problems;
}

/**
 * Build a validated AppConfig from a raw env-like record. Pure: pass `process.env`
 * from the app entrypoint. Throws ZodError on invalid/missing required values.
 */
export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const mode = (env.IA_MODE as 'self-host' | 'public') ?? 'self-host';

  const parsed = AppConfigInput.parse({
    mode,
    originIsolation: env.IA_ORIGIN_ISOLATION || undefined,
    baseUrl: env.IA_BASE_URL,
    replayBaseUrl: env.IA_REPLAY_BASE_URL,
    downloadBaseUrl: env.IA_DOWNLOAD_BASE_URL,
    databaseUrl: env.DATABASE_URL,
    redisUrl: env.REDIS_URL,
    trustedProxies: csvEnv(env.IA_TRUSTED_PROXIES),
    authSecret: env.IA_AUTH_SECRET,
    storage: {
      endpoint: env.S3_ENDPOINT || undefined,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE ? env.S3_FORCE_PATH_STYLE === 'true' : undefined,
      publicBaseUrl: env.S3_PUBLIC_BASE_URL || undefined,
    },
    quotas: {
      maxStorageBytesPerUser: numEnv(env.IA_QUOTA_STORAGE_BYTES),
      maxUploadBytes: numEnv(env.IA_QUOTA_UPLOAD_BYTES),
      maxCrawlPagesPerJob: numEnv(env.IA_QUOTA_CRAWL_PAGES),
      maxConcurrentJobsPerUser: numEnv(env.IA_QUOTA_CONCURRENT_JOBS),
    },
    rateLimit: {
      globalMax: numEnv(env.IA_RATELIMIT_GLOBAL_MAX),
      globalWindowSeconds: numEnv(env.IA_RATELIMIT_GLOBAL_WINDOW),
      writeMax: numEnv(env.IA_RATELIMIT_WRITE_MAX),
      writeWindowSeconds: numEnv(env.IA_RATELIMIT_WRITE_WINDOW),
    },
    stats: {
      views: boolEnv(env.IA_STATS_VIEWS),
      favorites: boolEnv(env.IA_STATS_FAVORITES),
      downloads: boolEnv(env.IA_STATS_DOWNLOADS),
    },
    enableZipDownload: boolEnv(env.IA_ENABLE_ZIP_DOWNLOAD),
    itemXml: onOffEnv(env.IA_ITEM_XML),
    importCollections: onOffEnv(env.IA_IMPORT_COLLECTIONS),
  });

  const features: FeatureFlags = { ...defaultFeatures(parsed.mode), ...(parsed.features ?? {}) };
  return { ...parsed, features };
}

function numEnv(v: string | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Parse a comma-separated env list (e.g. `IA_TRUSTED_PROXIES`). Unset/blank ⇒ undefined so the
 * schema default stands (loopback for trusted proxies). Entries are trimmed and empties dropped.
 */
function csvEnv(v: string | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  const list = v
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return list.length > 0 ? list : undefined;
}

/**
 * Parse a boolean env flag. Unset/empty ⇒ undefined so the schema default (false) stands; `true`
 * or `1` ⇒ true; anything else ⇒ false. Keeps the "off unless explicitly enabled" posture of the
 * IA_STATS_* toggles.
 */
/** An `on | off` setting (`true`/`1` also mean on); anything else, or unset, is the default. */
function onOffEnv(v: string | undefined): boolean | undefined {
  if (v === undefined || v === '') return undefined;
  const value = v.trim().toLowerCase();
  return value === 'on' || value === 'true' || value === '1';
}

function boolEnv(v: string | undefined): boolean | undefined {
  if (v === undefined || v === '') return undefined;
  return v === 'true' || v === '1';
}

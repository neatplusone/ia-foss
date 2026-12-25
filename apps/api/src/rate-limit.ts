/**
 * Rate limiting for the ITEMS engine (Phase 6, slice f). Gated entirely by the
 * `config.features.rateLimiting` flag — ON in `IA_MODE=public`, OFF in `self-host` — so a trusted
 * single-org deploy keeps zero friction and a public instance blunts credential-stuffing, upload
 * abuse, and expensive-endpoint hammering.
 *
 * TWO LAYERS, so limiting can never be bypassed by an UNVERIFIED credential (SECURITY, slice-f
 * review #1):
 *   1. A GLOBAL per-IP ceiling (@fastify/rate-limit, `global: true`). The bucket key is ALWAYS the
 *      trusted client IP (`resolveClientIp`, the SAME trusted-proxy boundary the view counter uses,
 *      STATS-01) — NEVER an Authorization-header value. The limiter runs PRE-auth, so it must not
 *      trust anything a caller can forge: keying off a syntactically-valid `LOW <key>:<secret>`
 *      header (as an earlier revision did) let an attacker mint a fresh bucket per request by
 *      varying an unverified access key — fully bypassing the limit on expensive public endpoints —
 *      and let them exhaust a *known* key's bucket without its secret. Keying by IP closes both.
 *   2. A per-KEYPAIR WRITE ceiling on the ias3 write/mutate endpoints (PUT/DELETE/make-bucket),
 *      enforced AFTER successful credential verification ({@link enforceWriteRateLimit}, called from
 *      the route once `requireVerifiedAuth` succeeds). Because it is counted only on a VERIFIED
 *      request, a pre-auth attacker cannot touch a victim key's bucket, yet a single keypair is
 *      still limited across IPs (and browser uploads — which the Next proxy performs with the user's
 *      own keypair, all from ONE proxy IP — get a real per-user write budget the per-IP layer alone
 *      could not give). The anonymous expensive route `/compress` has no principal, so it carries
 *      the per-IP write override ({@link writeRouteRateLimit}) instead.
 *
 * On exceed we answer 429 with the native `{error:{code,message}}` envelope. The `ia`/`internetarchive`
 * client's session retries on 429 (CONTRACT §7), so an over-limit upload backs off and retries
 * rather than failing hard — the body shape on a retryable status is immaterial to it.
 *
 * Storage: both layers use an in-process store (per-instance). A multi-instance public deploy can
 * front the global limiter with a shared Redis store (the plugin accepts an ioredis client) and the
 * write limiter with the same Redis — wired later; `REDIS_URL` exists.
 */
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, type AppConfig } from '@ia-foss/core';
import { isTrustedProxy, resolveClientIp } from './routes/services.js';

/** Per-route `config.rateLimit` for an ANONYMOUS expensive endpoint (`/compress`), keyed by the
 *  global per-IP limiter (ms window). Harmless when the plugin is not registered (self-host) —
 *  Fastify just stores it and nothing reads it. The ias3 write endpoints do NOT use this; they are
 *  limited per verified keypair via {@link enforceWriteRateLimit}. */
export function writeRouteRateLimit(config: AppConfig): { max: number; timeWindow: number } {
  return {
    max: config.rateLimit.writeMax,
    timeWindow: config.rateLimit.writeWindowSeconds * 1000,
  };
}

/** The GLOBAL limiter's bucket key: ALWAYS the trusted client IP (never an unverified auth header).
 *  Pre-auth and un-spoofable past the trusted-proxy boundary (STATS-01). */
export function ipRateLimitKey(req: FastifyRequest, trustedProxies: string[]): string {
  return `ip:${resolveClientIp(req, trustedProxies)}`;
}

/**
 * True for the archive's own background work (the worker, start-up checks): a request from a
 * trusted peer that names no visitor. Everything done FOR a visitor names them — the edge proxy
 * sets `x-ia-client-ip`, and the web app passes it on with every call it makes while answering a
 * visitor (apps/web `itemsFetch`) — so it is limited per visitor. A web-app call that forgot to
 * name the visitor would be unlimited: route new calls through `itemsFetch`.
 */
export function isInternalCall(req: FastifyRequest, trustedProxies: string[]): boolean {
  if (!isTrustedProxy(req.ip || 'unknown', trustedProxies)) return false;
  const named = req.headers['x-ia-client-ip'];
  const value = Array.isArray(named) ? named[0] : named;
  return !value || value.trim() === '';
}

/** A fixed-window per-key counter, shared across viewers of one instance. */
export interface WriteRateLimiter {
  /** Count one hit for `key`; returns whether it is within budget + seconds until the window resets. */
  check(key: string, now?: number): { ok: boolean; retryAfterSeconds: number };
}

class FixedWindowLimiter implements WriteRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private lastSweep = 0;
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  check(key: string, now: number = Date.now()): { ok: boolean; retryAfterSeconds: number } {
    this.sweep(now);
    let b = this.buckets.get(key);
    if (!b || now >= b.resetAt) {
      b = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, b);
    }
    b.count += 1;
    const ok = b.count <= this.max;
    const retryAfterSeconds = Math.max(1, Math.ceil((b.resetAt - now) / 1000));
    return { ok, retryAfterSeconds };
  }

  /** Drop expired buckets so the map cannot grow without bound; at most once per window. */
  private sweep(now: number): void {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const [k, b] of this.buckets) if (now >= b.resetAt) this.buckets.delete(k);
  }
}

/** The per-keypair WRITE limiter for this instance, or null when rate limiting is off (self-host).
 *  Built once in `buildServer` and decorated onto the app so the ias3 write handlers can reach it. */
export function createWriteRateLimiter(config: AppConfig): WriteRateLimiter | null {
  if (!config.features.rateLimiting) return null;
  return new FixedWindowLimiter(
    config.rateLimit.writeMax,
    config.rateLimit.writeWindowSeconds * 1000,
  );
}

/**
 * Enforce the per-keypair write ceiling for a VERIFIED principal. Call AFTER credential
 * verification on each ias3 write/mutate route, passing the verified keypair's stable identity
 * (its access key). A no-op when the limiter is null (rate limiting off). Over budget ⇒ throws an
 * `AppError('RATE_LIMITED')` (httpStatus 429) — the ias3 error handler renders it as the native
 * `{error:{code:'RATE_LIMITED',message}}` 429 envelope.
 */
export function enforceWriteRateLimit(limiter: WriteRateLimiter | null, key: string): void {
  if (!limiter) return;
  const { ok, retryAfterSeconds } = limiter.check(`low:${key}`);
  if (!ok) {
    throw new AppError(
      'RATE_LIMITED',
      `Rate limit exceeded: too many write requests. Retry in ${retryAfterSeconds}s.`,
    );
  }
}

/**
 * Register the GLOBAL per-IP limiter when the flag is on (no-op otherwise). MUST be awaited and
 * loaded BEFORE the routes it should cover: @fastify/rate-limit attaches its limiter via an
 * `onRoute` hook, so a route defined before the plugin finishes loading is never limited
 * (buildServer registers routes inside a bootstrap plugin that awaits this first). `global: true`
 * covers every route in that scope (incl. the nested ias3 scope); the anonymous `/compress` route
 * adds a stricter per-IP write override via its own `config.rateLimit`.
 */
export async function registerRateLimiting(app: FastifyInstance, config: AppConfig): Promise<void> {
  if (!config.features.rateLimiting) return;
  const r = config.rateLimit;
  await app.register(rateLimit, {
    global: true,
    max: r.globalMax,
    timeWindow: r.globalWindowSeconds * 1000,
    // ALWAYS key by trusted client IP — never an unverified Authorization header (review #1).
    keyGenerator: (req) => ipRateLimitKey(req, config.trustedProxies),
    // Never limit the liveness probe, nor the archive's own services talking to this API.
    allowList: (req) => req.url === '/healthz' || isInternalCall(req, config.trustedProxies),
    // @fastify/rate-limit THROWS this builder's return value; the app error handler then renders it.
    // Returning an AppError (httpStatus 429 for RATE_LIMITED) routes through the SAME mapping as every
    // other domain error, so the client gets `429 {error:{code:'RATE_LIMITED',message}}` — the native
    // envelope — instead of the generic 500 a plain object (no statusCode) would fall through to.
    errorResponseBuilder: (_req, context) =>
      new AppError(
        'RATE_LIMITED',
        `Rate limit exceeded: at most ${context.max} requests per ${context.after}. Retry later.`,
      ),
  });
}

declare module 'fastify' {
  interface FastifyInstance {
    /** The per-keypair write limiter (null when rate limiting is off). */
    writeRateLimiter: WriteRateLimiter | null;
  }
}

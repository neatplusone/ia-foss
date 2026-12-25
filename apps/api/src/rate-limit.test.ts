import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from './server.js';
import { InMemoryKeypairVerifier } from './ias3/auth.js';
import { InMemoryItemRepository } from './repo/memory.js';
import { LocalFsBlobStore } from './storage/blobStore.js';
import { ipRateLimitKey, isInternalCall } from './rate-limit.js';

/**
 * Rate limiting (slice f). The limiter is registered only when `config.features.rateLimiting` is on
 * (public mode); self-host registers nothing. Keyed per-identity: ias3 `LOW` access key, else the
 * trusted client IP. Over-limit → 429 with the native `{error:{code,message}}` envelope.
 */

const base = {
  IA_BASE_URL: 'https://archive.example.org',
  IA_REPLAY_BASE_URL: 'https://replay.example.net',
  IA_DOWNLOAD_BASE_URL: 'https://dl.example.com',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/ia',
  REDIS_URL: 'redis://localhost:6379',
  IA_AUTH_SECRET: 'x'.repeat(32),
  S3_BUCKET: 'ia',
  S3_ACCESS_KEY_ID: 'key',
  S3_SECRET_ACCESS_KEY: 'secret',
};

const ACCESS = 'RLACCESS';
const SECRET = 'RLSECRET';
const AUTH = `LOW ${ACCESS}:${SECRET}`;

const roots: string[] = [];

async function harness(env: Record<string, string>): Promise<FastifyInstance> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-rl-test-'));
  roots.push(dir);
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey(ACCESS, SECRET, { userId: 'u1', role: 'uploader', emailVerified: true, scopes: ['upload'] });
  verifier.addKey('RLACCESS2', 'RLSECRET2', { userId: 'u2', role: 'uploader', emailVerified: true, scopes: ['upload'] });
  return buildServer(loadConfig({ ...base, ...env }), {
    blobStore: new LocalFsBlobStore(dir),
    repo: new InMemoryItemRepository(),
    keypairVerifier: verifier,
  });
}

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

function putFile(app: FastifyInstance, file: string, auth = AUTH, bucket = 'rlitem') {
  return app.inject({
    method: 'PUT',
    url: `/${bucket}/${file}`,
    headers: { authorization: auth, 'content-type': 'application/octet-stream', 'x-archive-auto-make-bucket': '1' },
    payload: 'x',
  });
}

describe('rate-limit config (IA_RATELIMIT_*, safe defaults)', () => {
  it('uses defaults when unset and parses env overrides', () => {
    expect(loadConfig(base).rateLimit).toEqual({
      globalMax: 300,
      globalWindowSeconds: 60,
      writeMax: 60,
      writeWindowSeconds: 60,
    });
    const r = loadConfig({
      ...base,
      IA_RATELIMIT_GLOBAL_MAX: '10',
      IA_RATELIMIT_GLOBAL_WINDOW: '30',
      IA_RATELIMIT_WRITE_MAX: '5',
      IA_RATELIMIT_WRITE_WINDOW: '15',
    }).rateLimit;
    expect(r).toEqual({ globalMax: 10, globalWindowSeconds: 30, writeMax: 5, writeWindowSeconds: 15 });
  });
});

describe('global limiter key derivation (always client IP, never an unverified header)', () => {
  it('keys by trusted client IP regardless of any LOW Authorization header (review #1)', () => {
    // A syntactically-valid LOW header must NOT change the bucket: keying off it PRE-auth was the
    // bypass (an attacker minted a fresh bucket per request by varying an unverified access key).
    const lowReq = { headers: { authorization: AUTH }, ip: '9.9.9.9' } as never;
    expect(ipRateLimitKey(lowReq, ['127.0.0.1'])).toBe('ip:9.9.9.9');
    const anonReq = { headers: {}, ip: '9.9.9.9' } as never;
    expect(ipRateLimitKey(anonReq, ['127.0.0.1'])).toBe('ip:9.9.9.9');
  });
});

describe('enforcement (public mode)', () => {
  it('429s a write once the per-route write limit is exceeded, with the native error envelope', async () => {
    const app = await harness({
      IA_MODE: 'public',
      IA_RATELIMIT_WRITE_MAX: '3',
      IA_RATELIMIT_GLOBAL_MAX: '1000',
    });
    for (let i = 0; i < 3; i++) expect((await putFile(app, `f${i}`)).statusCode).toBe(200);
    const over = await putFile(app, 'f4');
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe('RATE_LIMITED');
  });

  it('limits per identity: a second keypair has its own budget', async () => {
    const app = await harness({
      IA_MODE: 'public',
      IA_RATELIMIT_WRITE_MAX: '2',
      IA_RATELIMIT_GLOBAL_MAX: '1000',
    });
    const AUTH2 = 'LOW RLACCESS2:RLSECRET2';
    // Key 1 writes into its own item; key 2 into a separate item it owns (an item is owned by its
    // creator, so each identity must target a distinct bucket — otherwise the second PUT is an
    // ownership 403, not a rate-limit signal).
    expect((await putFile(app, 'a')).statusCode).toBe(200);
    expect((await putFile(app, 'b')).statusCode).toBe(200);
    expect((await putFile(app, 'c')).statusCode).toBe(429); // key 1 exhausted
    // Key 2 is a different rate bucket (keyed by access key) → still allowed.
    expect((await putFile(app, 'd', AUTH2, 'rlitem2')).statusCode).toBe(200);
  });

  it('a varying unverified LOW header never mints a new bucket — all share one IP bucket (review #1)', async () => {
    // The pre-auth bypass: an earlier revision keyed the limiter off the LOW access key, so
    // `LOW bogus-k:x` with a fresh k every request minted unlimited buckets. Now the key is ALWAYS
    // the client IP, so a changing (unverified) access key cannot escape the ceiling.
    const app = await harness({
      IA_MODE: 'public',
      IA_RATELIMIT_GLOBAL_MAX: '3',
      IA_RATELIMIT_WRITE_MAX: '1000',
    });
    const get = (k: number) =>
      app.inject({
        method: 'GET',
        url: '/metadata/x',
        // relayed by the edge proxy for one visitor (the edge always names the visitor)
        headers: { authorization: `LOW bogus-${k}:whatever`, 'x-ia-client-ip': '203.0.113.9' },
      });
    // Each carries a DIFFERENT spoofed access key. The global limiter counts them by IP in its
    // onRequest hook (before the route rejects the bogus credential), so the first 3 reach the
    // handler (403, not 429) and the 4th is blocked by the limiter — the fresh keys never minted
    // new buckets.
    expect((await get(1)).statusCode).toBe(403);
    expect((await get(2)).statusCode).toBe(403);
    expect((await get(3)).statusCode).toBe(403);
    const over = await get(4);
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe('RATE_LIMITED');
  });

  it('a pre-auth attacker cannot throttle a valid keypair: failed-auth writes never count (review #1)', async () => {
    // The per-keypair write budget is consumed ONLY on a VERIFIED request. An attacker who knows the
    // victim's access key but not its secret cannot exhaust the victim's bucket.
    const app = await harness({
      IA_MODE: 'public',
      IA_RATELIMIT_WRITE_MAX: '2',
      IA_RATELIMIT_GLOBAL_MAX: '1000',
    });
    for (let i = 0; i < 10; i++) {
      // Victim's access key, WRONG secret ⇒ SignatureDoesNotMatch (403) BEFORE the write-limit check.
      const bad = await putFile(app, `x${i}`, `LOW ${ACCESS}:WRONG-SECRET`);
      expect(bad.statusCode).toBe(403);
    }
    // The victim still holds their full per-keypair write budget.
    expect((await putFile(app, 'a')).statusCode).toBe(200);
    expect((await putFile(app, 'b')).statusCode).toBe(200);
    expect((await putFile(app, 'c')).statusCode).toBe(429); // exhausted by the victim's OWN 2 writes
  });

  it('applies the lenient GLOBAL limit to reads (keyed by IP for anon)', async () => {
    const app = await harness({
      IA_MODE: 'public',
      IA_RATELIMIT_GLOBAL_MAX: '2',
      IA_RATELIMIT_WRITE_MAX: '1000',
    });
    const as = (visitor?: string) =>
      app.inject({
        method: 'GET',
        url: '/metadata/x',
        headers: visitor ? { 'x-ia-client-ip': visitor } : {},
      });
    expect((await as('203.0.113.9')).statusCode).toBe(200);
    expect((await as('203.0.113.9')).statusCode).toBe(200);
    expect((await as('203.0.113.9')).statusCode).toBe(429);
    // another visitor through the same proxy has their own allowance
    expect((await as('198.51.100.4')).statusCode).toBe(200);
    // and the archive's own services (trusted peer, no visitor named) are never locked out
    for (let i = 0; i < 6; i += 1) expect((await as()).statusCode).toBe(200);
  });

  it('never limits the /healthz liveness probe', async () => {
    const app = await harness({ IA_MODE: 'public', IA_RATELIMIT_GLOBAL_MAX: '1' });
    for (let i = 0; i < 5; i++) {
      expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    }
  });
});

describe('self-host: rate limiting OFF (nothing registered)', () => {
  it('never 429s however many requests arrive', async () => {
    // No IA_MODE ⇒ self-host ⇒ features.rateLimiting = false.
    const app = await harness({ IA_RATELIMIT_WRITE_MAX: '1', IA_RATELIMIT_GLOBAL_MAX: '1' });
    for (let i = 0; i < 10; i++) expect((await putFile(app, `f${i}`)).statusCode).toBe(200);
  });
});

describe('who the per-visitor limit applies to', () => {
  const req = (ip: string, named?: string) =>
    ({ ip, headers: named === undefined ? {} : { 'x-ia-client-ip': named } }) as never;
  const TRUSTED = ['172.30.250.0/24'];

  it('exempts the archive\'s own services: a trusted peer that names no visitor', () => {
    expect(isInternalCall(req('172.30.250.7'), TRUSTED)).toBe(true);
    expect(isInternalCall(req('172.30.250.7', '  '), TRUSTED)).toBe(true);
  });

  it('limits a visitor relayed by the edge under the visitor\'s own address', () => {
    expect(isInternalCall(req('172.30.250.3', '203.0.113.9'), TRUSTED)).toBe(false);
    expect(ipRateLimitKey(req('172.30.250.3', '203.0.113.9'), TRUSTED)).toBe('ip:203.0.113.9');
    expect(ipRateLimitKey(req('172.30.250.3', '198.51.100.4'), TRUSTED)).toBe('ip:198.51.100.4');
  });

  it('never exempts a peer that is not trusted, whatever it sends', () => {
    expect(isInternalCall(req('203.0.113.9'), TRUSTED)).toBe(false);
    expect(ipRateLimitKey(req('203.0.113.9', '10.0.0.1'), TRUSTED)).toBe('ip:203.0.113.9');
  });
});

import net from 'node:net';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { InMemoryViewDedup, RedisViewDedup, isTrustedProxy } from './services.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import type { PutRevisionInput } from '../repo/types.js';

/**
 * `/services/*` engagement + aggregate endpoints (CONTRACT §6, D-stats):
 *   - POST /services/view/{id}        — gated view counter with Redis-style 24h/visitor dedup.
 *   - GET  /services/collection-stats/{id} — structural member aggregate (never gated).
 *
 * The view-dedup logic is exercised deterministically with the InMemoryViewDedup double (no Redis
 * needed). A real-Redis integration test for the SET-NX semantics is included but DYNAMICALLY
 * SKIPPED when 127.0.0.1:6379 is unreachable, so the suite stays green without Redis (prefer real
 * Redis when present — parity with the DB-gated suites).
 */

const baseEnv = {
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

const roots: string[] = [];

async function harness(
  env: Record<string, string>,
): Promise<{ app: FastifyInstance; repo: InMemoryItemRepository; dedup: InMemoryViewDedup }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-services-test-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const dedup = new InMemoryViewDedup();
  const app = buildServer(loadConfig(env), {
    blobStore,
    repo,
    viewDedup: dedup,
    keypairVerifier: new InMemoryKeypairVerifier(),
  });
  return { app, repo, dedup };
}

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

function viewReq(app: FastifyInstance, id: string, ip?: string) {
  return app.inject({
    method: 'POST',
    url: `/services/view/${id}`,
    headers: ip ? { 'x-ia-client-ip': ip } : {},
  });
}

/** POST a view from a specific socket peer (`remoteAddress` → `req.ip`) with an optional spoofed
 *  `x-ia-client-ip` header — the STATS-01 trust-boundary harness. */
function viewReqFrom(
  app: FastifyInstance,
  id: string,
  opts: { peer: string; header?: string },
) {
  return app.inject({
    method: 'POST',
    url: `/services/view/${id}`,
    remoteAddress: opts.peer,
    headers: opts.header ? { 'x-ia-client-ip': opts.header } : {},
  });
}

describe('POST /services/view — toggle OFF', () => {
  let app: FastifyInstance;
  let repo: InMemoryItemRepository;

  beforeEach(async () => {
    const h = await harness(baseEnv); // IA_STATS_VIEWS unset ⇒ off
    app = h.app;
    repo = h.repo;
    await repo.ensureItem({ identifier: 'v-off', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
  });

  it('reports the current count and never counts when views are disabled', async () => {
    const res = await viewReq(app, 'v-off', '203.0.113.7');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ views: 0, counted: false });
    expect((await repo.getItem('v-off'))!.viewCount).toBe(0);
  });

  it('unknown identifier → 404 even when disabled', async () => {
    const res = await viewReq(app, 'ghost', '203.0.113.7');
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /services/view — toggle ON (Redis-style 24h/visitor dedup)', () => {
  let app: FastifyInstance;
  let repo: InMemoryItemRepository;

  beforeEach(async () => {
    const h = await harness({ ...baseEnv, IA_STATS_VIEWS: 'true' });
    app = h.app;
    repo = h.repo;
    await repo.ensureItem({ identifier: 'v-on', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
  });

  it('first view from a visitor counts; a repeat from the SAME visitor does not', async () => {
    const first = await viewReq(app, 'v-on', '198.51.100.1');
    expect(first.json()).toEqual({ views: 1, counted: true });

    const repeat = await viewReq(app, 'v-on', '198.51.100.1');
    expect(repeat.json()).toEqual({ views: 1, counted: false });
    expect((await repo.getItem('v-on'))!.viewCount).toBe(1);
  });

  it('a DIFFERENT visitor counts again', async () => {
    await viewReq(app, 'v-on', '198.51.100.1');
    const other = await viewReq(app, 'v-on', '198.51.100.2');
    expect(other.json()).toEqual({ views: 2, counted: true });
    expect((await repo.getItem('v-on'))!.viewCount).toBe(2);
  });

  it('unknown identifier → 404', async () => {
    const res = await viewReq(app, 'nope', '198.51.100.1');
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /services/view — spoofable x-ia-client-ip trust boundary (STATS-01)', () => {
  it('ignores x-ia-client-ip from an UNTRUSTED peer: varied spoofed headers inflate by at most one', async () => {
    const { app, repo } = await harness({ ...baseEnv, IA_STATS_VIEWS: 'true' });
    await repo.ensureItem({ identifier: 'spoof', mediatype: 'texts', visibility: 'public', createIfAbsent: true });

    // A direct caller (peer 203.0.113.9 is NOT a trusted proxy — default trust = loopback) tries to
    // mint new dedup keys by varying the forwarded header. The header is ignored; both views bucket
    // by the real socket IP, so only the first counts.
    const first = await viewReqFrom(app, 'spoof', { peer: '203.0.113.9', header: '10.0.0.1' });
    expect(first.json()).toEqual({ views: 1, counted: true });
    const second = await viewReqFrom(app, 'spoof', { peer: '203.0.113.9', header: '10.0.0.2' });
    expect(second.json()).toEqual({ views: 1, counted: false });
    const third = await viewReqFrom(app, 'spoof', { peer: '203.0.113.9', header: '10.0.0.3' });
    expect(third.json()).toEqual({ views: 1, counted: false });
    expect((await repo.getItem('spoof'))!.viewCount).toBe(1);
  });

  it('honors x-ia-client-ip from a TRUSTED peer (loopback): distinct forwarded IPs count separately', async () => {
    const { app, repo } = await harness({ ...baseEnv, IA_STATS_VIEWS: 'true' });
    await repo.ensureItem({ identifier: 'fwd', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
    // Default peer for inject is 127.0.0.1 (trusted) → the forwarded client IP is used as the bucket.
    expect((await viewReq(app, 'fwd', '198.51.100.1')).json()).toEqual({ views: 1, counted: true });
    expect((await viewReq(app, 'fwd', '198.51.100.2')).json()).toEqual({ views: 2, counted: true });
  });

  it('honors the header once a peer is configured in IA_TRUSTED_PROXIES', async () => {
    const { app, repo } = await harness({
      ...baseEnv,
      IA_STATS_VIEWS: 'true',
      IA_TRUSTED_PROXIES: '203.0.113.9',
    });
    await repo.ensureItem({ identifier: 'trusted', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
    // Now 203.0.113.9 is a trusted proxy, so its forwarded header is honored and distinct client IPs
    // each count — the legitimate reverse-proxy topology.
    expect((await viewReqFrom(app, 'trusted', { peer: '203.0.113.9', header: '10.0.0.1' })).json()).toEqual({ views: 1, counted: true });
    expect((await viewReqFrom(app, 'trusted', { peer: '203.0.113.9', header: '10.0.0.2' })).json()).toEqual({ views: 2, counted: true });
  });
});

describe('POST /services/view — visibility authz (STATS-02)', () => {
  it('a private item is indistinguishable from a missing one (404, no count, no Redis)', async () => {
    const { app, repo } = await harness({ ...baseEnv, IA_STATS_VIEWS: 'true' });
    await repo.ensureItem({ identifier: 'priv', mediatype: 'texts', visibility: 'private', createIfAbsent: true });
    const res = await viewReq(app, 'priv', '198.51.100.1');
    expect(res.statusCode).toBe(404);
    // Same shape as a genuinely missing item.
    const missing = await viewReq(app, 'does-not-exist', '198.51.100.1');
    expect(missing.statusCode).toBe(404);
    expect(res.json()).toEqual(missing.json());
    // Nothing was counted.
    expect((await repo.getItem('priv'))!.viewCount).toBe(0);
  });

  it('an unlisted item is also invisible to the counter (404)', async () => {
    const { app, repo } = await harness({ ...baseEnv, IA_STATS_VIEWS: 'true' });
    await repo.ensureItem({ identifier: 'unl', mediatype: 'texts', visibility: 'unlisted', createIfAbsent: true });
    expect((await viewReq(app, 'unl', '198.51.100.1')).statusCode).toBe(404);
  });

  it('a darkened (state) item returns 404 and never counts', async () => {
    const { app, repo } = await harness({ ...baseEnv, IA_STATS_VIEWS: 'true' });
    const item = await repo.ensureItem({ identifier: 'dark', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
    item!.state = 'darked';
    const res = await viewReq(app, 'dark', '198.51.100.1');
    expect(res.statusCode).toBe(404);
    expect((await repo.getItem('dark'))!.viewCount).toBe(0);
  });

  it('a darkened item is also hidden when the views toggle is OFF (no count leak)', async () => {
    const { app, repo } = await harness(baseEnv); // views off
    const item = await repo.ensureItem({ identifier: 'dark-off', mediatype: 'texts', visibility: 'public', createIfAbsent: true });
    item!.viewCount = 42;
    item!.state = 'darked';
    // Even off, a private/darkened item must not reveal its (frozen) count — it 404s like a missing one.
    expect((await viewReq(app, 'dark-off', '198.51.100.1')).statusCode).toBe(404);
  });
});

describe('isTrustedProxy (STATS-01 peer matching)', () => {
  it('matches a bare loopback IP (the default trust set)', () => {
    expect(isTrustedProxy('127.0.0.1', ['127.0.0.1', '::1'])).toBe(true);
    expect(isTrustedProxy('::1', ['127.0.0.1', '::1'])).toBe(true);
  });

  it('matches an IPv4-mapped IPv6 loopback peer against a v4 trust entry', () => {
    expect(isTrustedProxy('::ffff:127.0.0.1', ['127.0.0.1'])).toBe(true);
  });

  it('rejects an address outside the trust set', () => {
    expect(isTrustedProxy('203.0.113.9', ['127.0.0.1', '::1'])).toBe(false);
    expect(isTrustedProxy('10.0.0.5', [])).toBe(false);
  });

  it('matches an IPv4 CIDR range and rejects outside it', () => {
    expect(isTrustedProxy('10.1.2.3', ['10.0.0.0/8'])).toBe(true);
    expect(isTrustedProxy('11.0.0.1', ['10.0.0.0/8'])).toBe(false);
    expect(isTrustedProxy('192.168.1.50', ['192.168.1.0/24'])).toBe(true);
    expect(isTrustedProxy('192.168.2.50', ['192.168.1.0/24'])).toBe(false);
  });

  it('matches an IPv6 CIDR range', () => {
    expect(isTrustedProxy('fd00::1234', ['fd00::/8'])).toBe(true);
    expect(isTrustedProxy('fe80::1', ['fd00::/8'])).toBe(false);
  });

  it('fails closed on a malformed peer or trust entry', () => {
    expect(isTrustedProxy('not-an-ip', ['127.0.0.1'])).toBe(false);
    expect(isTrustedProxy('127.0.0.1', ['garbage', '10.0.0.0/999'])).toBe(false);
  });

  it('an empty-prefix CIDR entry does NOT widen trust to /0 (REINSPECT-01)', () => {
    // `127.0.0.1/` → empty prefix → `Number('')===0` used to collapse to `/0` and trust EVERY IPv4.
    // It must now fail closed: only the literal loopback — if anything — matches, never an outsider.
    expect(isTrustedProxy('8.8.8.8', ['127.0.0.1/'])).toBe(false);
    expect(isTrustedProxy('203.0.113.9', ['127.0.0.1/'])).toBe(false);
    // Non-decimal and out-of-range prefixes are dropped (not treated as /0), so they never match.
    expect(isTrustedProxy('8.8.8.8', ['0.0.0.0/0x0'])).toBe(false);
    expect(isTrustedProxy('8.8.8.8', ['0.0.0.0/33'])).toBe(false);
    // A genuine /0 (explicit, decimal) still matches — the fix rejects only MALFORMED prefixes.
    expect(isTrustedProxy('8.8.8.8', ['0.0.0.0/0'])).toBe(true);
  });
});

describe('GET /services/collection-stats', () => {
  let app: FastifyInstance;
  let repo: InMemoryItemRepository;

  const rev = (identifier: string, filename: string, size: number): PutRevisionInput => ({
    identifier,
    filename,
    sha256: `sha256-${identifier}-${filename}`,
    md5: `md5-${identifier}-${filename}`,
    sha1: `sha1-${identifier}-${filename}`,
    size: BigInt(size),
  });

  beforeEach(async () => {
    const h = await harness(baseEnv);
    app = h.app;
    repo = h.repo;
    // A collection with two members: one has two files (10 + 20 bytes), the other one file (5 bytes).
    await repo.ensureItem({ identifier: 'coll', mediatype: 'collection', visibility: 'public', metadata: { title: ['Coll'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'm1', mediatype: 'texts', visibility: 'public', metadata: { collection: ['coll'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'm2', mediatype: 'image', visibility: 'public', metadata: { collection: ['coll', 'other'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'outsider', mediatype: 'texts', visibility: 'public', metadata: { collection: ['other'] }, createIfAbsent: true });
    await repo.putFileRevision(rev('m1', 'a.txt', 10));
    await repo.putFileRevision(rev('m1', 'b.txt', 20));
    await repo.putFileRevision(rev('m2', 'c.png', 5));
  });

  it('aggregates item_count/file_count/storage_size over the collection members', async () => {
    const res = await app.inject({ method: 'GET', url: '/services/collection-stats/coll' });
    expect(res.statusCode).toBe(200);
    // storage_size is a decimal STRING (CONTRACT §1, STATS-07); the counts stay numbers.
    expect(res.json()).toEqual({ item_count: 2, file_count: 3, storage_size: '35' });
  });

  it('an unknown / non-collection id yields all zeros', async () => {
    const res = await app.inject({ method: 'GET', url: '/services/collection-stats/no-such-collection' });
    expect(res.json()).toEqual({ item_count: 0, file_count: 0, storage_size: '0' });
  });

  it('serializes a > 2^53 byte total as a lossless decimal string (STATS-07)', async () => {
    // A member whose single file exceeds 2^53 bytes — Number() would round it; the string must not.
    const huge = 9_007_199_254_740_993n; // 2^53 + 1
    // The root MUST be a real public collection item (slice g #5: stats seed only from an existing
    // public+active+non-darkened collection; a non-existent root is "unknown id" ⇒ zeros).
    await repo.ensureItem({ identifier: 'bigcoll', mediatype: 'collection', visibility: 'public', metadata: { title: ['Big'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'bigm', mediatype: 'data', visibility: 'public', metadata: { collection: ['bigcoll'] }, createIfAbsent: true });
    await repo.putFileRevision({ identifier: 'bigm', filename: 'big.bin', sha256: 's', md5: 'm', sha1: 'h', size: huge });
    const res = await app.inject({ method: 'GET', url: '/services/collection-stats/bigcoll' });
    const body = res.json();
    expect(typeof body.storage_size).toBe('string');
    expect(body.storage_size).toBe('9007199254740993');
    expect(body).toMatchObject({ item_count: 1, file_count: 1 });
  });

  it('excludes private and darkened members (no leak of their bytes/file counts)', async () => {
    // A private member and a darkened (takedown) member, each with a big file, both pointing at coll.
    await repo.ensureItem({ identifier: 'secret', mediatype: 'texts', visibility: 'private', metadata: { collection: ['coll'] }, createIfAbsent: true });
    await repo.putFileRevision(rev('secret', 'leak.txt', 9999));
    const darkItem = await repo.ensureItem({ identifier: 'darked', mediatype: 'texts', visibility: 'public', metadata: { collection: ['coll'] }, createIfAbsent: true });
    await repo.putFileRevision(rev('darked', 'dark.txt', 8888));
    darkItem!.state = 'darked'; // simulate a 451 takedown after the file landed
    const res = await app.inject({ method: 'GET', url: '/services/collection-stats/coll' });
    // Still only the two public+active members (m1,m2): 2 items / 3 files / 35 bytes. The private and
    // darkened members contribute nothing.
    expect(res.json()).toEqual({ item_count: 2, file_count: 3, storage_size: '35' });
  });

  it('aggregates RECURSIVELY over the sub-collection subtree (nested)', async () => {
    // root ─▶ sub (sub-collection) ─▶ nested content item (2 files: 10+20); plus a content item
    // directly under root (1 file: 5). root's totals must include the nested item's bytes/files.
    await repo.ensureItem({ identifier: 'root', mediatype: 'collection', visibility: 'public', metadata: { title: ['Root'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'sub', mediatype: 'collection', visibility: 'public', metadata: { collection: ['root'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'nested', mediatype: 'texts', visibility: 'public', metadata: { collection: ['sub'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'direct', mediatype: 'texts', visibility: 'public', metadata: { collection: ['root'] }, createIfAbsent: true });
    await repo.putFileRevision(rev('nested', 'a.txt', 10));
    await repo.putFileRevision(rev('nested', 'b.txt', 20));
    await repo.putFileRevision(rev('direct', 'x.txt', 5));
    const rootRes = await app.inject({ method: 'GET', url: '/services/collection-stats/root' });
    // Whole subtree: direct (1 file, 5) + nested (2 files, 30) = 2 content items / 3 files / 35 bytes.
    expect(rootRes.json()).toEqual({ item_count: 2, file_count: 3, storage_size: '35' });
    const subRes = await app.inject({ method: 'GET', url: '/services/collection-stats/sub' });
    // The sub-collection alone: just the nested item (2 files / 30 bytes).
    expect(subRes.json()).toEqual({ item_count: 1, file_count: 2, storage_size: '30' });
  });

  it('is cycle-safe: a↔b collections terminate and count each item once', async () => {
    // a and b are collections, each a member of the other (a 2-cycle). One content item under each.
    await repo.ensureItem({ identifier: 'a', mediatype: 'collection', visibility: 'public', metadata: { collection: ['b'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'b', mediatype: 'collection', visibility: 'public', metadata: { collection: ['a'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'a-item', mediatype: 'texts', visibility: 'public', metadata: { collection: ['a'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'b-item', mediatype: 'texts', visibility: 'public', metadata: { collection: ['b'] }, createIfAbsent: true });
    await repo.putFileRevision(rev('a-item', 'f.txt', 7));
    await repo.putFileRevision(rev('b-item', 'g.txt', 9));
    // Returns in finite time (the visited-set guard prevents the a→b→a loop); each item counted once.
    const res = await app.inject({ method: 'GET', url: '/services/collection-stats/a' });
    expect(res.json()).toEqual({ item_count: 2, file_count: 2, storage_size: '16' });
  });

  it('excludes a private sub-collection (and its content) and private direct content', async () => {
    await repo.ensureItem({ identifier: 'rootv', mediatype: 'collection', visibility: 'public', metadata: { title: ['RootV'] }, createIfAbsent: true });
    // A PRIVATE sub-collection: must not be traversed, so its (public) content is excluded too.
    await repo.ensureItem({ identifier: 'subpriv', mediatype: 'collection', visibility: 'private', metadata: { collection: ['rootv'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'subpriv-item', mediatype: 'texts', visibility: 'public', metadata: { collection: ['subpriv'] }, createIfAbsent: true });
    await repo.putFileRevision(rev('subpriv-item', 'hidden.txt', 9999));
    // A PRIVATE content item directly under root: excluded.
    await repo.ensureItem({ identifier: 'privdirect', mediatype: 'texts', visibility: 'private', metadata: { collection: ['rootv'] }, createIfAbsent: true });
    await repo.putFileRevision(rev('privdirect', 'secret.txt', 8888));
    // A PUBLIC content item directly under root: the only thing that should count.
    await repo.ensureItem({ identifier: 'pubdirect', mediatype: 'texts', visibility: 'public', metadata: { collection: ['rootv'] }, createIfAbsent: true });
    await repo.putFileRevision(rev('pubdirect', 'ok.txt', 3));
    const res = await app.inject({ method: 'GET', url: '/services/collection-stats/rootv' });
    // Only pubdirect: 1 item / 1 file / 3 bytes. The private sub-collection's content and the private
    // direct item contribute nothing.
    expect(res.json()).toEqual({ item_count: 1, file_count: 1, storage_size: '3' });
  });

  it('counts a diamond item (member of two sub-collections) once', async () => {
    await repo.ensureItem({ identifier: 'rootd', mediatype: 'collection', visibility: 'public', metadata: { title: ['RootD'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'sub1', mediatype: 'collection', visibility: 'public', metadata: { collection: ['rootd'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'sub2', mediatype: 'collection', visibility: 'public', metadata: { collection: ['rootd'] }, createIfAbsent: true });
    // One content item that is a member of BOTH sub-collections — reachable via two paths.
    await repo.ensureItem({ identifier: 'shared', mediatype: 'texts', visibility: 'public', metadata: { collection: ['sub1', 'sub2'] }, createIfAbsent: true });
    await repo.putFileRevision(rev('shared', 'd.txt', 4));
    const res = await app.inject({ method: 'GET', url: '/services/collection-stats/rootd' });
    // Counted ONCE despite the two paths: 1 item / 1 file / 4 bytes.
    expect(res.json()).toEqual({ item_count: 1, file_count: 1, storage_size: '4' });
  });
});

// --- Real-Redis integration (dynamically skipped when Redis is down) ---------

function redisReachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (v: boolean) => {
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(500);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

/** Find a port with no listener (open then immediately close one) → connecting there is refused. */
function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe('RedisViewDedup — graceful degradation when Redis is unreachable', () => {
  it('markView resolves false (never throws/hangs) when the connection is refused', async () => {
    const port = await closedPort();
    const dedup = new RedisViewDedup(`redis://127.0.0.1:${port}`);
    await expect(dedup.markView('any-id', 'any-hash', 30)).resolves.toBe(false);
  });
});

/** A one-shot fake RESP server: on the first inbound write it replies with `reply` verbatim, so a
 *  test can script the AUTH/SELECT/SET reply stream (STATS-06). */
function fakeRedisServer(reply: string): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const srv = net.createServer((socket) => {
      let replied = false;
      socket.on('data', () => {
        if (replied) return;
        replied = true;
        socket.write(reply);
      });
      socket.on('error', () => {});
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ port, close: () => new Promise<void>((r) => srv.close(() => r())) });
    });
  });
}

describe('RedisViewDedup — fail-closed on a failing SELECT/AUTH (STATS-06)', () => {
  it('does NOT count when SELECT errors, even though the pipelined SET replies +OK', async () => {
    // db 5 forces a SELECT before the SET. SELECT fails; the SET still runs on db 0 and returns +OK.
    // The fix validates the SELECT reply, so markView must fail closed (false = not counted).
    const server = await fakeRedisServer('-ERR DB index is out of range\r\n+OK\r\n');
    try {
      const dedup = new RedisViewDedup(`redis://127.0.0.1:${server.port}/5`);
      await expect(dedup.markView('id', 'hash', 30)).resolves.toBe(false);
    } finally {
      await server.close();
    }
  });

  it('counts when every setup reply is +OK (SELECT ok, then SET newly-set)', async () => {
    const server = await fakeRedisServer('+OK\r\n+OK\r\n');
    try {
      const dedup = new RedisViewDedup(`redis://127.0.0.1:${server.port}/5`);
      await expect(dedup.markView('id', 'hash', 30)).resolves.toBe(true);
    } finally {
      await server.close();
    }
  });

  it('does NOT count a SET nil (key already existed) even with a good SELECT', async () => {
    const server = await fakeRedisServer('+OK\r\n$-1\r\n');
    try {
      const dedup = new RedisViewDedup(`redis://127.0.0.1:${server.port}/5`);
      await expect(dedup.markView('id', 'hash', 30)).resolves.toBe(false);
    } finally {
      await server.close();
    }
  });
});

describe('RedisViewDedup against a live Redis (SET NX EX)', () => {
  it('first markView in the window is true; a repeat is false; a new hash is true', async (ctx) => {
    if (!(await redisReachable('127.0.0.1', 6379))) {
      ctx.skip();
      return;
    }
    const dedup = new RedisViewDedup('redis://127.0.0.1:6379');
    // Unique identifier per run so the EX-ttl keys from a prior run can never bleed in.
    const id = `test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    expect(await dedup.markView(id, 'hashA', 30)).toBe(true);
    expect(await dedup.markView(id, 'hashA', 30)).toBe(false);
    expect(await dedup.markView(id, 'hashB', 30)).toBe(true);
  });
});

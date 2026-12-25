import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { encodeScrapeCursor } from '../repo/types.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

/**
 * `GET|POST /services/search/v1/scrape` — the native scrape API (the default `ia search` backend,
 * matrix §5.2). The contract under test:
 *   1. IA's `{ items, count, total, cursor? }` body; `cursor` present while pages remain, ABSENT on
 *      the last page; `count` min 100 / max 10000 → a `{ error, errorType:'RangeException' }` 400.
 *   2. Keyset paging over a seeded set returns every match exactly once, in identifier order, with
 *      `total` constant across pages — no duplicates, no gaps, cursor gone on the final page.
 *   3. `fields` selection; a malformed cursor → 400 (never a crash/bypass).
 *   4. AUTHZ: a private/unlisted/darkened/draft item NEVER appears in `items` and is NEVER counted in
 *      `total` — for an anonymous caller AND a non-owner authed caller AND the OWNER (scrape mirrors
 *      advancedsearch's public-only filter exactly). A cursor cannot surface a filtered item.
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

const AUTH_OWNER = 'LOW AK_OWNER:SK_OWNER';
const AUTH_OTHER = 'LOW AK_OTHER:SK_OTHER';

const roots: string[] = [];

interface Seed {
  identifier: string;
  owner?: string;
  visibility?: 'public' | 'unlisted' | 'private';
  state?: 'draft' | 'active' | 'darked';
  darkened?: boolean;
  mediatype?: string;
  metadata?: Record<string, string[]>;
}

async function harness(
  seeds: Seed[],
): Promise<{ app: FastifyInstance; repo: InMemoryItemRepository }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-scrape-test-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey('AK_OWNER', 'SK_OWNER', {
    userId: 'user-owner',
    role: 'uploader',
    scopes: ['upload'],
  });
  verifier.addKey('AK_OTHER', 'SK_OTHER', {
    userId: 'user-other',
    role: 'uploader',
    scopes: ['upload'],
  });

  for (const s of seeds) {
    const item = await repo.ensureItem({
      identifier: s.identifier,
      mediatype: (s.mediatype ?? 'texts') as never,
      visibility: s.visibility ?? 'public',
      ...(s.owner ? { createdById: s.owner } : {}),
      metadata: s.metadata ?? { title: [`Title ${s.identifier}`] },
      createIfAbsent: true,
    });
    if (s.state) item!.state = s.state;
    if (s.darkened) repo.setDarkenedAt(s.identifier, new Date('2026-01-01T00:00:00Z'));
  }

  const app = buildServer(loadConfig(baseEnv), { blobStore, repo, keypairVerifier: verifier });
  return { app, repo };
}

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

function scrape(
  app: FastifyInstance,
  params: Record<string, string>,
  opts: { method?: 'GET' | 'POST'; auth?: string } = {},
) {
  const qs = new URLSearchParams(params).toString();
  return app.inject({
    method: opts.method ?? 'GET',
    url: `/services/search/v1/scrape?${qs}`,
    headers: opts.auth ? { authorization: opts.auth } : {},
  });
}

/** n public+active items with zero-padded identifiers so identifier order is unambiguous. */
function publicItems(n: number, prefix = 'item'): Seed[] {
  return Array.from({ length: n }, (_, i) => ({
    identifier: `${prefix}-${String(i).padStart(3, '0')}`,
    visibility: 'public' as const,
  }));
}

describe('scrape — count bounds (RangeException)', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    ({ app } = await harness(publicItems(3)));
  });

  it('count < 100 → 400 with IA’s exact min-count RangeException shape', async () => {
    const res = await scrape(app, { q: '*:*', count: '50' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: "count '50' is too small (min count=100)",
      errorType: 'RangeException',
    });
  });

  it('count = 0 is also too small', async () => {
    const res = await scrape(app, { q: '*:*', count: '0' });
    expect(res.statusCode).toBe(400);
    expect(res.json().errorType).toBe('RangeException');
  });

  it('count > 10000 → 400 too-large RangeException', async () => {
    const res = await scrape(app, { q: '*:*', count: '20000' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: "count '20000' is too large (max count=10000)",
      errorType: 'RangeException',
    });
  });

  // A negative integer is a valid integer below the minimum, so it must RangeException
  // (too small) — not silently fall back to the default page size as the old digits-only test did.
  it('a negative count → 400 too-small RangeException (not a silent default)', async () => {
    const res = await scrape(app, { q: '*:*', count: '-1' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: "count '-1' is too small (min count=100)",
      errorType: 'RangeException',
    });
  });

  it('a non-integer count (abc / 1.5) still falls back to the default page size (200 OK)', async () => {
    for (const bad of ['abc', '1.5']) {
      const res = await scrape(app, { q: '*:*', count: bad });
      expect(res.statusCode).toBe(200);
      expect(res.json().total).toBe(3);
    }
  });

  it('count exactly 100 is accepted', async () => {
    const res = await scrape(app, { q: '*:*', count: '100' });
    expect(res.statusCode).toBe(200);
    expect(res.json().total).toBe(3);
  });
});

describe('scrape — keyset paging to the end', () => {
  it('pages a 250-item set at count=100 with no dups/gaps; cursor absent on the last page', async () => {
    const { app } = await harness(publicItems(250));

    const all: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    let lastTotal = -1;
    for (;;) {
      const params: Record<string, string> = { q: '*:*', count: '100' };
      if (cursor !== undefined) params.cursor = cursor;
      const body = (await scrape(app, params)).json() as {
        items: { identifier: string }[];
        count: number;
        total: number;
        cursor?: string;
      };
      pages += 1;
      lastTotal = body.total;
      expect(body.total).toBe(250); // total is constant across pages
      expect(body.count).toBe(body.items.length);
      for (const it of body.items) all.push(it.identifier);
      if (body.cursor === undefined) break;
      cursor = body.cursor;
      expect(pages).toBeLessThan(10); // guard against a non-terminating loop
    }

    expect(pages).toBe(3); // 100 + 100 + 50
    expect(lastTotal).toBe(250);
    expect(all).toHaveLength(250); // every match delivered exactly once (no dup, no gap)
    expect(new Set(all).size).toBe(250);
    const sorted = [...all].sort();
    expect(all).toEqual(sorted); // delivered in identifier order
  });

  it('a page whose size equals the remaining count omits the cursor (exact-fit last page)', async () => {
    const { app } = await harness(publicItems(200));
    const p1 = (await scrape(app, { q: '*:*', count: '100' })).json();
    expect(p1.items).toHaveLength(100);
    expect(p1.cursor).toBeTypeOf('string');
    const p2 = (await scrape(app, { q: '*:*', count: '100', cursor: p1.cursor })).json();
    expect(p2.items).toHaveLength(100);
    expect(p2).not.toHaveProperty('cursor'); // exactly consumed — no empty trailing page
  });
});

describe('scrape — fields projection', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    ({ app } = await harness([
      {
        identifier: 'only',
        visibility: 'public',
        metadata: { title: ['A Title'], downloads: ['42'] },
      },
    ]));
  });

  it('defaults to identifier only when no fields are requested', async () => {
    const body = (await scrape(app, { q: '*:*', count: '100' })).json();
    expect(body.items).toEqual([{ identifier: 'only' }]);
  });

  it('returns exactly the requested, available fields (order preserved)', async () => {
    const body = (
      await scrape(app, { q: '*:*', count: '100', fields: 'identifier,title,downloads' })
    ).json();
    expect(body.items).toEqual([{ identifier: 'only', title: 'A Title', downloads: 42 }]);
  });

  it('drops unknown fields and falls back to identifier when none are valid', async () => {
    const body = (await scrape(app, { q: '*:*', count: '100', fields: 'bogus,__nope__' })).json();
    expect(body.items).toEqual([{ identifier: 'only' }]);
  });
});

describe('scrape — bad cursor', () => {
  it('a malformed cursor → 400 (no crash), never a page-1 reset', async () => {
    const { app } = await harness(publicItems(3));
    const res = await scrape(app, { q: '*:*', count: '100', cursor: '!!!not-a-cursor!!!' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).not.toHaveProperty('items');
    expect(res.json().error).toBeTypeOf('string');
  });
});

describe('scrape — POST (the real `ia` client verb)', () => {
  it('reads params from the query string on POST too', async () => {
    const { app } = await harness(publicItems(3));
    const res = await scrape(app, { q: '*:*', count: '100' }, { method: 'POST' });
    expect(res.statusCode).toBe(200);
    expect(res.json().total).toBe(3);
  });
});

describe('scrape — total_only', () => {
  it('returns only the total when total_only=true', async () => {
    const { app } = await harness(publicItems(5));
    const body = (await scrape(app, { q: '*:*', count: '100', total_only: 'true' })).json();
    expect(body).toEqual({ total: 5 });
  });

  it('count-only path matches a full scrape’s total under a text query', async () => {
    const { app } = await harness([
      { identifier: 'a', visibility: 'public', metadata: { title: ['alpha one'] } },
      { identifier: 'b', visibility: 'public', metadata: { title: ['alpha two'] } },
      { identifier: 'c', visibility: 'public', metadata: { title: ['beta'] } },
    ]);
    const onlyBody = (await scrape(app, { q: 'alpha', count: '100', total_only: 'true' })).json();
    const fullBody = (await scrape(app, { q: 'alpha', count: '100' })).json();
    expect(onlyBody).toEqual({ total: fullBody.total });
    expect(onlyBody.total).toBe(2);
  });

  it('field and year clauses narrow scrape exactly as they narrow search', async () => {
    const { app } = await harness([
      { identifier: 'a', visibility: 'public', metadata: { title: ['A'], subject: ['Fantasy'], date: ['1865'] } },
      { identifier: 'b', visibility: 'public', metadata: { title: ['B'], subject: ['Fantasy'], date: ['1900'] } },
      { identifier: 'c', visibility: 'public', metadata: { title: ['C'], subject: ['Other'], date: ['1865'] } },
    ]);
    const q = 'subject:"fantasy" AND year:1865';
    const full = (await scrape(app, { q, count: '100' })).json();
    expect(full.items.map((d: { identifier: string }) => d.identifier)).toEqual(['a']);
    expect((await scrape(app, { q, count: '100', total_only: 'true' })).json()).toEqual({ total: 1 });
    const search = await app.inject({ method: 'GET', url: `/advancedsearch.php?q=${encodeURIComponent(q)}&output=json` });
    expect(search.json().response.numFound).toBe(1);
  });

  it('total_only ignores the cursor (the total pages nothing) — a junk cursor still returns the count', async () => {
    const { app } = await harness(publicItems(5));
    const body = (
      await scrape(app, {
        q: '*:*',
        count: '100',
        total_only: 'true',
        cursor: '!!!not-a-cursor!!!',
      })
    ).json();
    expect(body).toEqual({ total: 5 });
  });
});

describe('scrape — AUTHZ (public+active only, like advancedsearch)', () => {
  // A set spanning every visibility/state. Only the 3 public+active items may ever surface.
  const mixed: Seed[] = [
    { identifier: 'pub-1', visibility: 'public' },
    { identifier: 'pub-2', visibility: 'public', owner: 'user-owner' },
    { identifier: 'pub-3', visibility: 'public', owner: 'user-other' },
    { identifier: 'unlisted-1', visibility: 'unlisted', owner: 'user-owner' },
    { identifier: 'private-1', visibility: 'private', owner: 'user-owner' },
    { identifier: 'draft-1', visibility: 'public', state: 'draft', owner: 'user-owner' },
    { identifier: 'dark-1', visibility: 'public', darkened: true, owner: 'user-owner' },
  ];
  const PUBLIC_IDS = ['pub-1', 'pub-2', 'pub-3'];

  const idsFrom = (body: { items: { identifier: string }[] }) =>
    body.items.map((d) => d.identifier).sort();

  it('anonymous: only public+active items, and total excludes the hidden ones', async () => {
    const { app } = await harness(mixed);
    const body = (await scrape(app, { q: '*:*', count: '100' })).json();
    expect(idsFrom(body)).toEqual(PUBLIC_IDS);
    expect(body.total).toBe(3);
  });

  it('a non-owner authed caller sees the same public-only set (never another user’s private/unlisted)', async () => {
    const { app } = await harness(mixed);
    const body = (await scrape(app, { q: '*:*', count: '100' }, { auth: AUTH_OTHER })).json();
    expect(idsFrom(body)).toEqual(PUBLIC_IDS);
    expect(body.total).toBe(3);
  });

  it('the OWNER sees only their PUBLIC items via scrape — not their own private/unlisted/draft/darkened', async () => {
    const { app } = await harness(mixed);
    const body = (await scrape(app, { q: '*:*', count: '100' }, { auth: AUTH_OWNER })).json();
    expect(idsFrom(body)).toEqual(PUBLIC_IDS);
    expect(body.total).toBe(3);
    // The owner-visible non-public feed is the separate auth-REQUIRED /services/my-items, not scrape.
  });

  it('a cursor cannot surface a filtered item — even one hand-crafted to point at a private id', async () => {
    const { app } = await harness([
      { identifier: 'a-pub', visibility: 'public' },
      { identifier: 'b-private', visibility: 'private', owner: 'user-owner' },
      { identifier: 'c-pub', visibility: 'public' },
      { identifier: 'd-dark', visibility: 'public', darkened: true },
      { identifier: 'e-pub', visibility: 'public' },
    ]);
    // Walk the real pages at count=100: only the 3 public items, in order.
    const page = (await scrape(app, { q: '*:*', count: '100' })).json();
    expect(page.items.map((d: { identifier: string }) => d.identifier)).toEqual([
      'a-pub',
      'c-pub',
      'e-pub',
    ]);
    expect(page.total).toBe(3);
    expect(page).not.toHaveProperty('cursor');

    // Forge a cursor pointing AT the private item 'b-private'. The next keyset page is strictly the
    // matches with identifier > 'b-private' — still public only (c-pub, e-pub); the private/darkened
    // items are never in the match set, so no cursor value can conjure them.
    const forged = encodeScrapeCursor('b-private');
    const after = (await scrape(app, { q: '*:*', count: '100', cursor: forged })).json();
    expect(after.items.map((d: { identifier: string }) => d.identifier)).toEqual([
      'c-pub',
      'e-pub',
    ]);
    expect(after.total).toBe(3);
  });
});

describe('scrape — auth transport parity with /metadata', () => {
  it('an invalid LOW credential → 403 (not a silent anonymous read)', async () => {
    const { app } = await harness(publicItems(3));
    const res = await scrape(app, { q: '*:*', count: '100' }, { auth: 'LOW AK_OWNER:WRONG' });
    expect(res.statusCode).toBe(403);
  });

  it('a malformed Authorization header reads anonymously (200)', async () => {
    const { app } = await harness(publicItems(3));
    const res = await scrape(app, { q: '*:*', count: '100' }, { auth: 'Bearer nope' });
    expect(res.statusCode).toBe(200);
  });
});

describe('scrape — query filters mirror advancedsearch', () => {
  it('mediatype + collection + uploader clauses filter the match set', async () => {
    const { app } = await harness([
      {
        identifier: 'txt-in',
        mediatype: 'texts',
        visibility: 'public',
        owner: 'user-owner',
        metadata: { title: ['T'], collection: ['lib'] },
      },
      {
        identifier: 'txt-out-coll',
        mediatype: 'texts',
        visibility: 'public',
        owner: 'user-owner',
        metadata: { title: ['T'] },
      },
      {
        identifier: 'aud-in-coll',
        mediatype: 'audio',
        visibility: 'public',
        owner: 'user-owner',
        metadata: { title: ['T'], collection: ['lib'] },
      },
      {
        identifier: 'txt-other-owner',
        mediatype: 'texts',
        visibility: 'public',
        owner: 'user-other',
        metadata: { title: ['T'], collection: ['lib'] },
      },
    ]);
    const body = (
      await scrape(app, {
        q: 'mediatype:texts AND collection:lib AND uploader:user-owner',
        count: '100',
      })
    ).json();
    expect(body.items.map((d: { identifier: string }) => d.identifier)).toEqual(['txt-in']);
    expect(body.total).toBe(1);
  });
});

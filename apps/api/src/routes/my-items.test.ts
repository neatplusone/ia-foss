import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

/**
 * `GET /services/my-items` — the AUTHED "list my uploads" feed (the owner-only complement to the
 * public-only `/advancedsearch.php`, D16′). The security contract under test:
 *   1. It returns ONLY the caller's own items (scoped by the VERIFIED keypair's userId), across every
 *      visibility (public/unlisted/private) and state (draft/active/darked), darkened included — so
 *      the owner's own profile grid can surface items public search omits.
 *   2. One user can NEVER enumerate another user's items (no request field selects the owner), and a
 *      null-owner (legacy) item belongs to nobody, so it is never listed.
 *   3. Auth is REQUIRED: no/malformed credential → 401; an invalid credential → 403.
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

const AUTH_A = 'LOW AK_A:SK_A';
const AUTH_B = 'LOW AK_B:SK_B';
const AUTH_ADMIN = 'LOW AK_ADMIN:SK_ADMIN';

const roots: string[] = [];

interface OwnedDoc {
  identifier: string;
  title: string;
  mediatype: string;
  visibility: string;
  state: string;
  darkened: boolean;
  views: number;
  favorites: number;
  downloads?: number;
}

async function harness(): Promise<{ app: FastifyInstance; repo: InMemoryItemRepository }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-my-items-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey('AK_A', 'SK_A', { userId: 'user-A', role: 'uploader', scopes: ['upload'] });
  verifier.addKey('AK_B', 'SK_B', { userId: 'user-B', role: 'uploader', scopes: ['upload'] });
  // An admin keypair: admins get no special treatment here — my-items is OWN-items only.
  verifier.addKey('AK_ADMIN', 'SK_ADMIN', { userId: 'user-admin', role: 'admin', scopes: ['upload'] });

  // A's items span every visibility + state. createdAt is pinned so newest-first is deterministic.
  const mk = async (
    identifier: string,
    opts: {
      owner?: string;
      visibility?: 'public' | 'unlisted' | 'private';
      state?: 'draft' | 'active' | 'darked';
      darkened?: boolean;
      createdAt?: Date;
      metadata?: Record<string, string[]>;
    },
  ): Promise<void> => {
    const item = await repo.ensureItem({
      identifier,
      mediatype: 'texts',
      visibility: opts.visibility ?? 'public',
      ...(opts.owner ? { createdById: opts.owner } : {}),
      metadata: { title: [`Title ${identifier}`], ...(opts.metadata ?? {}) },
      createIfAbsent: true,
    });
    if (opts.state) item!.state = opts.state;
    if (opts.createdAt) item!.createdAt = opts.createdAt;
    if (opts.darkened) repo.setDarkenedAt(identifier, new Date('2026-01-01T00:00:00Z'));
  };

  await mk('a-pub', {
    owner: 'user-A',
    visibility: 'public',
    createdAt: new Date('2026-01-05T00:00:00Z'),
    // Facet metadata so the owner grid's Filters rail has data to group by (archive.org parity).
    metadata: {
      subject: ['demo', 'parity'],
      creator: ['IA-FOSS Demo'],
      collection: ['texts'],
      language: ['eng'],
      date: ['1998-05-01'],
    },
  });
  await mk('a-unl', { owner: 'user-A', visibility: 'unlisted', createdAt: new Date('2026-01-04T00:00:00Z') });
  await mk('a-priv', { owner: 'user-A', visibility: 'private', createdAt: new Date('2026-01-03T00:00:00Z') });
  await mk('a-draft', { owner: 'user-A', visibility: 'public', state: 'draft', createdAt: new Date('2026-01-02T00:00:00Z') });
  await mk('a-dark', { owner: 'user-A', visibility: 'public', darkened: true, createdAt: new Date('2026-01-01T00:00:00Z') });
  // B's own item, and a null-owner legacy item: neither must ever appear in A's feed.
  await mk('b-pub', { owner: 'user-B', visibility: 'public' });
  await mk('legacy', { visibility: 'private' }); // no createdById

  const app = buildServer(loadConfig(baseEnv), { blobStore, repo, keypairVerifier: verifier });
  return { app, repo };
}

let app: FastifyInstance;

beforeEach(async () => {
  ({ app } = await harness());
});

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

const myItems = (auth?: string) =>
  app.inject({
    method: 'GET',
    url: '/services/my-items',
    headers: auth ? { authorization: auth } : {},
  });

describe('GET /services/my-items — owner-scoped listing', () => {
  it('returns ONLY the caller’s own items, across every visibility and state', async () => {
    const res = await myItems(AUTH_A);
    expect(res.statusCode).toBe(200);
    const items = res.json().items as OwnedDoc[];
    const ids = items.map((d) => d.identifier).sort();
    // A's five items — never B's item, never the null-owner legacy item.
    expect(ids).toEqual(['a-dark', 'a-draft', 'a-priv', 'a-pub', 'a-unl']);
    expect(ids).not.toContain('b-pub');
    expect(ids).not.toContain('legacy');
  });

  it('carries the owner-only visibility / state / darkened fields per item', async () => {
    const items = (await myItems(AUTH_A)).json().items as OwnedDoc[];
    const by = new Map(items.map((d) => [d.identifier, d]));
    expect(by.get('a-pub')).toMatchObject({ visibility: 'public', state: 'active', darkened: false });
    expect(by.get('a-unl')).toMatchObject({ visibility: 'unlisted', state: 'active', darkened: false });
    expect(by.get('a-priv')).toMatchObject({ visibility: 'private', state: 'active', darkened: false });
    expect(by.get('a-draft')).toMatchObject({ visibility: 'public', state: 'draft', darkened: false });
    expect(by.get('a-dark')).toMatchObject({ visibility: 'public', darkened: true });
    // Titles + engagement counts ride along like a search doc.
    expect(by.get('a-pub')!.title).toBe('Title a-pub');
    expect(by.get('a-pub')).toMatchObject({ views: 0, favorites: 0, downloads: 0 });
  });

  it('carries the optional facet fields (subject/creator/collection/language/year) for the owner grid', async () => {
    const items = (await myItems(AUTH_A)).json().items as Record<string, unknown>[];
    const aPub = items.find((d) => d.identifier === 'a-pub')!;
    expect(aPub.subject).toEqual(['demo', 'parity']);
    expect(aPub.creator).toEqual(['IA-FOSS Demo']);
    expect(aPub.collection).toEqual(['texts']);
    expect(aPub.language).toEqual(['eng']);
    expect(aPub.year).toBe(1998); // derived from `date`
    // An item without facet metadata omits the keys entirely (so the client hides empty facets).
    const aPriv = items.find((d) => d.identifier === 'a-priv')!;
    expect(aPriv).not.toHaveProperty('subject');
    expect(aPriv).not.toHaveProperty('year');
  });

  it('carries the archived date (addeddate) for the owner grid list/compact views', async () => {
    const items = (await myItems(AUTH_A)).json().items as Record<string, unknown>[];
    // a-pub has no addeddate/publicdate metadata → addeddate falls back to the pinned creation time.
    const aPub = items.find((d) => d.identifier === 'a-pub')!;
    expect(aPub.addeddate).toBe('2026-01-05T00:00:00.000Z');
    // Every owned item carries an addeddate (the creation time is always available).
    const aPriv = items.find((d) => d.identifier === 'a-priv')!;
    expect(aPriv.addeddate).toBe('2026-01-03T00:00:00.000Z');
  });

  it('orders newest-first (addeddate desc)', async () => {
    const items = (await myItems(AUTH_A)).json().items as OwnedDoc[];
    expect(items.map((d) => d.identifier)).toEqual([
      'a-pub',
      'a-unl',
      'a-priv',
      'a-draft',
      'a-dark',
    ]);
  });

  it('a DIFFERENT user sees only their own items — never A’s', async () => {
    const items = (await myItems(AUTH_B)).json().items as OwnedDoc[];
    expect(items.map((d) => d.identifier)).toEqual(['b-pub']);
  });

  it('an admin is NOT privileged here — my-items is own-items only (admin owns none)', async () => {
    const items = (await myItems(AUTH_ADMIN)).json().items as OwnedDoc[];
    expect(items).toEqual([]);
  });
});

describe('GET /services/my-items — auth required', () => {
  it('no Authorization header → 401 (never a listing)', async () => {
    const res = await myItems();
    expect(res.statusCode).toBe(401);
    expect(res.json()).not.toHaveProperty('items');
  });

  it('a malformed Authorization header → 401 (treated as anonymous)', async () => {
    const res = await myItems('Bearer nope');
    expect(res.statusCode).toBe(401);
  });

  it('an invalid LOW credential → 403 (rejected)', async () => {
    const res = await myItems('LOW AK_A:WRONG');
    expect(res.statusCode).toBe(403);
  });

  it('an unknown access key → 403', async () => {
    const res = await myItems('LOW AK_GHOST:SK_GHOST');
    expect(res.statusCode).toBe(403);
  });
});

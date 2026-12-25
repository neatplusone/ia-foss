import { Readable } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadConfig, signDownloadToken, signLockedFileToken } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

/**
 * PRIVATE-READ AUTHORIZATION on every ITEMS read path (slice e — the user's read-access model):
 *   - public   → readable by anyone.
 *   - unlisted → readable by anyone with the direct identifier (NOT auth-gated), but EXCLUDED from
 *     search/browse.
 *   - private  → readable ONLY by its OWNER (`createdById`) or a privileged role (admin/moderator);
 *     everyone else — anonymous OR a DIFFERENT valid keypair — gets the normal non-disclosing response
 *     (download/ias3 404-or-AccessDenied, metadata `{}`, compress 404). This is the fix for the
 *     bug where ANY valid keypair could read ANYONE's private item.
 *
 * Also covers the authed-private-451 darken wiring (slice g's deferred case): public/unlisted darkened
 * → 451 to everyone; private darkened → 451 to the OWNER/privileged, non-disclosing to everyone else.
 *
 * In-memory doubles (no DB): owner identity + role come from the injected verifier.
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
  // /compress is an operator toggle (default off); enable it so the ZIP read path is reachable.
  IA_ENABLE_ZIP_DOWNLOAD: 'true',
};

// Actors: owner (A), a different ordinary user (B), an admin, a moderator, and anonymous (no header).
const AUTH_A = 'LOW AK_A:SK_A';
const AUTH_B = 'LOW AK_B:SK_B';
const AUTH_ADMIN = 'LOW AK_ADMIN:SK_ADMIN';
const AUTH_MOD = 'LOW AK_MOD:SK_MOD';

const roots: string[] = [];
const payload = Buffer.from('private-read bytes — shared sealed blob for every seeded file');

interface Sealed {
  sha256: string;
  md5: string;
  sha1: string;
  size: number;
}

interface Harness {
  app: FastifyInstance;
  repo: InMemoryItemRepository;
  sealed: Sealed;
}

async function harness(): Promise<Harness> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-private-read-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey('AK_A', 'SK_A', { userId: 'user-A', role: 'uploader', scopes: ['upload'] });
  verifier.addKey('AK_B', 'SK_B', { userId: 'user-B', role: 'uploader', scopes: ['upload'] });
  verifier.addKey('AK_ADMIN', 'SK_ADMIN', { userId: 'user-admin', role: 'admin', scopes: ['upload'] });
  verifier.addKey('AK_MOD', 'SK_MOD', { userId: 'user-mod', role: 'moderator', scopes: ['upload'] });

  // One sealed blob, shared by every file so downloads actually serve bytes.
  const sealed = await blobStore.put(Readable.from(payload));
  const addFile = (identifier: string, filename = 'file.bin') =>
    repo.putFileRevision({
      identifier,
      filename,
      source: 'original',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
    });

  // PRIVATE, owned by A.
  await repo.ensureItem({
    identifier: 'priv',
    mediatype: 'data',
    visibility: 'private',
    createdById: 'user-A',
    metadata: { title: ['Top Secret'] },
    createIfAbsent: true,
  });
  await addFile('priv');

  // UNLISTED (owned by A) — readable by link, excluded from search.
  await repo.ensureItem({
    identifier: 'unl',
    mediatype: 'data',
    visibility: 'unlisted',
    createdById: 'user-A',
    metadata: { title: ['Unlisted Thing'] },
    createIfAbsent: true,
  });
  await addFile('unl');

  // PUBLIC.
  await repo.ensureItem({
    identifier: 'pub',
    mediatype: 'data',
    visibility: 'public',
    createdById: 'user-A',
    metadata: { title: ['Public Thing'] },
    createIfAbsent: true,
  });
  await addFile('pub');

  // NULL-OWNER PRIVATE (legacy/seeded; no createdById).
  await repo.ensureItem({
    identifier: 'priv-legacy',
    mediatype: 'data',
    visibility: 'private',
    metadata: { title: ['Legacy Secret'] },
    createIfAbsent: true,
  });
  await addFile('priv-legacy');

  const app = buildServer(loadConfig(baseEnv), { blobStore, repo, keypairVerifier: verifier });
  return { app, repo, sealed };
}

let app: FastifyInstance;
let repo: InMemoryItemRepository;
let sealed: Sealed;

beforeEach(async () => {
  ({ app, repo, sealed } = await harness());
});

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

function hdr(auth?: string): Record<string, string> {
  return auth ? { authorization: auth } : {};
}

const download = (id: string, auth?: string) =>
  app.inject({ method: 'GET', url: `/download/${id}/file.bin`, headers: hdr(auth) });
const metadata = (id: string, auth?: string) =>
  app.inject({ method: 'GET', url: `/metadata/${id}`, headers: hdr(auth) });
const ias3Get = (id: string, auth?: string) =>
  app.inject({ method: 'GET', url: `/${id}/file.bin`, headers: hdr(auth) });
const compress = (id: string, auth?: string) =>
  app.inject({ method: 'GET', url: `/compress/${id}`, headers: hdr(auth) });

async function searchIdentifiers(): Promise<string[]> {
  const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*&rows=100' });
  const body = res.json() as { response: { docs: { identifier: string }[] } };
  return body.response.docs.map((d) => d.identifier);
}

describe('PRIVATE item — owner & privileged read; anonymous & other-key refused', () => {
  it('/download: owner 200, admin 200, moderator 200; other-key 404, anon 404', async () => {
    expect((await download('priv', AUTH_A)).statusCode).toBe(200);
    expect((await download('priv', AUTH_ADMIN)).statusCode).toBe(200);
    expect((await download('priv', AUTH_MOD)).statusCode).toBe(200);
    // The core bug: a DIFFERENT valid keypair must NOT read another user's private item.
    expect((await download('priv', AUTH_B)).statusCode).toBe(404);
    expect((await download('priv')).statusCode).toBe(404);
  });

  it('/download: an owner read serves the real bytes', async () => {
    const res = await download('priv', AUTH_A);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(payload)).toBe(true);
  });

  it('ias3 GET: owner 200, admin 200; other-key & anon get 404 NoSuchBucket (absent-indistinguishable)', async () => {
    expect((await ias3Get('priv', AUTH_A)).statusCode).toBe(200);
    expect((await ias3Get('priv', AUTH_ADMIN)).statusCode).toBe(200);
    // NOT 403 AccessDenied (which would be an exists-but-private vs absent oracle) — the
    // SAME NoSuchBucket 404 an absent identifier gives.
    const other = await ias3Get('priv', AUTH_B);
    expect(other.statusCode).toBe(404);
    expect(other.body).toContain('<Code>NoSuchBucket</Code>');
    const anon = await ias3Get('priv');
    expect(anon.statusCode).toBe(404);
    expect(anon.body).toContain('<Code>NoSuchBucket</Code>');
  });

  it('ias3 GET: a private item is indistinguishable from an absent identifier (anon + other key)', async () => {
    // Line-330 construction for an absent identifier: NoSuchBucket 404 with Resource = the requested
    // identifier path. The private-item refusal MUST use the identical construction, so probing `/priv`
    // cannot reveal whether it exists-but-private or is absent (the Resource echoes only what you asked
    // for, which you already know, not whether it exists).
    const absent = await ias3Get('totally-absent');
    expect(absent.statusCode).toBe(404);
    expect(absent.body).toContain('<Code>NoSuchBucket</Code>');
    expect(absent.body).toContain('<Resource>/totally-absent</Resource>');

    for (const res of [await ias3Get('priv'), await ias3Get('priv', AUTH_B)]) {
      expect(res.statusCode).toBe(absent.statusCode); // same 404
      expect(res.body).toContain('<Code>NoSuchBucket</Code>'); // same code
      expect(res.body).toContain('<Resource>/priv</Resource>'); // resource = requested id, like absent
      // No AccessDenied / NoSuchKey anywhere — nothing distinguishes it from a missing bucket.
      expect(res.body).not.toContain('AccessDenied');
      expect(res.body).not.toContain('NoSuchKey');
    }
  });

  it('GET /metadata: serializes ONLY for owner/privileged; other-key & anon get empty {}', async () => {
    const ownerBody = (await metadata('priv', AUTH_A)).json() as Record<string, unknown>;
    expect(ownerBody.metadata).toBeTruthy();
    expect((ownerBody.metadata as Record<string, unknown>).title).toBe('Top Secret');

    expect((await metadata('priv', AUTH_ADMIN)).json()).toHaveProperty('metadata');
    expect((await metadata('priv', AUTH_MOD)).json()).toHaveProperty('metadata');

    // Other valid key + anonymous → the IDENTICAL empty-object body an absent item gives (no leak).
    const other = await metadata('priv', AUTH_B);
    expect(other.statusCode).toBe(200);
    expect(other.json()).toEqual({});
    const anon = await metadata('priv');
    expect(anon.statusCode).toBe(200);
    expect(anon.json()).toEqual({});
  });

  it('/compress: owner 200 ZIP, admin 200; other-key 404, anon 404', async () => {
    const owner = await compress('priv', AUTH_A);
    expect(owner.statusCode).toBe(200);
    expect(owner.headers['content-type']).toBe('application/zip');
    expect((await compress('priv', AUTH_ADMIN)).statusCode).toBe(200);
    expect((await compress('priv', AUTH_B)).statusCode).toBe(404);
    expect((await compress('priv')).statusCode).toBe(404);
  });
});

describe('NULL-owner PRIVATE item — privileged only', () => {
  it('/download: admin 200, moderator 200; owner-less other key 404, anon 404', async () => {
    expect((await download('priv-legacy', AUTH_ADMIN)).statusCode).toBe(200);
    expect((await download('priv-legacy', AUTH_MOD)).statusCode).toBe(200);
    expect((await download('priv-legacy', AUTH_B)).statusCode).toBe(404);
    expect((await download('priv-legacy', AUTH_A)).statusCode).toBe(404); // not the owner — nobody is
    expect((await download('priv-legacy')).statusCode).toBe(404);
  });

  it('ias3 GET: admin 200; ordinary key 404 NoSuchBucket (absent-indistinguishable)', async () => {
    expect((await ias3Get('priv-legacy', AUTH_ADMIN)).statusCode).toBe(200);
    const ordinary = await ias3Get('priv-legacy', AUTH_A);
    expect(ordinary.statusCode).toBe(404);
    expect(ordinary.body).toContain('<Code>NoSuchBucket</Code>');
  });

  it('GET /metadata: serializes for admin; {} for an ordinary key', async () => {
    expect((await metadata('priv-legacy', AUTH_ADMIN)).json()).toHaveProperty('metadata');
    expect((await metadata('priv-legacy', AUTH_A)).json()).toEqual({});
  });
});

describe('UNLISTED item — direct read open to anyone, absent from search', () => {
  it('/download: a no-key direct read serves 200', async () => {
    const res = await download('unl');
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(payload)).toBe(true);
  });

  it('GET /metadata: a no-key direct read serializes the full body', async () => {
    const res = await metadata('unl');
    expect(res.statusCode).toBe(200);
    expect((res.json().metadata as Record<string, unknown>).title).toBe('Unlisted Thing');
  });

  it('ias3 GET and /compress: no-key direct reads serve 200', async () => {
    expect((await ias3Get('unl')).statusCode).toBe(200);
    expect((await compress('unl')).statusCode).toBe(200);
  });

  it('is EXCLUDED from /advancedsearch.php (public shows, unlisted & private do not)', async () => {
    const ids = await searchIdentifiers();
    expect(ids).toContain('pub');
    expect(ids).not.toContain('unl');
    expect(ids).not.toContain('priv');
    expect(ids).not.toContain('priv-legacy');
  });
});

describe('authed-private-451 darken wiring (slice g deferred case)', () => {
  it('PRIVATE darkened: owner & privileged get 451; other-key & anon get the non-disclosing response', async () => {
    expect(repo.setDarkenedAt('priv', new Date())).toBe(true);

    // OWNER / privileged are authorized to read it → they see the legal tombstone (451).
    expect((await download('priv', AUTH_A)).statusCode).toBe(451);
    expect((await download('priv', AUTH_ADMIN)).statusCode).toBe(451);
    expect((await metadata('priv', AUTH_A)).statusCode).toBe(451);
    expect((await ias3Get('priv', AUTH_A)).statusCode).toBe(451);
    expect((await compress('priv', AUTH_A)).statusCode).toBe(451);

    // Everyone else gets EXACTLY the normal private non-disclosing response — no 451 existence leak.
    expect((await download('priv', AUTH_B)).statusCode).toBe(404);
    expect((await download('priv')).statusCode).toBe(404);
    expect((await metadata('priv', AUTH_B)).json()).toEqual({});
    expect((await metadata('priv')).json()).toEqual({});
    const anonIas3 = await ias3Get('priv');
    expect(anonIas3.statusCode).toBe(404);
    expect(anonIas3.body).toContain('<Code>NoSuchBucket</Code>');
    const otherIas3 = await ias3Get('priv', AUTH_B);
    expect(otherIas3.statusCode).toBe(404);
    expect(otherIas3.body).toContain('<Code>NoSuchBucket</Code>');
    expect((await compress('priv', AUTH_B)).statusCode).toBe(404);
    expect((await compress('priv')).statusCode).toBe(404);
  });

  it('PUBLIC darkened: 451 to EVERYONE (anon, other key, owner)', async () => {
    expect(repo.setDarkenedAt('pub', new Date())).toBe(true);
    expect((await download('pub')).statusCode).toBe(451);
    expect((await download('pub', AUTH_B)).statusCode).toBe(451);
    expect((await download('pub', AUTH_A)).statusCode).toBe(451);
    expect((await metadata('pub')).statusCode).toBe(451);
    expect((await ias3Get('pub')).statusCode).toBe(451);
    expect((await compress('pub')).statusCode).toBe(451);
  });

  it('UNLISTED darkened: 451 to everyone with the link (public-facing tombstone)', async () => {
    expect(repo.setDarkenedAt('unl', new Date())).toBe(true);
    expect((await download('unl')).statusCode).toBe(451);
    expect((await metadata('unl')).statusCode).toBe(451);
    expect((await ias3Get('unl')).statusCode).toBe(451);
    expect((await compress('unl')).statusCode).toBe(451);
  });
});

describe('non-active (draft) item — non-disclosing on every read path', () => {
  // A non-active item (state!=='active', not darkened) must behave like an absent/private item on ALL
  // read paths — NOT serve its bytes. /metadata + /compress already gated state; this proves /download
  // and ias3 GET now match (previously they served a draft item's bytes). The gate is principal-
  // INDEPENDENT (parity with /metadata + /compress): even the OWNER sees the non-disclosing response.
  async function makeDraftPublic(auth?: string) {
    // `pub` is public+active with a real file; flip it to draft (keep the real blob so, if the gate
    // FAILED, download would serve 200 / 'file found' instead of the non-disclosing 404 we assert).
    (await repo.getItem('pub'))!.state = 'draft';
    return { auth };
  }

  it('/download: a draft public item is a non-disclosing 404 (item not found), owner included', async () => {
    await makeDraftPublic();
    for (const a of [undefined, AUTH_A, AUTH_ADMIN]) {
      const res = await download('pub', a);
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toContain('item not found'); // the absent/item gate, not 'file not found'
    }
  });

  it('ias3 GET: a draft public item is NoSuchBucket 404 (absent-indistinguishable), owner included', async () => {
    await makeDraftPublic();
    for (const a of [undefined, AUTH_A, AUTH_ADMIN]) {
      const res = await ias3Get('pub', a);
      expect(res.statusCode).toBe(404);
      expect(res.body).toContain('<Code>NoSuchBucket</Code>');
    }
  });

  it('/metadata GET and /compress: a draft public item stays non-disclosing ({} / 404)', async () => {
    await makeDraftPublic();
    expect((await metadata('pub')).json()).toEqual({});
    expect((await metadata('pub', AUTH_A)).json()).toEqual({});
    expect((await compress('pub')).statusCode).toBe(404);
    expect((await compress('pub', AUTH_A)).statusCode).toBe(404);
  });
});

describe('access-restricted login-gate on ias3 GET — close the bypass', () => {
  // An access-restricted item is PUBLIC but its bytes need a signed-in user. /download + /compress
  // enforced this; ias3 GET previously did NOT, letting an anonymous S3-surface fetch bypass the gate.
  const SECRET = baseEnv.IA_AUTH_SECRET;
  const nowSec = (): number => Math.floor(Date.now() / 1000);

  async function seedRestricted() {
    await repo.ensureItem({
      identifier: 'locked',
      mediatype: 'data',
      visibility: 'public',
      createdById: 'user-A',
      metadata: { 'access-restricted-item': ['true'], title: ['Login Gated'] },
      createIfAbsent: true,
    });
    await repo.putFileRevision({
      identifier: 'locked',
      filename: 'file.bin',
      source: 'original',
      sha256: sealed.sha256, // the harness's real sealed blob — bytes exist so a passed gate serves 200
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
    });
  }

  it('anonymous ias3 GET of a login-gated item is REFUSED (403 AccessDenied, no bytes)', async () => {
    await seedRestricted();
    const res = await ias3Get('locked');
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Code>AccessDenied</Code>');
    expect(res.rawPayload.equals(payload)).toBe(false);
  });

  it('ias3 GET with a valid scoped download token serves the bytes', async () => {
    await seedRestricted();
    const token = signDownloadToken(
      { identifier: 'locked', filename: 'file.bin', exp: nowSec() + 3600 },
      SECRET,
    );
    const res = await app.inject({
      method: 'GET',
      url: `/locked/file.bin?token=${encodeURIComponent(token)}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(payload)).toBe(true);
  });

  it('ias3 GET with an authenticated principal (any valid LOW key) serves the bytes', async () => {
    await seedRestricted();
    // Even a NON-owner authenticated key satisfies the login-gate (the item is public; this is the
    // sign-in requirement, not private-read authz — mirrors /download).
    const res = await ias3Get('locked', AUTH_B);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(payload)).toBe(true);
  });

  it('ias3 GET rejects an expired / wrong-file token (403)', async () => {
    await seedRestricted();
    const expired = signDownloadToken(
      { identifier: 'locked', filename: 'file.bin', exp: nowSec() - 1 },
      SECRET,
    );
    expect(
      (await app.inject({ method: 'GET', url: `/locked/file.bin?token=${encodeURIComponent(expired)}` }))
        .statusCode,
    ).toBe(403);
    const wrongFile = signDownloadToken(
      { identifier: 'locked', filename: 'other.bin', exp: nowSec() + 3600 },
      SECRET,
    );
    expect(
      (await app.inject({ method: 'GET', url: `/locked/file.bin?token=${encodeURIComponent(wrongFile)}` }))
        .statusCode,
    ).toBe(403);
  });
});

describe('per-file locks (locked-file metadata; archive.org "files marked with lock")', () => {
  const SECRET = baseEnv.IA_AUTH_SECRET;
  const exp = (): number => Math.floor(Date.now() / 1000) + 3600;

  async function seed(extra: Record<string, string[]> = {}, createdById: string | null = 'user-A') {
    await repo.ensureItem({
      identifier: 'lk',
      mediatype: 'data',
      visibility: 'public',
      createdById,
      metadata: { 'locked-file': ['secret.bin'], title: ['Locks'], ...extra },
      createIfAbsent: true,
    });
    for (const filename of ['open.bin', 'secret.bin']) {
      await repo.putFileRevision({
        identifier: 'lk',
        filename,
        source: 'original',
        sha256: sealed.sha256,
        md5: sealed.md5,
        sha1: sealed.sha1,
        size: BigInt(sealed.size),
      });
    }
  }
  const dl = (file: string, auth?: string, token?: string) =>
    app.inject({
      method: 'GET',
      url: `/download/lk/${file}${token ? `?token=${encodeURIComponent(token)}` : ''}`,
      headers: hdr(auth),
    });
  const s3 = (file: string, auth?: string, token?: string) =>
    app.inject({
      method: 'GET',
      url: `/lk/${file}${token ? `?token=${encodeURIComponent(token)}` : ''}`,
      headers: hdr(auth),
    });

  it('the unlocked file of the same item is unaffected', async () => {
    await seed();
    expect((await dl('open.bin')).statusCode).toBe(200);
    expect((await s3('open.bin')).statusCode).toBe(200);
  });

  it('a locked file is 403 for anonymous AND for another signed-in keypair, on both surfaces', async () => {
    await seed();
    for (const auth of [undefined, AUTH_B]) {
      const a = await dl('secret.bin', auth);
      expect(a.statusCode).toBe(403);
      expect(a.rawPayload.equals(payload)).toBe(false);
      const b = await s3('secret.bin', auth);
      expect(b.statusCode).toBe(403);
      expect(b.rawPayload.equals(payload)).toBe(false);
    }
    // HEAD must not leak either.
    expect(
      (await app.inject({ method: 'HEAD', url: '/download/lk/secret.bin' })).statusCode,
    ).toBe(403);
  });

  it('the owner and privileged roles read it with their own keypair', async () => {
    await seed();
    for (const auth of [AUTH_A, AUTH_ADMIN, AUTH_MOD]) {
      expect((await dl('secret.bin', auth)).statusCode).toBe(200);
      expect((await s3('secret.bin', auth)).statusCode).toBe(200);
    }
  });

  it('only a locked-scope token for exactly this file opens it; the ordinary file token does not', async () => {
    await seed({ 'access-restricted-item': ['true'] });
    const bound = { identifier: 'lk', filename: 'secret.bin', exp: exp() };
    const good = signLockedFileToken(bound, SECRET);
    expect((await dl('secret.bin', undefined, good)).statusCode).toBe(200);
    expect((await s3('secret.bin', undefined, good)).statusCode).toBe(200);
    // The token every signed-in viewer of a login-gated item gets:
    const ordinary = signDownloadToken(bound, SECRET);
    expect((await dl('secret.bin', undefined, ordinary)).statusCode).toBe(403);
    expect((await s3('secret.bin', undefined, ordinary)).statusCode).toBe(403);
    // …which still opens the unlocked file, while a locked token does not double as a file token.
    const openTok = signDownloadToken({ ...bound, filename: 'open.bin' }, SECRET);
    expect((await dl('open.bin', undefined, openTok)).statusCode).toBe(200);
    const otherFile = signLockedFileToken({ ...bound, filename: 'open.bin' }, SECRET);
    expect((await dl('secret.bin', undefined, otherFile)).statusCode).toBe(403);
    expect((await dl('open.bin', undefined, otherFile)).statusCode).toBe(403);
    const expired = signLockedFileToken({ ...bound, exp: 1 }, SECRET);
    expect((await dl('secret.bin', undefined, expired)).statusCode).toBe(403);
  });

  it('an ownerless item: locked files open for privileged roles only, never for "any keypair"', async () => {
    await seed({}, null);
    expect((await dl('secret.bin', AUTH_A)).statusCode).toBe(403);
    expect((await dl('secret.bin', AUTH_ADMIN)).statusCode).toBe(200);
  });

  it('a private item stays a non-disclosing 404 (the lock never turns it into a 403)', async () => {
    await repo.ensureItem({
      identifier: 'lk',
      mediatype: 'data',
      visibility: 'private',
      createdById: 'user-A',
      metadata: { 'locked-file': ['secret.bin'] },
      createIfAbsent: true,
    });
    expect((await dl('secret.bin', AUTH_B)).statusCode).toBe(404);
    expect((await dl('secret.bin')).statusCode).toBe(404);
  });
});

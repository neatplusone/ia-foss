import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadConfig } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

/**
 * ias3 item-visibility transport + persistence (addendum §SESSION-03), in-memory (no DB). Proves
 * the wire contract: visibility rides the dedicated `x-archive-visibility` header, maps to the
 * `visibility` COLUMN (never a metadata row), defaults to public on create, is owner/admin-gated
 * on an existing item, is left untouched by a plain file PUT, and rejects a bogus enum value with
 * no partial write. The DB-verified analogs (column + ownership in Postgres) live in
 * `ias3-visibility.db.test.ts`.
 */

const testEnv = {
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

const AUTH_A = 'LOW AK_A:SK_A'; // owner of the seeded items
const AUTH_B = 'LOW AK_B:SK_B'; // a different, non-admin user
const AUTH_ADMIN = 'LOW AK_ADMIN:SK_ADMIN';

const roots: string[] = [];

async function harness(): Promise<{ app: FastifyInstance; repo: InMemoryItemRepository }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-vis-test-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey('AK_A', 'SK_A', { userId: 'user-A', role: 'uploader', scopes: ['upload'] });
  verifier.addKey('AK_B', 'SK_B', { userId: 'user-B', role: 'uploader', scopes: ['upload'] });
  verifier.addKey('AK_ADMIN', 'SK_ADMIN', { userId: 'user-admin', role: 'admin', scopes: ['upload'] });
  const app = buildServer(loadConfig(testEnv), { blobStore, repo, keypairVerifier: verifier });
  return { app, repo };
}

let app: FastifyInstance;
let repo: InMemoryItemRepository;

beforeEach(async () => {
  const h = await harness();
  app = h.app;
  repo = h.repo;
  // A public item owned by user-A, with a file so overwrite-PUTs have a target.
  await repo.ensureItem({
    identifier: 'a-pub',
    mediatype: 'texts',
    visibility: 'public',
    createdById: 'user-A',
    metadata: { title: ['Owned by A'] },
    createIfAbsent: true,
  });
  await repo.putFileRevision({
    identifier: 'a-pub',
    filename: 'existing.txt',
    sha256: 'sha256-a-pub',
    md5: 'md5-a-pub',
    sha1: 'sha1-a-pub',
    size: 3n,
  });
});

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

function putFile(id: string, filename: string, auth: string, extraHeaders: Record<string, string> = {}) {
  return app.inject({
    method: 'PUT',
    url: `/${id}/${filename}`,
    headers: { authorization: auth, 'content-type': 'application/octet-stream', ...extraHeaders },
    payload: 'bytes',
  });
}

function makeBucket(id: string, auth: string, extraHeaders: Record<string, string> = {}) {
  return app.inject({ method: 'PUT', url: `/${id}`, headers: { authorization: auth, ...extraHeaders } });
}

describe('create transports visibility via x-archive-visibility → the column, not metadata', () => {
  it('file PUT with x-archive-visibility: private creates a private, owned item (not a metadata row)', async () => {
    const res = await putFile('fresh-priv', 'doc.txt', AUTH_A, {
      'x-archive-auto-make-bucket': '1',
      'x-archive-visibility': 'private',
    });
    expect(res.statusCode).toBe(200);
    const item = await repo.getItem('fresh-priv');
    expect(item!.visibility).toBe('private');
    expect(item!.createdById).toBe('user-A'); // owned in the same create (§SESSION-01)
    expect(item!.metadata.visibility).toBeUndefined(); // never a metadata key
  });

  it('make-bucket with x-archive-visibility: unlisted creates an unlisted item', async () => {
    const res = await makeBucket('fresh-unl', AUTH_A, { 'x-archive-visibility': 'unlisted' });
    expect(res.statusCode).toBe(200);
    expect((await repo.getItem('fresh-unl'))!.visibility).toBe('unlisted');
  });

  it('create with NO visibility header defaults to public', async () => {
    const res = await putFile('fresh-default', 'doc.txt', AUTH_A, { 'x-archive-auto-make-bucket': '1' });
    expect(res.statusCode).toBe(200);
    expect((await repo.getItem('fresh-default'))!.visibility).toBe('public');
  });

  it('a stray x-archive-meta00-visibility does NOT become a metadata row and does NOT set the column', async () => {
    const res = await putFile('fresh-pollute', 'doc.txt', AUTH_A, {
      'x-archive-auto-make-bucket': '1',
      'x-archive-meta00-visibility': 'private',
    });
    expect(res.statusCode).toBe(200);
    const item = await repo.getItem('fresh-pollute');
    expect(item!.metadata.visibility).toBeUndefined(); // stripped — not persisted as metadata
    expect(item!.visibility).toBe('public'); // the dedicated header is the only column setter
  });
});

describe('visibility change on an existing item is owner/admin-gated', () => {
  it('the owner changes public → private (make-bucket PUT), persisted to the column', async () => {
    const res = await makeBucket('a-pub', AUTH_A, { 'x-archive-visibility': 'private' });
    expect(res.statusCode).toBe(200);
    expect((await repo.getItem('a-pub'))!.visibility).toBe('private');
  });

  it('an admin can change another user\'s item visibility', async () => {
    const res = await makeBucket('a-pub', AUTH_ADMIN, { 'x-archive-visibility': 'unlisted' });
    expect(res.statusCode).toBe(200);
    expect((await repo.getItem('a-pub'))!.visibility).toBe('unlisted');
  });

  it('a different non-admin user is DENIED (AccessDenied) and visibility is unchanged', async () => {
    const res = await makeBucket('a-pub', AUTH_B, { 'x-archive-visibility': 'private' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Code>AccessDenied</Code>');
    expect((await repo.getItem('a-pub'))!.visibility).toBe('public'); // untouched
  });

  it('a non-owner visibility change via a file PUT is DENIED, no blob written, visibility unchanged', async () => {
    const res = await putFile('a-pub', 'intrusion.txt', AUTH_B, { 'x-archive-visibility': 'private' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Code>AccessDenied</Code>');
    const item = await repo.getItem('a-pub');
    expect(item!.visibility).toBe('public');
    expect(item!.files.has('intrusion.txt')).toBe(false);
  });

  it('a plain file PUT by the owner (no visibility header) leaves visibility unchanged', async () => {
    // First make the item private, then overwrite a file WITHOUT the header.
    await makeBucket('a-pub', AUTH_A, { 'x-archive-visibility': 'private' });
    const res = await putFile('a-pub', 'existing.txt', AUTH_A);
    expect(res.statusCode).toBe(200);
    expect((await repo.getItem('a-pub'))!.visibility).toBe('private'); // not reset to public
  });
});

describe('enum validation — a bogus value is rejected with no partial write', () => {
  it('rejects a bogus visibility on create (400 InvalidArgument) and creates nothing', async () => {
    const res = await putFile('bad-vis', 'doc.txt', AUTH_A, {
      'x-archive-auto-make-bucket': '1',
      'x-archive-visibility': 'secret',
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('<Code>InvalidArgument</Code>');
    expect(await repo.getItem('bad-vis')).toBeNull(); // no partial write
  });

  it('rejects a bogus visibility on an existing-item change and leaves visibility unchanged', async () => {
    const res = await makeBucket('a-pub', AUTH_A, { 'x-archive-visibility': 'friends-only' });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('<Code>InvalidArgument</Code>');
    expect((await repo.getItem('a-pub'))!.visibility).toBe('public');
  });
});

describe('the archive decides which visibilities may be chosen (IA_ITEM_VISIBILITY)', () => {
  const put = (id: string, headers: Record<string, string>, auth = AUTH_A) =>
    app.inject({ method: 'PUT', url: `/${id}`, headers: { authorization: auth, ...headers } });
  const restore = process.env.IA_ITEM_VISIBILITY;
  afterEach(() => {
    if (restore === undefined) delete process.env.IA_ITEM_VISIBILITY;
    else process.env.IA_ITEM_VISIBILITY = restore;
  });

  it('public only: a private or unlisted item is refused and nothing is created', async () => {
    process.env.IA_ITEM_VISIBILITY = 'public';
    for (const v of ['private', 'unlisted']) {
      const res = await put(`forced-${v}`, { 'x-archive-visibility': v });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain(`does not allow ${v} items`);
      expect(await repo.getItem(`forced-${v}`)).toBeNull();
    }
    expect((await put('forced-ok', { 'x-archive-visibility': 'public' })).statusCode).toBe(200);
    // even an administrator
    expect((await put('forced-admin', { 'x-archive-visibility': 'private' }, AUTH_ADMIN)).statusCode).toBe(400);
  });

  it('a new item with nothing chosen gets the first allowed visibility', async () => {
    process.env.IA_ITEM_VISIBILITY = 'private,unlisted';
    expect((await put('default-first', {})).statusCode).toBe(200);
    expect((await repo.getItem('default-first'))?.visibility).toBe('private');
    expect((await put('not-public', { 'x-archive-visibility': 'public' })).statusCode).toBe(400);
  });

  it('an item that already has a no-longer-allowed visibility keeps it, and can only move to an allowed one', async () => {
    process.env.IA_ITEM_VISIBILITY = 'private,unlisted';
    // a-pub is public from before the rule
    expect((await put('a-pub', { 'x-archive-meta-title': 'still editable' })).statusCode).toBe(200);
    expect((await repo.getItem('a-pub'))?.visibility).toBe('public');
    expect((await put('a-pub', { 'x-archive-visibility': 'public' })).statusCode).toBe(200);
    expect((await put('a-pub', { 'x-archive-visibility': 'unlisted' })).statusCode).toBe(200);
    expect((await repo.getItem('a-pub'))?.visibility).toBe('unlisted');
    expect((await put('a-pub', { 'x-archive-visibility': 'public' })).statusCode).toBe(400);
  });
});

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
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
 * Mutation authorization matrix (addendum §SESSION-01): a verified keypair may PUT (existing
 * item) / DELETE / metadata-modify an item ONLY when it owns the item or carries a privileged
 * role (admin/moderator). A DIFFERENT user is rejected on BOTH public and private items —
 * before any metadata merge or blob write. Auto-create stamps the creator as owner. Owner
 * identity + role come from a fake verifier (the injected test double), so no DB is needed.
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

// Four actors: the owner (A), a different ordinary user (B), an admin, a moderator.
const AUTH_A = 'LOW AK_A:SK_A';
const AUTH_B = 'LOW AK_B:SK_B';
const AUTH_ADMIN = 'LOW AK_ADMIN:SK_ADMIN';
const AUTH_MOD = 'LOW AK_MOD:SK_MOD';

const roots: string[] = [];

async function harness(): Promise<{ app: FastifyInstance; repo: InMemoryItemRepository }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-authz-test-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey('AK_A', 'SK_A', { userId: 'user-A', role: 'uploader', scopes: ['upload'] });
  verifier.addKey('AK_B', 'SK_B', { userId: 'user-B', role: 'uploader', scopes: ['upload'] });
  verifier.addKey('AK_ADMIN', 'SK_ADMIN', { userId: 'user-admin', role: 'admin', scopes: ['upload'] });
  verifier.addKey('AK_MOD', 'SK_MOD', { userId: 'user-mod', role: 'moderator', scopes: ['upload'] });
  const app = buildServer(loadConfig(testEnv), { blobStore, repo, keypairVerifier: verifier });
  return { app, repo };
}

let app: FastifyInstance;
let repo: InMemoryItemRepository;

beforeEach(async () => {
  const h = await harness();
  app = h.app;
  repo = h.repo;
  // Two items OWNED by user-A — one public, one private — each with an existing file so DELETE
  // and overwrite-PUT have a target.
  for (const [identifier, visibility] of [
    ['a-public', 'public'],
    ['a-private', 'private'],
  ] as const) {
    await repo.ensureItem({
      identifier,
      mediatype: 'texts',
      visibility,
      createdById: 'user-A',
      metadata: { title: ['Owned by A'] },
      createIfAbsent: true,
    });
    await repo.putFileRevision({
      identifier,
      filename: 'existing.txt',
      sha256: `sha256-${identifier}`,
      md5: `md5-${identifier}`,
      sha1: `sha1-${identifier}`,
      size: 3n,
    });
  }
});

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

function put(id: string, filename: string, auth: string, extraHeaders: Record<string, string> = {}) {
  return app.inject({
    method: 'PUT',
    url: `/${id}/${filename}`,
    headers: { authorization: auth, 'content-type': 'application/octet-stream', ...extraHeaders },
    payload: 'new bytes',
  });
}

function del(id: string, filename: string, auth: string) {
  return app.inject({ method: 'DELETE', url: `/${id}/${filename}`, headers: { authorization: auth } });
}

function metaModify(id: string, auth: string, value: string) {
  const creds = auth.replace(/^LOW\s+/, '').split(':');
  const p = new URLSearchParams();
  p.set('-patch', JSON.stringify([{ op: 'replace', path: '/title', value }]));
  p.set('-target', 'metadata');
  p.set('access', creds[0]!);
  p.set('secret', creds[1]!);
  return app.inject({
    method: 'POST',
    url: `/metadata/${id}`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: p.toString(),
  });
}

describe('PUT onto an existing item (overwrite) — owner/admin/mod allowed, other user denied', () => {
  for (const id of ['a-public', 'a-private'] as const) {
    it(`owner can PUT a new file onto ${id}`, async () => {
      const res = await put(id, 'added-by-owner.txt', AUTH_A);
      expect(res.statusCode).toBe(200);
      expect((await repo.getItem(id))!.files.has('added-by-owner.txt')).toBe(true);
    });

    it(`a DIFFERENT user is denied PUT onto ${id} (AccessDenied, no write)`, async () => {
      const res = await put(id, 'added-by-b.txt', AUTH_B);
      expect(res.statusCode).toBe(403);
      expect(res.body).toContain('<Code>AccessDenied</Code>');
      // The blob write never happened: the file is absent.
      expect((await repo.getItem(id))!.files.has('added-by-b.txt')).toBe(false);
    });

    it(`an admin can PUT onto ${id}`, async () => {
      const res = await put(id, 'added-by-admin.txt', AUTH_ADMIN);
      expect(res.statusCode).toBe(200);
    });

    it(`a moderator can PUT onto ${id}`, async () => {
      const res = await put(id, 'added-by-mod.txt', AUTH_MOD);
      expect(res.statusCode).toBe(200);
    });
  }

  it("a different user's PUT does NOT merge its metadata headers into the owner's item", async () => {
    const res = await put('a-public', 'evil.txt', AUTH_B, {
      'x-archive-meta00-title': 'uri(Hijacked)',
    });
    expect(res.statusCode).toBe(403);
    // Ownership was enforced BEFORE the metadata merge: the title is untouched.
    expect((await repo.getItem('a-public'))!.metadata.title).toEqual(['Owned by A']);
  });
});

describe('DELETE — owner/admin allowed, other user denied', () => {
  for (const id of ['a-public', 'a-private'] as const) {
    it(`a DIFFERENT user is denied DELETE on ${id}, and the file survives`, async () => {
      const res = await del(id, 'existing.txt', AUTH_B);
      expect(res.statusCode).toBe(403);
      expect(res.body).toContain('<Code>AccessDenied</Code>');
      expect((await repo.getItem(id))!.files.has('existing.txt')).toBe(true);
    });

    it(`the owner can DELETE on ${id}`, async () => {
      const res = await del(id, 'existing.txt', AUTH_A);
      expect(res.statusCode).toBe(200);
      expect((await repo.getItem(id))!.files.has('existing.txt')).toBe(false);
    });

    it(`an admin can DELETE on ${id}`, async () => {
      const res = await del(id, 'existing.txt', AUTH_ADMIN);
      expect(res.statusCode).toBe(200);
    });
  }
});

describe('metadata POST (modify) — owner/admin allowed, other user denied', () => {
  for (const id of ['a-public', 'a-private'] as const) {
    it(`the owner can modify metadata on ${id}`, async () => {
      const res = await metaModify(id, AUTH_A, 'Owner Edit');
      expect(res.statusCode).toBe(200);
      expect(res.json().success).toBe(true);
      expect((await repo.getItem(id))!.metadata.title).toEqual(['Owner Edit']);
    });

    it(`a DIFFERENT user is denied metadata modify on ${id} (bare 403, no change)`, async () => {
      const res = await metaModify(id, AUTH_B, 'Sneaky Edit');
      expect(res.statusCode).toBe(403);
      expect(res.json().success).toBe(false);
      expect((await repo.getItem(id))!.metadata.title).toEqual(['Owned by A']);
    });

    it(`an admin can modify metadata on ${id}`, async () => {
      const res = await metaModify(id, AUTH_ADMIN, 'Admin Edit');
      expect(res.statusCode).toBe(200);
      expect((await repo.getItem(id))!.metadata.title).toEqual(['Admin Edit']);
    });
  }
});

describe('auto-create PUT stamps the creator as owner', () => {
  it('a brand-new identifier created by user-B is owned by user-B', async () => {
    const res = await put('b-fresh-item', 'first.txt', AUTH_B, {
      'x-archive-auto-make-bucket': '1',
    });
    expect(res.statusCode).toBe(200);
    const item = await repo.getItem('b-fresh-item');
    expect(item).not.toBeNull();
    expect(item!.createdById).toBe('user-B');
  });

  it("a different user cannot hijack an existing owned identifier via an auto-create PUT", async () => {
    // 'a-public' already exists (owned by A); B's auto-make-bucket PUT must be denied, not merged.
    const res = await put('a-public', 'hijack.txt', AUTH_B, {
      'x-archive-auto-make-bucket': '1',
      'x-archive-meta00-title': 'uri(Hijacked)',
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Code>AccessDenied</Code>');
    const item = await repo.getItem('a-public');
    expect(item!.createdById).toBe('user-A');
    expect(item!.metadata.title).toEqual(['Owned by A']);
    expect(item!.files.has('hijack.txt')).toBe(false);
  });
});

describe('make-bucket PUT (/:identifier) ownership', () => {
  it('a different user cannot make-bucket over an existing owned item', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/a-public',
      headers: { authorization: AUTH_B, 'x-archive-meta00-title': 'uri(Hijacked)' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Code>AccessDenied</Code>');
    expect((await repo.getItem('a-public'))!.metadata.title).toEqual(['Owned by A']);
  });

  it('the owner can make-bucket (update) their own item', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/a-public',
      headers: { authorization: AUTH_A, 'x-archive-meta00-description': 'uri(Updated)' },
    });
    expect(res.statusCode).toBe(200);
    expect((await repo.getItem('a-public'))!.metadata.description).toEqual(['Updated']);
  });
});

describe('staff on someone else\'s item: no unlocking, and a record with every change', () => {
  function patch(id: string, auth: string, ops: unknown[]) {
    const creds = auth.replace(/^LOW\s+/, '').split(':');
    const p = new URLSearchParams();
    p.set('-patch', JSON.stringify(ops));
    p.set('-target', 'metadata');
    p.set('access', creds[0]!);
    p.set('secret', creds[1]!);
    return app.inject({ method: 'POST', url: `/metadata/${id}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: p.toString() });
  }

  it('a moderator may lock a file but not unlock it; the uploader may', async () => {
    expect((await patch('a-public', AUTH_MOD, [{ op: 'add', path: '/locked-file', value: 'existing.txt' }])).statusCode).toBe(200);
    expect((await repo.getItem('a-public'))!.metadata['locked-file']).toEqual(['existing.txt']);
    const unlock = await patch('a-public', AUTH_MOD, [{ op: 'remove', path: '/locked-file' }]);
    expect(unlock.statusCode).toBe(403);
    expect((await repo.getItem('a-public'))!.metadata['locked-file']).toEqual(['existing.txt']);
    const admin = await patch('a-public', AUTH_ADMIN, [{ op: 'remove', path: '/locked-file' }]);
    expect(admin.statusCode).toBe(403);
    expect((await patch('a-public', AUTH_A, [{ op: 'remove', path: '/locked-file' }])).statusCode).toBe(200);
  });

  it('a moderator cannot unlock through upload headers either', async () => {
    await patch('a-public', AUTH_A, [{ op: 'add', path: '/locked-file', value: 'existing.txt' }]);
    const file = await put('a-public', 'more.txt', AUTH_MOD, { 'x-archive-meta00-locked-file': 'more.txt' });
    expect(file.statusCode).toBe(403);
    const bucket = await app.inject({
      method: 'PUT',
      url: '/a-public',
      headers: { authorization: AUTH_MOD, 'x-archive-meta00-locked-file': 'more.txt' },
    });
    expect(bucket.statusCode).toBe(403);
    expect((await repo.getItem('a-public'))!.metadata['locked-file']).toEqual(['existing.txt']);
    // Adding to the locks is fine, and recorded.
    const add = await app.inject({
      method: 'PUT',
      url: '/a-public',
      headers: { authorization: AUTH_MOD, 'x-archive-meta00-locked-file': 'existing.txt', 'x-archive-meta01-locked-file': 'other.txt' },
    });
    expect(add.statusCode).toBe(200);
    expect(repo.audits.at(-1)).toMatchObject({ actor: 'user-mod', action: 'item.metadata.edit', target: 'a-public' });
  });

  it('records a staff edit with the change, and not the uploader\'s own', async () => {
    await metaModify('a-public', AUTH_A, 'Owner Edit');
    expect(repo.audits).toEqual([]);
    await metaModify('a-public', AUTH_ADMIN, 'Admin Edit');
    expect(repo.audits).toEqual([
      {
        actor: 'user-admin',
        action: 'item.metadata.edit',
        target: 'a-public',
        detail: { changes: [{ key: 'title', from: ['Owner Edit'], to: ['Admin Edit'] }], staff: true },
      },
    ]);
  });

  it('records a staff file delete with the delete', async () => {
    expect((await del('a-public', 'existing.txt', AUTH_ADMIN)).statusCode).toBe(200);
    expect(repo.audits).toEqual([
      { actor: 'user-admin', action: 'item.file.delete', target: 'a-public', detail: { filename: 'existing.txt', staff: true } },
    ]);
  });

  it('does not delete when the item changed hands after the check', async () => {
    await expect(repo.deleteFile('a-public', 'existing.txt', false, { onlyIfOwnedBy: 'user-B' })).rejects.toThrow();
    expect((await repo.getItem('a-public'))!.files.has('existing.txt')).toBe(true);
  });
});

describe('adding files to an existing item (the file editor, rclone, ia)', () => {
  it('records staff adding or replacing a file in someone else\'s item, with the revision it made', async () => {
    expect((await put('a-public', 'added.txt', AUTH_MOD)).statusCode).toBe(200);
    expect((await put('a-public', 'existing.txt', AUTH_ADMIN)).statusCode).toBe(200);
    const item = (await repo.getItem('a-public'))!;
    expect(repo.audits).toEqual([
      {
        actor: 'user-mod',
        action: 'item.file.upload',
        target: 'a-public',
        detail: { filename: 'added.txt', revision: 1, revisionId: item.files.get('added.txt')!.currentRevision!.id, staff: true },
      },
      {
        actor: 'user-admin',
        action: 'item.file.upload',
        target: 'a-public',
        detail: { filename: 'existing.txt', revision: 2, revisionId: item.files.get('existing.txt')!.currentRevision!.id, staff: true },
      },
    ]);
  });

  it('records nothing for the uploader\'s own files', async () => {
    expect((await put('a-public', 'mine.txt', AUTH_A)).statusCode).toBe(200);
    expect(repo.audits).toEqual([]);
  });

  it('a file PUT without "make the item" never makes one', async () => {
    const res = await put('no-such-item', 'a.txt', AUTH_A);
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('<Code>NoSuchBucket</Code>');
    expect(await repo.getItem('no-such-item')).toBeNull();
  });

  it('a body shorter than the length it declared is not kept', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/a-public/short.bin',
      headers: { authorization: AUTH_A, 'content-type': 'application/octet-stream', 'content-length': '100' },
      payload: 'only nine',
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('<Code>IncompleteBody</Code>');
    expect((await repo.getItem('a-public'))!.files.has('short.bin')).toBe(false);
  });

  it('from the file editor, the name is checked again when the file is kept; ia and rclone keep S3\'s rules', async () => {
    const editor = { 'x-ia-file-editor': '1' };
    // A folder's name, and a file used as a folder: refused, nothing kept.
    expect((await put('a-public', 'docs/a.txt', AUTH_A)).statusCode).toBe(200);
    let res = await put('a-public', 'docs', AUTH_A, editor);
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('<Code>NameConflict</Code>');
    expect(res.body).toContain('There is a folder called “docs”');
    res = await put('a-public', 'existing.txt/inner.txt', AUTH_A, editor);
    expect(res.statusCode).toBe(409);
    const item = (await repo.getItem('a-public'))!;
    expect(item.files.has('docs')).toBe(false);
    expect(item.files.has('existing.txt/inner.txt')).toBe(false);
    // A copy the archive made is not replaced from the editor.
    await repo.putFileRevision({
      identifier: 'a-public',
      filename: 'existing.png',
      source: 'derivative',
      sha256: 'd'.repeat(64),
      md5: 'd'.repeat(32),
      sha1: 'd'.repeat(40),
      size: 1n,
    });
    expect((await put('a-public', 'existing.png', AUTH_A, editor)).statusCode).toBe(409);
    // Replacing an original is fine.
    expect((await put('a-public', 'existing.txt', AUTH_A, editor)).statusCode).toBe(200);
    // Without the header (ia, rclone): as before.
    expect((await put('a-public', 'docs', AUTH_A)).statusCode).toBe(200);
  });

  it('a .json file sent as application/json is stored as sent, not parsed', async () => {
    const body = '{"a": 1,   "b": [true]}\n';
    const res = await app.inject({
      method: 'PUT',
      url: '/a-public/data.json',
      headers: { authorization: AUTH_A, 'content-type': 'application/json' },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    const rev = (await repo.getItem('a-public'))!.files.get('data.json')!.currentRevision!;
    expect(rev.size).toBe(BigInt(Buffer.byteLength(body)));
  });
});

describe('create-only bucket PUT (the website\'s new-item upload)', () => {
  it('refuses an address in use and leaves that item as it was, even for its owner', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/a-public',
      headers: { authorization: AUTH_A, 'x-ia-create-only': '1', 'x-archive-meta00-title': 'uri(Overwritten)' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('<Code>BucketAlreadyExists</Code>');
    expect((await repo.getItem('a-public'))!.metadata.title).toEqual(['Owned by A']);
  });

  it('makes a new item as before', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/brand-new-item',
      headers: { authorization: AUTH_A, 'x-ia-create-only': '1', 'x-archive-meta00-title': 'uri(Fresh)' },
    });
    expect(res.statusCode).toBe(200);
    expect((await repo.getItem('brand-new-item'))!.metadata.title).toEqual(['Fresh']);
  });

  it('refuses when another request made the item first (decided with the write)', async () => {
    await expect(
      repo.ensureItem({ identifier: 'a-public', metadata: {}, createIfAbsent: true, onlyIfAbsent: true }),
    ).rejects.toThrow();
  });
});

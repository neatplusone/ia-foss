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
 * Native metadata WRITE path (`POST /metadata/{identifier}`, CONTRACT §6.3 / matrix §3.2).
 * Exercises the JSON-Patch wire that `ia metadata <id> --modify/--append/--remove` and the
 * `internetarchive` lib send: a URL-encoded form with `-patch=<json-patch>`,
 * `-target=metadata`, and `S3PostAuth` credentials (`access`/`secret`) in the body.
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

const ACCESS = 'TESTACCESS';
const SECRET = 'TESTSECRET';

const roots: string[] = [];

async function harness(): Promise<{ app: FastifyInstance; repo: InMemoryItemRepository }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-metadata-test-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey(ACCESS, SECRET, { scopes: ['upload'], userId: 'user-test' });
  verifier.addKey('STAFFKEY', 'STAFFSECRET', { scopes: ['upload'], userId: 'user-staff', role: 'admin' });
  const app = buildServer(loadConfig(testEnv), { blobStore, repo, keypairVerifier: verifier });
  return { app, repo };
}

let app: FastifyInstance;
let repo: InMemoryItemRepository;

beforeEach(async () => {
  const h = await harness();
  app = h.app;
  repo = h.repo;
  // Seed an item: single-valued `title`, multivalued `subject`.
  await repo.ensureItem({
    identifier: 'the-item',
    mediatype: 'texts',
    metadata: { title: ['Old Title'], subject: ['alpha', 'beta'] },
    createIfAbsent: true,
    createdById: 'user-test',
  });
});

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

/** Build the ias3 metadata-write form body (patch + target + S3PostAuth credentials). */
function body(
  patch: unknown,
  opts: { target?: string; access?: string; secret?: string; withAuth?: boolean } = {},
): string {
  const p = new URLSearchParams();
  p.set('-patch', JSON.stringify(patch));
  p.set('-target', opts.target ?? 'metadata');
  p.set('priority', '-5');
  if (opts.withAuth !== false) {
    p.set('access', opts.access ?? ACCESS);
    p.set('secret', opts.secret ?? SECRET);
  }
  return p.toString();
}

function post(id: string, payload: string) {
  return app.inject({
    method: 'POST',
    url: `/metadata/${id}`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload,
  });
}

async function readMeta(id: string): Promise<Record<string, unknown>> {
  const res = await app.inject({ method: 'GET', url: `/metadata/${id}` });
  return res.json().metadata as Record<string, unknown>;
}

describe('POST /metadata — successful add / replace', () => {
  it('applies replace + add ops and persists them (visible on the follow-up GET)', async () => {
    const res = await post(
      'the-item',
      body([
        { op: 'replace', path: '/title', value: 'New Title' },
        { op: 'add', path: '/description', value: 'Hello world' },
      ]),
    );
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.success).toBe(true);
    expect(typeof b.task_id).toBe('number');

    const meta = await readMeta('the-item');
    expect(meta.title).toBe('New Title');
    expect(meta.description).toBe('Hello world');
    // Untouched key is preserved.
    expect(meta.subject).toEqual(['alpha', 'beta']);
  });

  it('appends to a multivalued key (append_list via `/subject/-`)', async () => {
    const res = await post('the-item', body([{ op: 'add', path: '/subject/-', value: 'gamma' }]));
    expect(res.statusCode).toBe(200);
    expect((await readMeta('the-item')).subject).toEqual(['alpha', 'beta', 'gamma']);
  });
});

describe('POST /metadata — remove', () => {
  it('removes a whole key (it disappears from the wire)', async () => {
    const res = await post('the-item', body([{ op: 'remove', path: '/subject' }]));
    expect(res.statusCode).toBe(200);
    const meta = await readMeta('the-item');
    expect('subject' in meta).toBe(false);
    expect(meta.title).toBe('Old Title');
  });

  it('removes a single element, collapsing the remaining single value to a scalar', async () => {
    const res = await post('the-item', body([{ op: 'remove', path: '/subject/0' }]));
    expect(res.statusCode).toBe(200);
    expect((await readMeta('the-item')).subject).toBe('beta');
  });
});

describe('POST /metadata — `test` ops (`--expect`)', () => {
  it('passes a matching `test` guard and applies the following op', async () => {
    const res = await post(
      'the-item',
      body([
        { op: 'test', path: '/title', value: 'Old Title' },
        { op: 'replace', path: '/title', value: 'Guarded' },
      ]),
    );
    expect(res.statusCode).toBe(200);
    expect((await readMeta('the-item')).title).toBe('Guarded');
  });

  it('fails the whole patch on a `test` mismatch and leaves metadata unchanged', async () => {
    const res = await post(
      'the-item',
      body([
        { op: 'test', path: '/title', value: 'WRONG' },
        { op: 'replace', path: '/title', value: 'ShouldNotStick' },
      ]),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().success).toBe(false);
    expect(typeof res.json().error).toBe('string');
    expect((await readMeta('the-item')).title).toBe('Old Title');
  });
});

describe('POST /metadata — malformed patch rejection', () => {
  it('accepts a long description but refuses to let the metadata grow without end', async () => {
    const long = 'A long description. '.repeat(1000); // 20,000 characters
    const ok = await post('the-item', body([{ op: 'add', path: '/description', value: long }]));
    expect(ok.statusCode).toBe(200);
    expect((await readMeta('the-item')).description).toBe(long);

    const before = await readMeta('the-item');
    const chunk = 'x'.repeat(200_000);
    let refused = 0;
    for (let i = 0; i < 4; i += 1) {
      const res = await post('the-item', body([{ op: 'add', path: `/notes${i}`, value: chunk }]));
      if (res.statusCode === 400) {
        refused += 1;
        expect(res.json().error).toMatch(/metadata too large/);
      }
    }
    expect(refused).toBeGreaterThan(0);
    const after = await readMeta('the-item');
    expect(JSON.stringify(after).length).toBeLessThan(600_000);
    expect(after.title).toBe(before.title);
  });

  it('rejects a non-array patch body with a bare 400 error', async () => {
    const res = await post('the-item', body({ not: 'an array' }));
    expect(res.statusCode).toBe(400);
    expect(res.json().success).toBe(false);
    expect(typeof res.json().error).toBe('string');
  });

  it('rejects non-JSON `-patch` with a bare 400 error', async () => {
    const p = new URLSearchParams();
    p.set('-patch', 'this-is-not-json');
    p.set('-target', 'metadata');
    p.set('access', ACCESS);
    p.set('secret', SECRET);
    const res = await post('the-item', p.toString());
    expect(res.statusCode).toBe(400);
    expect(res.json().success).toBe(false);
  });

  it('rejects a replace of a non-existent path', async () => {
    const res = await post('the-item', body([{ op: 'replace', path: '/missing', value: 'x' }]));
    expect(res.statusCode).toBe(400);
    expect(res.json().success).toBe(false);
  });

  it('rejects an unsupported target with a bare 400 error', async () => {
    const res = await post(
      'the-item',
      body([{ op: 'add', path: '/foo', value: 'bar' }], { target: 'other' }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().success).toBe(false);
  });
});

describe('POST /metadata — a file’s own metadata (-target files/<name>, as rclone sets a file’s time)', () => {
  // rclone's SetModTime, exactly: remove the old time (none on a fresh file), add the new one.
  const setTime = (t: string) => [
    { op: 'remove', path: '/rclone-mtime' },
    { op: 'add', path: '/rclone-mtime', value: t },
  ];
  const fileOf = async (name: string): Promise<Record<string, unknown>> => {
    const res = await app.inject({ method: 'GET', url: '/metadata/the-item' });
    return (res.json().files as Record<string, unknown>[]).find((f) => f.name === name)!;
  };
  beforeEach(async () => {
    await repo.putFileRevision({
      identifier: 'the-item',
      filename: 'packs/a/panos.json',
      sha256: 's',
      md5: 'm',
      sha1: 'h',
      size: 7n,
    });
  });

  it('sets the time rclone keeps on a file, and changes it again; the item’s metadata is untouched', async () => {
    const first = await post('the-item', body(setTime('2026-12-20T10:00:00.123456789Z'), { target: 'files/packs/a/panos.json' }));
    expect([first.statusCode, first.json().success]).toEqual([200, true]);
    expect((await fileOf('packs/a/panos.json'))['rclone-mtime']).toBe('2026-12-20T10:00:00.123456789Z');
    const again = await post('the-item', body(setTime('2026-12-21T08:00:00Z'), { target: 'files/packs/a/panos.json' }));
    expect(again.statusCode).toBe(200);
    expect((await fileOf('packs/a/panos.json'))['rclone-mtime']).toBe('2026-12-21T08:00:00Z');
    expect((await readMeta('the-item')).title).toBe('Old Title');
  });

  it('keeps what an upload sent with the file (x-amz-filemeta-*), and only the known keys', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/the-item/sent.txt',
      headers: {
        authorization: `LOW ${ACCESS}:${SECRET}`,
        'x-amz-filemeta-rclone-mtime': '2025-01-02T03:04:05Z',
        'x-amz-filemeta-rclone-update-track': 'abc123',
        'x-amz-filemeta-sha1': 'not-kept',
      },
      payload: 'hello',
    });
    expect(res.statusCode).toBe(200);
    const f = await fileOf('sent.txt');
    expect([f['rclone-mtime'], f['rclone-update-track'], f.sha1]).toEqual(['2025-01-02T03:04:05Z', 'abc123', 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d']);
  });

  it('refuses a missing file, a key a file cannot carry, the record of where a copy came from, and item + file in one write', async () => {
    const missing = await post('the-item', body(setTime('2026-12-20T10:00:00Z'), { target: 'files/nope.json' }));
    expect(missing.statusCode).toBe(400);
    const odd = await post('the-item', body([{ op: 'add', path: '/md5', value: 'x' }], { target: 'files/packs/a/panos.json' }));
    expect(odd.statusCode).toBe(400);
    const original = await post('the-item', body([{ op: 'add', path: '/original', value: 'x' }], { target: 'files/packs/a/panos.json' }));
    expect(original.statusCode).toBe(400);
    const p = new URLSearchParams({
      '-changes': JSON.stringify([
        { target: 'metadata', patch: [{ op: 'replace', path: '/title', value: 'T' }] },
        { target: 'files/packs/a/panos.json', patch: setTime('2026-12-20T10:00:00Z') },
      ]),
      access: ACCESS,
      secret: SECRET,
    });
    expect((await post('the-item', p.toString())).statusCode).toBe(400);
    expect((await readMeta('the-item')).title).toBe('Old Title');
    expect((await fileOf('packs/a/panos.json'))['rclone-mtime']).toBeUndefined();
  });

  it('a file’s `original` is the archive’s record: neither a write nor an upload can set, change or remove it', async () => {
    await repo.putFileRevision({
      identifier: 'the-item', filename: 'copy.mp3', sha256: 's2', md5: 'm2', sha1: 'h2', size: 7n,
      source: 'derivative', fileMeta: { original: 'song.flac' },
    } as Parameters<typeof repo.putFileRevision>[0]);
    const target = { target: 'files/copy.mp3' };
    for (const patch of [
      [{ op: 'remove', path: '/original' }],
      [{ op: 'replace', path: '/original', value: 'other.flac' }],
      [{ op: 'replace', path: '', value: {} }],
      [{ op: 'add', path: '/__proto__', value: { original: 'x' } }],
      [{ op: 'add', path: '/title/0', value: 'x' }],
      [{ op: 'replace', path: '/title' }],
    ]) {
      const res = await post('the-item', body(patch, target));
      expect([JSON.stringify(patch), res.statusCode]).toEqual([JSON.stringify(patch), 400]);
    }
    // Setting the time on that copy keeps its `original`.
    expect((await post('the-item', body(setTime('2026-12-20T10:00:00Z'), target))).statusCode).toBe(200);
    const stored = (await repo.getItem('the-item'))!.files.get('copy.mp3')!.currentRevision!.fileMeta;
    expect(stored).toEqual({ original: 'song.flac', 'rclone-mtime': '2026-12-20T10:00:00Z' });

    const res = await app.inject({
      method: 'PUT',
      url: '/the-item/claims.txt',
      headers: {
        authorization: `LOW ${ACCESS}:${SECRET}`,
        'x-archive-filemeta-original': 'someone-else.txt',
        'x-archive-filemeta01-title': 'second',
        'x-archive-filemeta00-title': 'first',
      },
      payload: 'hello',
    });
    expect(res.statusCode).toBe(200);
    expect((await repo.getItem('the-item'))!.files.get('claims.txt')!.currentRevision!.fileMeta).toEqual({ title: 'first' });
  });

  it('staff setting a time on someone else’s file leave a record', async () => {
    const before = repo.audits.length;
    await repo.ensureItem({ identifier: 'theirs', metadata: { title: ['T'] }, createIfAbsent: true, createdById: 'someone-else' });
    await repo.putFileRevision({ identifier: 'theirs', filename: 'f.json', sha256: 's', md5: 'm', sha1: 'h', size: 7n });
    const staff = new URLSearchParams(body(setTime('2026-12-20T10:00:00Z'), { target: 'files/f.json' }));
    staff.set('access', 'STAFFKEY');
    staff.set('secret', 'STAFFSECRET');
    expect((await post('theirs', staff.toString())).statusCode).toBe(200);
    expect(repo.audits.slice(before).map((a) => a.action)).toEqual(['item.file.metadata.edit']);
  });

  it('needs the same rights as an item write', async () => {
    const res = await post('the-item', body(setTime('2026-12-20T10:00:00Z'), { target: 'files/packs/a/panos.json', secret: 'WRONG' }));
    expect(res.statusCode).toBe(403);
    expect((await fileOf('packs/a/panos.json'))['rclone-mtime']).toBeUndefined();
  });
});

describe('POST /metadata — auth (S3PostAuth, CONTRACT §7)', () => {
  it('rejects an anonymous write (no credentials) with a bare 403', async () => {
    const res = await post(
      'the-item',
      body([{ op: 'replace', path: '/title', value: 'Sneaky' }], { withAuth: false }),
    );
    expect(res.statusCode).toBe(403);
    expect(res.json().success).toBe(false);
    // Policy enforced: the write did NOT apply.
    expect((await readMeta('the-item')).title).toBe('Old Title');
  });

  it('refuses an ordinary key on an item nobody owns, and leaves it unchanged', async () => {
    await repo.ensureItem({
      identifier: 'orphan-item',
      mediatype: 'texts',
      metadata: { title: ['Orphan'] },
      createIfAbsent: true,
    });
    const res = await post('orphan-item', body([{ op: 'replace', path: '/title', value: 'Mine now' }]));
    expect(res.statusCode).toBe(403);
    expect(res.json().success).toBe(false);
    expect((await readMeta('orphan-item')).title).toBe('Orphan');
  });

  it('rejects a bad secret with a bare 403', async () => {
    const res = await post(
      'the-item',
      body([{ op: 'replace', path: '/title', value: 'Sneaky' }], { secret: 'WRONG' }),
    );
    expect(res.statusCode).toBe(403);
    expect(res.json().success).toBe(false);
    expect((await readMeta('the-item')).title).toBe('Old Title');
  });

  it('accepts credentials via the LOW Authorization header too', async () => {
    const p = new URLSearchParams();
    p.set('-patch', JSON.stringify([{ op: 'replace', path: '/title', value: 'ViaHeader' }]));
    p.set('-target', 'metadata');
    const res = await app.inject({
      method: 'POST',
      url: '/metadata/the-item',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `LOW ${ACCESS}:${SECRET}`,
      },
      payload: p.toString(),
    });
    expect(res.statusCode).toBe(200);
    expect((await readMeta('the-item')).title).toBe('ViaHeader');
  });
});

describe('GET /metadata — engagement counts + uploader + per-file downloads', () => {
  it('exposes views/favorites/downloads, uploader {name,username}, and per-file downloads', async () => {
    // A creator with a public handle, an item owned by them, one file.
    repo.seedUser('user-ada', { name: 'Ada Lovelace', username: 'ada' });
    await repo.ensureItem({
      identifier: 'engage-item',
      mediatype: 'texts',
      visibility: 'public',
      createdById: 'user-ada',
      metadata: { title: ['Engagement Demo'] },
      createIfAbsent: true,
    });
    await repo.putFileRevision({
      identifier: 'engage-item',
      filename: 'doc.txt',
      sha256: 'sha256-doc',
      md5: 'md5-doc',
      sha1: 'sha1-doc',
      size: 12n,
    });
    // Drive the real counting paths: 2 views, 1 download (item + file). Favorites are written by the
    // web app (out of scope here), so simulate a starred item by poking the stored count directly.
    await repo.incrementViewCount('engage-item');
    await repo.incrementViewCount('engage-item');
    await repo.recordDownload('engage-item', 'doc.txt');
    (await repo.getItem('engage-item'))!.favoriteCount = 5;

    const res = await app.inject({ method: 'GET', url: '/metadata/engage-item' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.views).toBe(2);
    expect(body.favorites).toBe(5);
    expect(body.downloads).toBe(1);
    expect(body.uploader).toEqual({ name: 'Ada Lovelace', username: 'ada' });
    expect(body.files[0]).toMatchObject({ name: 'doc.txt', downloads: 1 });
  });

  it('uploader is null when the item has no recorded creator; counts default to 0', async () => {
    await repo.ensureItem({
      identifier: 'orphan-item',
      mediatype: 'data',
      visibility: 'public',
      metadata: { title: ['No Owner'] },
      createIfAbsent: true,
    });
    const res = await app.inject({ method: 'GET', url: '/metadata/orphan-item' });
    const body = res.json();
    expect(body.uploader).toBeNull();
    expect(body.views).toBe(0);
    expect(body.favorites).toBe(0);
    expect(body.downloads).toBe(0);
  });

  it('username is null for a creator without a public handle', async () => {
    repo.seedUser('user-legacy', { name: 'Legacy User', username: null });
    await repo.ensureItem({
      identifier: 'legacy-item',
      mediatype: 'data',
      visibility: 'public',
      createdById: 'user-legacy',
      createIfAbsent: true,
    });
    const res = await app.inject({ method: 'GET', url: '/metadata/legacy-item' });
    expect(res.json().uploader).toEqual({ name: 'Legacy User', username: null });
  });
});

describe('GET /metadata — item_size', () => {
  it('is a number, as archive.org sends it (rclone reads it as one)', async () => {
    await repo.ensureItem({
      identifier: 'smallsize',
      mediatype: 'data',
      visibility: 'public',
      metadata: { title: ['Small'] },
      createIfAbsent: true,
    });
    await repo.putFileRevision({ identifier: 'smallsize', filename: 'a.bin', sha256: 'sa', md5: 'ma', sha1: 'ha', size: 504_765_241n });
    const body = (await app.inject({ method: 'GET', url: '/metadata/smallsize' })).json();
    expect(body.item_size).toBe(504_765_241);
    expect(body.files.every((f: { size: unknown }) => typeof f.size === 'string')).toBe(true);
  });

  it('keeps a > 2^53 total lossless by sending that one as a decimal string', async () => {
    const huge = 9_007_199_254_740_993n; // 2^53 + 1 — Number() would round this to ...992
    await repo.ensureItem({
      identifier: 'bigsize',
      mediatype: 'data',
      visibility: 'public',
      metadata: { title: ['Big'] },
      createIfAbsent: true,
    });
    await repo.putFileRevision({ identifier: 'bigsize', filename: 'a.bin', sha256: 'sa', md5: 'ma', sha1: 'ha', size: huge });
    await repo.putFileRevision({ identifier: 'bigsize', filename: 'b.bin', sha256: 'sb', md5: 'mb', sha1: 'hb', size: 2n });
    const res = await app.inject({ method: 'GET', url: '/metadata/bigsize' });
    const body = res.json();
    // Past what a number holds exactly: a decimal string, summed exactly (huge + 2).
    expect(typeof body.item_size).toBe('string');
    expect(body.item_size).toBe('9007199254740995');
    // Per-file sizes are already strings (CONTRACT §1) — confirm none regressed to a number.
    expect(body.files.every((f: { size: unknown }) => typeof f.size === 'string')).toBe(true);
  });
});

describe('GET /metadata — per-file details kept from an import', () => {
  const put = (filename: string, extra: Record<string, unknown>) =>
    repo.putFileRevision({
      identifier: 'album',
      filename,
      sha256: `s-${filename}`,
      md5: `m-${filename}`,
      sha1: `h-${filename}`,
      size: 7n,
      format: 'VBR MP3',
      mtime: new Date('2023-12-03T00:00:00Z'),
      ...extra,
    } as Parameters<typeof repo.putFileRevision>[0]);
  const fileOf = async (name: string): Promise<Record<string, unknown>> => {
    const res = await app.inject({ method: 'GET', url: '/metadata/album' });
    expect(res.statusCode).toBe(200);
    return (res.json().files as Record<string, unknown>[]).find((f) => f.name === name)!;
  };
  beforeEach(async () => {
    await repo.ensureItem({
      identifier: 'album',
      mediatype: 'audio',
      visibility: 'public',
      metadata: { title: ['Album'] },
      createIfAbsent: true,
    });
  });

  it('each files[] entry carries the stored title, track, length and the rest', async () => {
    const fileMeta = { title: 'First Song', track: '1', length: '203.45', artist: 'The Band', album: 'The Album', bitrate: '128' };
    await put('01.mp3', { fileMeta });
    await put('plain.txt', {});
    expect(await fileOf('01.mp3')).toEqual({
      name: '01.mp3',
      source: 'original',
      size: '7',
      md5: 'm-01.mp3',
      sha1: 'h-01.mp3',
      format: 'VBR MP3',
      mtime: '1701561600',
      downloads: 0,
      ...fileMeta,
    });
    expect(Object.keys(await fileOf('plain.txt')).sort()).toEqual(
      ['downloads', 'format', 'md5', 'mtime', 'name', 'sha1', 'size', 'source'],
    );
  });

  it('stored values never replace what the engine says about the file, and only listed keys come out', async () => {
    await put('a.mp3', {});
    // Written straight onto the stored revision, as a row filled in by other means could be.
    (await repo.getItem('album'))!.files.get('a.mp3')!.currentRevision!.fileMeta = {
      title: 'T'.repeat(100_000),
      track: { toString: () => 'object' },
      name: 'evil.exe',
      source: 'derivative',
      format: 'Evil',
      size: '0',
      md5: 'evil',
      sha1: 'evil',
      crc32: 'evil',
      mtime: '1',
      downloads: 12345,
      private: 'true',
      length: ['9', '10'],
    } as never;
    const entry = await fileOf('a.mp3');
    expect(entry).toEqual({
      name: 'a.mp3',
      source: 'original',
      size: '7',
      md5: 'm-a.mp3',
      sha1: 'h-a.mp3',
      format: 'VBR MP3',
      mtime: '1701561600',
      downloads: 0,
      title: 'T'.repeat(500),
      length: '9',
    });
  });

  it('the repository itself stores only the listed keys, as short strings', async () => {
    await put('b.mp3', { fileMeta: { title: 'x'.repeat(9000), name: 'evil', sha1: 'evil', track: 4, album: { a: 1 } } });
    expect((await repo.getItem('album'))!.files.get('b.mp3')!.currentRevision!.fileMeta).toEqual({
      title: 'x'.repeat(500),
      track: '4',
    });
  });

  it('`original`: given for an imported derivative, never for an original, and never over recorded lineage', async () => {
    const parent = await put('song.flac', { fileMeta: { original: 'nonsense.wav' } });
    await put('imported.png', { source: 'derivative', fileMeta: { original: 'song.flac' } });
    await put('made-here.mp3', { source: 'derivative', derivedFromId: parent.id, fileMeta: { original: 'other.flac' } });
    expect((await fileOf('song.flac')).original).toBeUndefined();
    expect((await fileOf('imported.png')).original).toBe('song.flac');
    expect((await fileOf('made-here.mp3')).original).toBe('song.flac');
  });
});

describe('GET /metadata — visibility gate (STATS-03)', () => {
  it('a private item is indistinguishable from an absent one (empty {} body, no leak)', async () => {
    repo.seedUser('user-x', { name: 'Private Owner', username: 'px' });
    await repo.ensureItem({
      identifier: 'secret-item',
      mediatype: 'texts',
      visibility: 'private',
      createdById: 'user-x',
      metadata: { title: ['Top Secret'], subject: ['classified'] },
      createIfAbsent: true,
    });
    await repo.putFileRevision({
      identifier: 'secret-item',
      filename: 'secret.txt',
      sha256: 'sha256-secret',
      md5: 'md5-secret',
      sha1: 'sha1-secret',
      size: 99n,
    });
    const res = await app.inject({ method: 'GET', url: '/metadata/secret-item' });
    expect(res.statusCode).toBe(200);
    // EXACT same shape an absent item gives — no metadata, files, uploader, or counts leak.
    expect(res.json()).toEqual({});
    const absent = await app.inject({ method: 'GET', url: '/metadata/no-such-item' });
    expect(res.json()).toEqual(absent.json());
  });

  it('an unlisted item SERIALIZES on a direct GET (readable by link; slice e)', async () => {
    // Slice e read model: unlisted is readable by anyone with the direct identifier — it is only
    // EXCLUDED from search/browse (verified in private-read.test.ts), not auth-gated for direct reads.
    await repo.ensureItem({
      identifier: 'unlisted-item',
      mediatype: 'texts',
      visibility: 'unlisted',
      metadata: { title: ['Hidden'] },
      createIfAbsent: true,
    });
    const res = await app.inject({ method: 'GET', url: '/metadata/unlisted-item' });
    expect(res.statusCode).toBe(200);
    expect((res.json().metadata as Record<string, unknown>).title).toBe('Hidden');
  });

  it('a darkened (state) item returns {} and never surfaces is_dark/metadata', async () => {
    const item = await repo.ensureItem({
      identifier: 'darked-item',
      mediatype: 'texts',
      visibility: 'public',
      metadata: { title: ['Taken Down'] },
      createIfAbsent: true,
    });
    item!.state = 'darked';
    const res = await app.inject({ method: 'GET', url: '/metadata/darked-item' });
    expect(res.json()).toEqual({});
  });

  it('a public+active item still serves its full metadata', async () => {
    await repo.ensureItem({
      identifier: 'public-item',
      mediatype: 'texts',
      visibility: 'public',
      metadata: { title: ['Readable'] },
      createIfAbsent: true,
    });
    const res = await app.inject({ method: 'GET', url: '/metadata/public-item' });
    const body = res.json();
    expect(body.metadata.title).toBe('Readable');
    expect(body.metadata.identifier).toBe('public-item');
  });
});

describe('POST /metadata — nonexistent item', () => {
  it('rejects a write to an absent item with a bare 400 (no silent create)', async () => {
    const res = await post('ghost', body([{ op: 'add', path: '/title', value: 'x' }]));
    expect(res.statusCode).toBe(400);
    expect(res.json().success).toBe(false);
    const get = await app.inject({ method: 'GET', url: '/metadata/ghost' });
    expect(get.json()).toEqual({});
  });
});

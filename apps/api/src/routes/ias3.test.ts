import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, storageKeys } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer, splitEncodedItemPath } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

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
const AUTH = `LOW ${ACCESS}:${SECRET}`;

const roots: string[] = [];

async function harness(): Promise<{ app: FastifyInstance; blobStore: LocalFsBlobStore }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-ias3-test-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey(ACCESS, SECRET, { scopes: ['upload'], userId: 'user-test' });
  const app = buildServer(loadConfig(testEnv), { blobStore, repo, keypairVerifier: verifier });
  return { app, blobStore };
}

let app: FastifyInstance;
let blobStore: LocalFsBlobStore;

beforeEach(async () => {
  const h = await harness();
  app = h.app;
  blobStore = h.blobStore;
});

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

const md5hex = (b: Buffer | string) => createHash('md5').update(b).digest('hex');
const sha1hex = (b: Buffer | string) => createHash('sha1').update(b).digest('hex');
const sha256hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

describe('ias3 auth (CONTRACT §7, D28)', () => {
  it('rejects a missing Authorization header with 403 S3-XML', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/anitem/a.txt',
      headers: { 'content-type': 'application/octet-stream', 'x-archive-auto-make-bucket': '1' },
      payload: 'hi',
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).toContain('application/xml');
    expect(res.body).toContain('<Code>AccessDenied</Code>');
    expect(res.body).toContain('<Error>');
  });

  it('rejects a bad secret with 403 SignatureDoesNotMatch', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/anitem/a.txt',
      headers: {
        authorization: `LOW ${ACCESS}:WRONG`,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
      },
      payload: 'hi',
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Code>SignatureDoesNotMatch</Code>');
  });

  it('rejects an unknown access key with 403 InvalidAccessKeyId', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/anitem/a.txt',
      headers: { authorization: 'LOW NOPE:x', 'content-type': 'application/octet-stream' },
      payload: 'hi',
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Code>InvalidAccessKeyId</Code>');
  });
});

describe('ias3 PUT upload (single whole-body PUT, no multipart)', () => {
  it('stages → hashes → seals a content-addressed blob at the sharded key and registers a revision', async () => {
    const payload = Buffer.from('The quick brown fox jumps over the lazy dog.\n');
    const res = await app.inject({
      method: 'PUT',
      url: '/fox-item/sub/dir/fox.txt',
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
        'x-archive-queue-derive': '1',
        'x-archive-size-hint': String(payload.length),
        'x-archive-meta00-title': 'uri(The%20Fox)',
        'x-archive-meta00-mediatype': 'texts',
        'x-archive-meta00-subject': 'a',
        'x-archive-meta01-subject': 'b',
        'x-archive-meta00-last--updated': '1680000000',
      },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['etag']).toBe(`"${md5hex(payload)}"`);

    // Blob sealed at exactly the core-sharded content address.
    const sha = sha256hex(payload);
    const key = storageKeys.blob(sha);
    expect(existsSync(path.join(blobStore.rootDir, key))).toBe(true);

    // Digests over the stored bytes are correct (CONTRACT §1 payload domain).
    const back = await streamToBuffer(blobStore, sha);
    expect(back.equals(payload)).toBe(true);

    // Metadata headers decoded onto the item (uri() unwrap, multivalue, --→_).
    const meta = await app.inject({ method: 'GET', url: '/metadata/fox-item' });
    const body = meta.json();
    expect(body.metadata.title).toBe('The Fox');
    expect(body.metadata.mediatype).toBe('texts');
    expect(body.metadata.subject).toEqual(['a', 'b']);
    expect(body.metadata.last_updated).toBe('1680000000');
    expect(body.metadata.identifier).toBe('fox-item');

    // files[] carries hex md5/sha1 + string size (matrix §3.1).
    expect(body.files_count).toBe(1);
    const f = body.files[0];
    expect(f.name).toBe('sub/dir/fox.txt');
    expect(f.md5).toBe(md5hex(payload));
    expect(f.sha1).toBe(sha1hex(payload));
    expect(f.size).toBe(String(payload.length));
    expect(f.source).toBe('original');
    // item_size is a number, as on archive.org (per-file sizes stay strings).
    expect(body.item_size).toBe(payload.length);
  });

  it('round-trips the uploaded bytes via GET /:identifier/*', async () => {
    const payload = Buffer.from('roundtrip-bytes');
    await app.inject({
      method: 'PUT',
      url: '/rt-item/f.bin',
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
      },
      payload,
    });
    const get = await app.inject({
      method: 'GET',
      url: '/rt-item/f.bin',
      headers: { authorization: AUTH },
    });
    expect(get.statusCode).toBe(200);
    expect(Buffer.from(get.rawPayload).equals(payload)).toBe(true);
    expect(get.headers['etag']).toBe(`"${md5hex(payload)}"`);
  });

  it('serves a Range request as 206 with Content-Range', async () => {
    await app.inject({
      method: 'PUT',
      url: '/rng/f.bin',
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
      },
      payload: Buffer.from('0123456789'),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/rng/f.bin',
      headers: { authorization: AUTH, range: 'bytes=2-5' },
    });
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 2-5/10');
    expect(res.body).toBe('2345');
  });

  it('fails with NoSuchBucket when the item is absent and auto-make-bucket is off', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/ghost/a.txt',
      headers: { authorization: AUTH, 'content-type': 'application/octet-stream' },
      payload: 'x',
    });
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('<Code>NoSuchBucket</Code>');
  });

  it('rejects a reserved identifier', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/metadata/a.txt',
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
      },
      payload: 'x',
    });
    // `/metadata/...` is shadowed by the static metadata route (a GET); for PUT it reaches
    // the ias3 wildcard and is rejected as a reserved identifier.
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Code>AccessDenied</Code>');
  });
});

describe('an upload address sent as one encoded segment (rclone)', () => {
  it('reads the first encoded slash as the one between item and file', () => {
    expect(splitEncodedItemPath('/spicycode%2Fsrc.txt')).toBe('/spicycode/src.txt');
    expect(splitEncodedItemPath('/spicycode%2fdir%2Ffile.txt?x=1')).toBe('/spicycode/dir%2Ffile.txt?x=1');
    // Already split, or no slash at all: left exactly as sent.
    expect(splitEncodedItemPath('/spicycode/dir%2Ffile.txt')).toBe('/spicycode/dir%2Ffile.txt');
    expect(splitEncodedItemPath('/metadata/spicycode')).toBe('/metadata/spicycode');
    expect(splitEncodedItemPath('/spicycode')).toBe('/spicycode');
    expect(splitEncodedItemPath('/?a=%2F')).toBe('/?a=%2F');
  });

  it('stores the file under its folder in the named item', async () => {
    const payload = Buffer.from('rclone sends this\n');
    const res = await app.inject({
      method: 'PUT',
      url: '/rclone-item%2FGames%2Fsrc.txt',
      headers: { authorization: AUTH, 'content-type': 'text/plain', 'x-archive-auto-make-bucket': '1' },
      payload,
    });
    expect(res.statusCode).toBe(200);
    const meta = await app.inject({ method: 'GET', url: '/metadata/rclone-item' });
    const names = (meta.json() as { files: Array<{ name: string }> }).files.map((f) => f.name);
    expect(names).toContain('Games/src.txt');
  });
});

describe('ias3 Content-MD5 verification (matrix §2.1/§6)', () => {
  it('accepts a matching hex Content-MD5', async () => {
    const payload = Buffer.from('verify-me');
    const res = await app.inject({
      method: 'PUT',
      url: '/v-item/f',
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
        'content-md5': md5hex(payload),
      },
      payload,
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects a mismatched Content-MD5 with 400 BadDigest', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/v-item/f',
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
        'content-md5': md5hex('something-else'),
      },
      payload: Buffer.from('verify-me'),
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('<Code>BadDigest</Code>');
  });
});

describe('ias3 make-bucket (PUT /:identifier)', () => {
  it('creates an empty item and applies item metadata headers', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/newbucket',
      headers: { authorization: AUTH, 'x-archive-meta00-title': 'uri(Hello%20Bucket)' },
    });
    expect(res.statusCode).toBe(200);
    const meta = await app.inject({ method: 'GET', url: '/metadata/newbucket' });
    expect(meta.json().metadata.title).toBe('Hello Bucket');
    expect(meta.json().files_count).toBe(0);
  });

  it('requires auth', async () => {
    const res = await app.inject({ method: 'PUT', url: '/newbucket' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('<Error>');
  });
});

describe('ias3 DELETE', () => {
  it('deletes a file then 404s on re-get', async () => {
    await app.inject({
      method: 'PUT',
      url: '/del-item/gone.txt',
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
      },
      payload: 'bye',
    });
    const del = await app.inject({
      method: 'DELETE',
      url: '/del-item/gone.txt',
      headers: { authorization: AUTH, 'x-archive-cascade-delete': '1' },
    });
    expect(del.statusCode).toBe(200);

    const get = await app.inject({
      method: 'GET',
      url: '/del-item/gone.txt',
      headers: { authorization: AUTH },
    });
    expect(get.statusCode).toBe(404);
    expect(get.body).toContain('<Code>NoSuchKey</Code>');
  });

  it('refuses to delete a system sidecar (403)', async () => {
    await app.inject({
      method: 'PUT',
      url: '/sys-item/a.txt',
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
      },
      payload: 'x',
    });
    const del = await app.inject({
      method: 'DELETE',
      url: '/sys-item/sys-item_meta.xml',
      headers: { authorization: AUTH },
    });
    expect(del.statusCode).toBe(403);
    expect(del.body).toContain('<Code>AccessDenied</Code>');
  });

  it('404s deleting a nonexistent file', async () => {
    const del = await app.inject({
      method: 'DELETE',
      url: '/nope-item/none.txt',
      headers: { authorization: AUTH },
    });
    expect(del.statusCode).toBe(404);
    expect(del.body).toContain('<Code>NoSuchKey</Code>');
  });
});

describe('native /metadata (CONTRACT §6.3, matrix §3.1)', () => {
  it('returns {} for an absent item (IA behaviour)', async () => {
    const res = await app.inject({ method: 'GET', url: '/metadata/does-not-exist' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({});
  });

  it('POST (write) with invalid creds returns a native bare-error 403, not the {error:{code,message}} envelope', async () => {
    // The metadata write path is implemented (see routes/metadata.test.ts for the full
    // JSON-Patch coverage). An invalid access/secret pair is rejected with IA's bare shape.
    const res = await app.inject({
      method: 'POST',
      url: '/metadata/x-item',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: '-patch=%5B%5D&-target=metadata&access=A&secret=B',
    });
    expect(res.statusCode).toBe(403);
    const body = res.json();
    expect(typeof body.error).toBe('string');
    expect(body.success).toBe(false);
  });
});

describe('native /download (CONTRACT §5, matrix §4)', () => {
  it('streams bytes with attachment + nosniff, 404 for a missing file', async () => {
    const payload = Buffer.from('download-bytes');
    await app.inject({
      method: 'PUT',
      url: '/dl-item/file.bin',
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
      },
      payload,
    });
    const ok = await app.inject({ method: 'GET', url: '/download/dl-item/file.bin' });
    expect(ok.statusCode).toBe(200);
    expect(Buffer.from(ok.rawPayload).equals(payload)).toBe(true);
    expect(ok.headers['content-disposition']).toContain('attachment');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');

    const missing = await app.inject({ method: 'GET', url: '/download/dl-item/nope.bin' });
    expect(missing.statusCode).toBe(404);
    expect(typeof missing.json().error).toBe('string');
  });

  it('shows passive media inline, forces download of active or unknown types', async () => {
    const put = (name: string) =>
      app.inject({
        method: 'PUT',
        url: `/dl-inline/${name}`,
        headers: {
          authorization: AUTH,
          'content-type': 'application/octet-stream',
          'x-archive-auto-make-bucket': '1',
        },
        payload: Buffer.from('<svg onload=alert(1)></svg>'),
      });
    const disposition = async (name: string, query = '') => {
      const res = await app.inject({ method: 'GET', url: `/download/dl-inline/${name}${query}` });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      const csp = String(res.headers['content-security-policy']);
      expect(csp).toContain("default-src 'none'");
      expect(csp).not.toMatch(/script-src|unsafe-eval|\*/);
      const kind = String(res.headers['content-disposition']).split(';')[0];
      // Attachments get the sandbox; inline media cannot (opaque origin breaks 'self').
      expect(csp.includes('sandbox')).toBe(kind === 'attachment');
      // Only passive media is readable cross-origin, and only by the app origin (never `*`).
      const acao = res.headers['access-control-allow-origin'];
      if (kind === 'inline' && !query) expect(acao).toMatch(/^https?:\/\/[^*]+$/);
      if (kind === 'attachment') expect(acao).toBeUndefined();
      return kind;
    };
    for (const name of ['a.png', 'a.JPG', 'a.gif', 'a.webp', 'a.mp3', 'a.wav', 'a.mp4', 'a.webm', 'a.txt']) {
      await put(name);
      expect(await disposition(name), name).toBe('inline');
    }
    // Anything that can run script or load other resources, and anything unknown, downloads.
    for (const name of ['a.svg', 'a.html', 'a.htm', 'a.xml', 'a.json', 'a.pdf', 'a.js', 'a.bin', 'noext', 'a.png.html']) {
      await put(name);
      expect(await disposition(name), name).toBe('attachment');
    }
    // An explicit download link still downloads a displayable file.
    expect(await disposition('a.png', '?download=1')).toBe('attachment');
  });
});

describe('identifier validation (archive.org S3 rule, CONTRACT §1/§6)', () => {
  it('rejects an identifier beginning with . _ or - on make-bucket', async () => {
    for (const id of ['.hidden', '_private', '-dash']) {
      const res = await app.inject({
        method: 'PUT',
        url: `/${id}`,
        headers: { authorization: AUTH, 'content-type': 'application/octet-stream' },
      });
      expect(res.statusCode, id).toBe(400);
      expect(res.body, id).toContain('<Code>InvalidURI</Code>');
    }
  });

  it('rejects a leading-dash identifier on upload too', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/-bad/file.txt',
      headers: {
        authorization: AUTH,
        'content-type': 'application/octet-stream',
        'x-archive-auto-make-bucket': '1',
      },
      payload: 'hi',
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('<Code>InvalidURI</Code>');
  });

  it('accepts a normal identifier and a @user-item identifier', async () => {
    for (const id of ['good-item', '@someuser']) {
      const res = await app.inject({
        method: 'PUT',
        url: `/${encodeURIComponent(id)}`,
        headers: { authorization: AUTH, 'content-type': 'application/octet-stream' },
      });
      expect(res.statusCode, id).toBe(200);
    }
  });
});

describe('healthz stays green', () => {
  it('serves /healthz unchanged', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', engine: 'items' });
  });
});

async function streamToBuffer(store: LocalFsBlobStore, sha: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of await store.get(sha)) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

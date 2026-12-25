import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { downloadTokenExpiry, loadConfig, signLockedFileToken, signStaffFileToken } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { buildFilesXml, buildMetaXml, ITEM_XML_MAX_FILES, xmlEscape } from '../native/itemXml.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';

/**
 * The two generated catalog files, `{id}_meta.xml` and `{id}_files.xml`: written on request from
 * what `/metadata` reports, listed there with `source: "metadata"`, served by `/download` under
 * the item's own access rules, and never accepted as an upload.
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
const roots: string[] = [];
const payload = Buffer.from('some stored bytes');

const HOSTILE_TITLE = 'a ]]> b & c <script>alert(1)</script> "q" \'s\' \u0000\u0001\u000b\u001f￾ end';
const HOSTILE_NAME = 'dir/x"><file name="evil" & ]]>\u0007.txt';

const md5 = (b: Buffer | string): string => createHash('md5').update(b).digest('hex');
const sha1 = (b: Buffer | string): string => createHash('sha1').update(b).digest('hex');

/** Undo {@link xmlEscape}'s entities (the only ones the generated files ever contain). */
function unescape(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * A strict reading of the narrow shape the generated files have. Throws on anything else: a stray
 * `<`, a bare `&`, a character XML cannot carry, an unbalanced element.
 */
function parseElements(body: string, root: string): string {
  // eslint-disable-next-line no-control-regex
  expect(body).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/);
  expect(body.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, '')).not.toContain('&');
  const m = new RegExp(`^<\\?xml version="1\\.0" encoding="UTF-8"\\?>\\n<${root}>\\n([\\s\\S]*)</${root}>\\n$`).exec(body);
  if (!m) throw new Error(`not a <${root}> document`);
  return m[1]!;
}

function parseMeta(body: string): Array<[string, string]> {
  const inner = parseElements(body, 'metadata');
  const out: Array<[string, string]> = [];
  const line = /^ {2}<([A-Za-z_][\w.-]*)>([^<>]*)<\/\1>\n/;
  let rest = inner;
  while (rest !== '') {
    const m = line.exec(rest);
    if (!m) throw new Error(`unexpected content: ${rest.slice(0, 80)}`);
    out.push([m[1]!, unescape(m[2]!)]);
    rest = rest.slice(m[0].length);
  }
  return out;
}

function parseFiles(body: string): Array<{ name: string; source: string; fields: Record<string, string> }> {
  const inner = parseElements(body, 'files');
  const out: Array<{ name: string; source: string; fields: Record<string, string> }> = [];
  const open = /^ {2}<file name="([^"<>]*)" source="([^"<>]*)">\n/;
  const field = /^ {4}<([a-z0-9]+)>([^<>]*)<\/\1>\n/;
  let rest = inner;
  while (rest !== '') {
    const m = open.exec(rest);
    if (!m) throw new Error(`unexpected content: ${rest.slice(0, 80)}`);
    rest = rest.slice(m[0].length);
    const fields: Record<string, string> = {};
    for (let f = field.exec(rest); f; f = field.exec(rest)) {
      fields[f[1]!] = unescape(f[2]!);
      rest = rest.slice(f[0].length);
    }
    if (!rest.startsWith('  </file>\n')) throw new Error(`unclosed file: ${rest.slice(0, 80)}`);
    rest = rest.slice('  </file>\n'.length);
    out.push({ name: unescape(m[1]!), source: unescape(m[2]!), fields });
  }
  return out;
}

interface Harness {
  app: FastifyInstance;
  repo: InMemoryItemRepository;
}

/** The catalog files are an operator's choice (`IA_ITEM_XML`), off unless set: most tests turn it on. */
async function harness(itemXml: 'on' | 'off' | 'unset' = 'on'): Promise<Harness> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-item-xml-'));
  roots.push(dir);
  const blobStore = new LocalFsBlobStore(dir);
  const repo = new InMemoryItemRepository();
  const verifier = new InMemoryKeypairVerifier();
  verifier.addKey('AK_A', 'SK_A', { userId: 'user-A', role: 'uploader', scopes: ['upload'] });
  verifier.addKey('AK_B', 'SK_B', { userId: 'user-B', role: 'uploader', scopes: ['upload'] });
  const sealed = await blobStore.put(Readable.from(payload));
  const addFile = (identifier: string, filename: string, extra: Record<string, unknown> = {}) =>
    repo.putFileRevision({
      identifier,
      filename,
      source: 'original',
      sha256: sealed.sha256,
      md5: sealed.md5,
      sha1: sealed.sha1,
      size: BigInt(sealed.size),
      ...extra,
    });

  await repo.ensureItem({
    identifier: 'pub',
    mediatype: 'audio',
    visibility: 'public',
    createdById: 'user-A',
    metadata: {
      title: [HOSTILE_TITLE],
      subject: ['one', 'two & three'],
      description: ['line one\nline two\ttabbed'],
      'bad key<x>': ['never an element'],
      '1starts-with-digit': ['never an element'],
    },
    createIfAbsent: true,
  });
  await addFile('pub', 'track.flac', {
    format: 'Flac',
    mtime: new Date(1686052615000),
    fileMeta: { title: 'Song <1> & "two"', track: '01', length: '246.86' },
  });
  await addFile('pub', HOSTILE_NAME);

  await repo.ensureItem({
    identifier: 'priv',
    mediatype: 'data',
    visibility: 'private',
    createdById: 'user-A',
    metadata: { title: ['Top Secret'] },
    createIfAbsent: true,
  });
  await addFile('priv', 'file.bin');

  const env = itemXml === 'unset' ? baseEnv : { ...baseEnv, IA_ITEM_XML: itemXml };
  const app = buildServer(loadConfig(env), { blobStore, repo, keypairVerifier: verifier });
  return { app, repo };
}

let h: Harness;
beforeEach(async () => {
  h = await harness();
});

afterAll(async () => {
  await Promise.all(roots.map((r) => fs.rm(r, { recursive: true, force: true })));
});

const get = (url: string, authorization?: string, headers: Record<string, string> = {}) =>
  h.app.inject({ method: 'GET', url, headers: authorization ? { authorization, ...headers } : headers });

describe('xmlEscape', () => {
  it('neutralises markup, CDATA ends and quotes, and drops what XML cannot carry', () => {
    expect(xmlEscape(']]> & <a b="c"> \'')).toBe(']]&gt; &amp; &lt;a b=&quot;c&quot;&gt; &apos;');
    expect(xmlEscape('a\u0000b\u0008c\u000bd\u001fe￾f￿g')).toBe('abcdefg');
    expect(xmlEscape('tab\tnl\ncr\r')).toBe('tab&#9;nl&#10;cr&#13;');
    // A lone surrogate is dropped; a real pair (an emoji) is kept.
    expect(xmlEscape('x\ud800y\udc00z')).toBe('xyz');
    expect(xmlEscape('ok 😀')).toBe('ok 😀');
  });

  it('never lets a key become an element unless it is a plain name', () => {
    const xml = buildMetaXml({ identifier: 'i', 'a b': 'x', 'a><b': 'x', xmlthing: 'x', ok_key: 'y', nested: { a: 1 } });
    expect(parseMeta(xml)).toEqual([
      ['identifier', 'i'],
      ['ok_key', 'y'],
    ]);
  });

  it('writes only the known per-file fields', () => {
    const xml = buildFilesXml([{ name: 'a', source: 'original', size: '1', sha256: 'f'.repeat(64), storageKey: 'blobs/x', downloads: 3 }]);
    expect(parseFiles(xml)).toEqual([{ name: 'a', source: 'original', fields: { size: '1' } }]);
  });
});

describe('/metadata lists the generated files', () => {
  it('names both with source "metadata", format "Metadata" and a time — nothing that needs building', async () => {
    const body = (await get('/metadata/pub')).json();
    const names = body.files.map((f: { name: string }) => f.name);
    expect(names).toEqual(['track.flac', HOSTILE_NAME, 'pub_files.xml', 'pub_meta.xml']);
    expect(body.files_count).toBe(4);
    // The item's size stays the stored files only (CONTRACT §6.1).
    expect(body.item_size).toBe(payload.length * 2);

    for (const name of ['pub_meta.xml', 'pub_files.xml']) {
      const entry = body.files.find((f: { name: string }) => f.name === name);
      // No size and no digests: the file is not written until someone downloads it.
      expect(Object.keys(entry).sort()).toEqual(['format', 'mtime', 'name', 'source']);
      expect(entry).toMatchObject({ source: 'metadata', format: 'Metadata' });
      expect(entry.mtime).toMatch(/^\d+$/);
      expect((await get(`/download/pub/${name}`)).statusCode).toBe(200);
    }
  });

  it('lists them for an item with no files at all', async () => {
    await h.repo.ensureItem({ identifier: 'empty', mediatype: 'data', visibility: 'public', createIfAbsent: true });
    const body = (await get('/metadata/empty')).json();
    expect(body.files.map((f: { name: string }) => f.name)).toEqual(['empty_files.xml', 'empty_meta.xml']);
    expect(body.item_size).toBe(0);
  });
});

describe('an item with too many files gets neither', () => {
  it('lists and serves them at the limit, and not one file past it', async () => {
    const stored = (await h.repo.getItem('pub'))!.files.get('track.flac')!.currentRevision!;
    await h.repo.ensureItem({ identifier: 'big', mediatype: 'data', visibility: 'public', createIfAbsent: true });
    const add = (n: number) =>
      h.repo.putFileRevision({
        identifier: 'big',
        filename: `f${n}.bin`,
        source: 'original',
        sha256: stored.sha256,
        md5: stored.md5,
        sha1: stored.sha1,
        size: stored.size,
      });
    for (let n = 0; n < ITEM_XML_MAX_FILES; n += 1) await add(n);

    const atLimit = (await get('/metadata/big')).json();
    expect(atLimit.files_count).toBe(ITEM_XML_MAX_FILES + 2);
    const listing = await get('/download/big/big_files.xml');
    expect(listing.statusCode).toBe(200);
    expect(parseFiles(listing.body)).toHaveLength(ITEM_XML_MAX_FILES + 2);

    await add(ITEM_XML_MAX_FILES);
    const over = (await get('/metadata/big')).json();
    expect(over.files_count).toBe(ITEM_XML_MAX_FILES + 1);
    expect(over.files.some((f: { source: string }) => f.source === 'metadata')).toBe(false);
    for (const name of ['big_files.xml', 'big_meta.xml']) {
      const res = await get(`/download/big/${name}`);
      expect(res.statusCode).toBe(404);
      expect(res.body).toBe((await get('/download/big/no-such-file.bin')).body);
    }
  }, 60_000);
});

describe('off unless the operator turns it on (IA_ITEM_XML)', () => {
  for (const setting of ['unset', 'off'] as const) {
    describe(`IA_ITEM_XML ${setting}`, () => {
      beforeEach(async () => {
        h = await harness(setting);
      });

      it('/metadata lists only the stored files', async () => {
        const body = (await get('/metadata/pub')).json();
        expect(body.files.map((f: { name: string }) => f.name)).toEqual(['track.flac', HOSTILE_NAME]);
        expect(body.files_count).toBe(2);
        expect(body.item_size).toBe(payload.length * 2);
      });

      it('/download has no such files', async () => {
        const missing = await get('/download/pub/no-such-file.bin');
        for (const name of ['pub_meta.xml', 'pub_files.xml']) {
          const res = await get(`/download/pub/${name}`);
          expect(res.statusCode).toBe(404);
          expect(res.body).toBe(missing.body);
          expect((await get(`/download/priv/${name.replace('pub', 'priv')}`, AUTH_A)).statusCode).toBe(404);
        }
      });

      it('still refuses an upload under either name, so turning it on later never collides', async () => {
        for (const name of ['pub_meta.xml', 'pub_files.xml']) {
          const res = await h.app.inject({
            method: 'PUT',
            url: `/pub/${name}`,
            headers: { authorization: AUTH_A, 'content-type': 'application/octet-stream' },
            payload: '<metadata/>',
          });
          expect(res.statusCode).toBe(403);
          expect((await h.repo.getItem('pub'))!.files.has(name)).toBe(false);
        }
      });

      it('hides nothing: a file stored under one of the names before the rule is listed and served as it is', async () => {
        const stored = (await h.repo.getItem('pub'))!.files.get('track.flac')!.currentRevision!;
        await h.repo.putFileRevision({
          identifier: 'pub',
          filename: 'pub_meta.xml',
          source: 'original',
          sha256: stored.sha256,
          md5: stored.md5,
          sha1: stored.sha1,
          size: stored.size,
        });
        const body = (await get('/metadata/pub')).json();
        expect(body.files.find((f: { name: string }) => f.name === 'pub_meta.xml')).toMatchObject({
          source: 'original',
          md5: stored.md5,
        });
        const res = await get('/download/pub/pub_meta.xml');
        expect(res.statusCode).toBe(200);
        expect(res.rawPayload.equals(payload)).toBe(true);
      });
    });
  }
});

describe('GET /download/{id}/{id}_meta.xml', () => {
  it('is the metadata /metadata reports, hostile values intact and inert', async () => {
    const res = await get('/download/pub/pub_meta.xml');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/xml');
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['etag']).toBe(`"${md5(res.rawPayload)}"`);
    expect(res.body).not.toContain('<script>');
    expect(res.body).not.toContain(']]>');

    const pairs = parseMeta(res.body);
    expect(pairs.slice(0, 2)).toEqual([
      ['identifier', 'pub'],
      ['mediatype', 'audio'],
    ]);
    // Control characters XML cannot carry are gone; everything else reads back as written.
    expect(pairs).toContainEqual(['title', 'a ]]> b & c <script>alert(1)</script> "q" \'s\'  end']);
    expect(pairs.filter(([k]) => k === 'subject')).toEqual([
      ['subject', 'one'],
      ['subject', 'two & three'],
    ]);
    expect(pairs).toContainEqual(['description', 'line one\nline two\ttabbed']);
    expect(res.body).not.toContain('never an element');

    // Nothing beyond /metadata's `metadata` object: every element is one of its keys.
    const metadata = (await get('/metadata/pub')).json().metadata as Record<string, unknown>;
    for (const [key] of pairs) expect(Object.keys(metadata)).toContain(key);
    expect(res.body).not.toContain('user-A');
  });

  it('answers HEAD and a byte range like a stored file', async () => {
    const full = await get('/download/pub/pub_meta.xml');
    const head = await h.app.inject({ method: 'HEAD', url: '/download/pub/pub_meta.xml' });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe(String(full.rawPayload.length));
    const part = await get('/download/pub/pub_meta.xml', undefined, { range: 'bytes=2-11' });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 2-11/${full.rawPayload.length}`);
    expect(part.rawPayload.equals(full.rawPayload.subarray(2, 12))).toBe(true);
  });
});

describe('GET /download/{id}/{id}_files.xml', () => {
  it('lists every file /metadata lists, with its digests and descriptive fields', async () => {
    const res = await get('/download/pub/pub_files.xml');
    expect(res.statusCode).toBe(200);
    const files = parseFiles(res.body);
    expect(files.map((f) => f.name)).toEqual(['track.flac', 'dir/x"><file name="evil" & ]]>.txt', 'pub_files.xml', 'pub_meta.xml']);

    expect(files[0]).toEqual({
      name: 'track.flac',
      source: 'original',
      fields: {
        mtime: '1686052615',
        size: String(payload.length),
        md5: md5(payload),
        sha1: sha1(payload),
        format: 'Flac',
        title: 'Song <1> & "two"',
        track: '01',
        length: '246.86',
      },
    });

    // The two catalog files are named, with their format and nothing else: writing one never
    // means writing the other, and a file cannot hold its own digest.
    expect(files[2]).toEqual({ name: 'pub_files.xml', source: 'metadata', fields: { format: 'Metadata' } });
    expect(files[3]).toEqual({ name: 'pub_meta.xml', source: 'metadata', fields: { format: 'Metadata' } });
    // No internal content address.
    expect(res.body).not.toContain('sha256');
  });

  it('gives the same bytes every time while nothing changes', async () => {
    const a = await get('/download/pub/pub_files.xml');
    await new Promise((r) => setTimeout(r, 5));
    const b = await get('/download/pub/pub_files.xml');
    expect(b.rawPayload.equals(a.rawPayload)).toBe(true);
  });
});

describe('the generated files follow the item', () => {
  it('private: only the owner; everyone else gets the same 404 as a missing item', async () => {
    for (const name of ['priv_meta.xml', 'priv_files.xml']) {
      const owner = await get(`/download/priv/${name}`, AUTH_A);
      expect(owner.statusCode).toBe(200);
      expect(owner.headers['cache-control']).toBe('private, no-store');
      const missing = await get(`/download/nope/nope${name.slice(4)}`);
      for (const res of [await get(`/download/priv/${name}`), await get(`/download/priv/${name}`, AUTH_B)]) {
        expect(res.statusCode).toBe(404);
        expect(res.body).toBe(missing.body);
        expect(res.body).not.toContain('Top Secret');
      }
    }
  });

  it('private: a link signed for one file does not open the catalog', async () => {
    const exp = downloadTokenExpiry(Math.floor(Date.now() / 1000));
    for (const name of ['priv_meta.xml', 'priv_files.xml']) {
      for (const sign of [signLockedFileToken, signStaffFileToken]) {
        const token = sign({ identifier: 'priv', filename: name, exp }, baseEnv.IA_AUTH_SECRET);
        const res = await get(`/download/priv/${name}?token=${encodeURIComponent(token)}`);
        expect(res.statusCode).toBe(404);
        expect(res.body).not.toContain('Top Secret');
        expect(res.body).not.toContain('file.bin');
      }
    }
    // The same kind of link still opens the one stored file it was signed for.
    const token = signLockedFileToken({ identifier: 'priv', filename: 'file.bin', exp }, baseEnv.IA_AUTH_SECRET);
    expect((await get(`/download/priv/file.bin?token=${encodeURIComponent(token)}`)).statusCode).toBe(200);
  });

  it('darkened: 451, never the XML', async () => {
    expect(h.repo.setDarkenedAt('pub', new Date())).toBe(true);
    for (const name of ['pub_meta.xml', 'pub_files.xml']) {
      const res = await get(`/download/pub/${name}`);
      expect(res.statusCode).toBe(451);
      expect(res.body).not.toContain('<metadata>');
      expect(res.body).not.toContain('<files>');
    }
  });

  it('not served under another item or a look-alike name', async () => {
    expect((await get('/download/pub/priv_meta.xml')).statusCode).toBe(404);
    expect((await get('/download/pub/sub/pub_meta.xml')).statusCode).toBe(404);
    expect((await get('/download/pub/pub_meta.sqlite')).statusCode).toBe(404);
    expect((await get('/download/pub/pub_archive.torrent')).statusCode).toBe(404);
  });
});

describe('the two names are reserved', () => {
  it('refuses an upload under either name, and stores nothing', async () => {
    for (const name of ['pub_meta.xml', 'pub_files.xml']) {
      const res = await h.app.inject({
        method: 'PUT',
        url: `/pub/${name}`,
        headers: { authorization: AUTH_A, 'content-type': 'application/octet-stream' },
        payload: '<metadata><title>forged</title></metadata>',
      });
      expect(res.statusCode).toBe(403);
      expect(res.body).toContain('<Code>AccessDenied</Code>');
      expect((await h.repo.getItem('pub'))!.files.has(name)).toBe(false);
      expect((await get(`/download/pub/${name}`)).body).not.toContain('forged');
    }
  });

  it('still accepts a file that merely ends the same way', async () => {
    const res = await h.app.inject({
      method: 'PUT',
      url: '/pub/book_meta.xml',
      headers: { authorization: AUTH_A, 'content-type': 'application/octet-stream' },
      payload: '<x/>',
    });
    expect(res.statusCode).toBe(200);
  });

  it('a stored file already under a reserved name is neither listed twice nor served', async () => {
    const stored = (await h.repo.getItem('pub'))!.files.get('track.flac')!.currentRevision!;
    await h.repo.putFileRevision({
      identifier: 'pub',
      filename: 'pub_meta.xml',
      source: 'original',
      sha256: stored.sha256,
      md5: stored.md5,
      sha1: stored.sha1,
      size: stored.size,
    });
    const body = (await get('/metadata/pub')).json();
    const entries = body.files.filter((f: { name: string }) => f.name === 'pub_meta.xml');
    expect(entries).toHaveLength(1);
    expect(entries[0].source).toBe('metadata');
    expect((await get('/download/pub/pub_meta.xml')).body).toContain('<metadata>');
  });
});

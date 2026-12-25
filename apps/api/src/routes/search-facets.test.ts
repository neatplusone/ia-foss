import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { InMemoryKeypairVerifier } from '../ias3/auth.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * `/advancedsearch.php?facet=true` — the mediatype facet counts for the search rail, emitted in
 * Solr's `facet_counts.facet_fields.mediatype` shape ([value, count, …]). Opt-in: an ordinary query
 * (no `facet`) omits the block entirely.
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
afterEach(async () => {
  await Promise.all(roots.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function makeServer(repo: InMemoryItemRepository): Promise<FastifyInstance> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-search-test-'));
  roots.push(dir);
  return buildServer(loadConfig(baseEnv), {
    blobStore: new LocalFsBlobStore(dir),
    repo,
    keypairVerifier: new InMemoryKeypairVerifier(),
  });
}

async function seed(repo: InMemoryItemRepository): Promise<void> {
  const rows: [string, string, 'public' | 'private'][] = [
    ['t1', 'texts', 'public'],
    ['t2', 'texts', 'public'],
    ['a1', 'audio', 'public'],
    ['secret', 'texts', 'private'],
  ];
  for (const [id, mt, vis] of rows) {
    await repo.ensureItem({ identifier: id, mediatype: mt, visibility: vis, createIfAbsent: true });
  }
}

/** Fold Solr's flat [value, count, …] array into a map. */
function toMap(flat: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (Array.isArray(flat)) for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]] = flat[i + 1];
  return out;
}

describe('GET /advancedsearch.php facet counts', () => {
  it('returns facet_counts.facet_fields.mediatype when facet=true (private excluded)', async () => {
    const repo = new InMemoryItemRepository();
    await seed(repo);
    const app = await makeServer(repo);
    const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*&facet=true' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { facet_counts?: { facet_fields?: { mediatype?: unknown } } };
    expect(toMap(body.facet_counts?.facet_fields?.mediatype)).toEqual({ texts: 2, audio: 1 });
    await app.close();
  });

  it('omits facet_counts when facet is not requested', async () => {
    const repo = new InMemoryItemRepository();
    await seed(repo);
    const app = await makeServer(repo);
    const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as Record<string, unknown>).facet_counts).toBeUndefined();
    await app.close();
  });

  it('facets ignore the mediatype clause (every type still reported)', async () => {
    const repo = new InMemoryItemRepository();
    await seed(repo);
    const app = await makeServer(repo);
    const res = await app.inject({
      method: 'GET',
      url: '/advancedsearch.php?q=mediatype%3Aaudio&facet=true',
    });
    const body = res.json() as { facet_counts?: { facet_fields?: { mediatype?: unknown } } };
    // numFound is scoped to audio, but the facet rail still shows texts too.
    expect(toMap(body.facet_counts?.facet_fields?.mediatype)).toEqual({ texts: 2, audio: 1 });
    await app.close();
  });
});

type Doc = Record<string, unknown>;
const docsOf = (res: { json: () => unknown }): Doc[] =>
  ((res.json() as { response?: { docs?: Doc[] } }).response?.docs ?? []);

describe('GET /advancedsearch.php — addeddate (archived date) projection', () => {
  async function seedDated(repo: InMemoryItemRepository): Promise<void> {
    await repo.ensureItem({
      identifier: 'dated',
      mediatype: 'texts',
      visibility: 'public',
      metadata: { title: ['Dated'], publicdate: ['2026-11-12 00:00:00'] },
      createIfAbsent: true,
    });
  }

  it('emits addeddate on the default doc (no fl)', async () => {
    const repo = new InMemoryItemRepository();
    await seedDated(repo);
    const app = await makeServer(repo);
    const res = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*' });
    const doc = docsOf(res).find((d) => d.identifier === 'dated')!;
    expect(doc.addeddate).toBe('2026-11-12 00:00:00');
    await app.close();
  });

  it('projects addeddate when requested via the fl[] whitelist (and nothing else)', async () => {
    const repo = new InMemoryItemRepository();
    await seedDated(repo);
    const app = await makeServer(repo);
    const res = await app.inject({
      method: 'GET',
      url: '/advancedsearch.php?q=*:*&fl%5B%5D=identifier&fl%5B%5D=addeddate',
    });
    const doc = docsOf(res).find((d) => d.identifier === 'dated')!;
    expect(doc).toEqual({ identifier: 'dated', addeddate: '2026-11-12 00:00:00' });
    await app.close();
  });
});

describe('description summary (fl[]=description)', () => {
  async function seedDescribed(repo: InMemoryItemRepository): Promise<void> {
    await repo.ensureItem({
      identifier: 'described',
      mediatype: 'texts',
      visibility: 'public',
      metadata: {
        title: ['Described'],
        description: [
          '<p>Tom &amp; Jerry, <a href="https://example.org/">a <b>cartoon</b></a>.</p>\n' +
            '<script>alert("x")</script><p>Second paragraph.</p>',
          'a second value that is not used',
        ],
      },
      createIfAbsent: true,
    });
    await repo.ensureItem({
      identifier: 'long',
      mediatype: 'texts',
      visibility: 'public',
      metadata: { title: ['Long'], description: [`<div>${'lorem ipsum dolor '.repeat(200)}</div>`] },
      createIfAbsent: true,
    });
    await repo.ensureItem({
      identifier: 'plain',
      mediatype: 'texts',
      visibility: 'public',
      metadata: { title: ['Plain'] },
      createIfAbsent: true,
    });
  }

  it('returns a plain-text description only when asked for, and omits it when there is none', async () => {
    const repo = new InMemoryItemRepository();
    await seedDescribed(repo);
    const app = await makeServer(repo);
    const res = await app.inject({
      method: 'GET',
      url: '/advancedsearch.php?q=*:*&fl%5B%5D=identifier&fl%5B%5D=description',
    });
    const docs = docsOf(res);
    expect(docs.find((d) => d.identifier === 'described')).toEqual({
      identifier: 'described',
      description: 'Tom & Jerry, a cartoon . Second paragraph.',
    });
    expect(docs.find((d) => d.identifier === 'plain')).toEqual({ identifier: 'plain' });
    const long = docs.find((d) => d.identifier === 'long')!.description as string;
    expect(long.length).toBeLessThanOrEqual(301);
    expect(long.endsWith('\u2026')).toBe(true);
    expect(long).not.toContain('<');
    await app.close();
  });

  it('is also returned for a word search, any order', async () => {
    const repo = new InMemoryItemRepository();
    await seedDescribed(repo);
    const app = await makeServer(repo);
    for (const extra of ['', '&sort=-downloads', '&sort=-addeddate']) {
      const res = await app.inject({
        method: 'GET',
        url: `/advancedsearch.php?q=described&fl%5B%5D=identifier&fl%5B%5D=description${extra}`,
      });
      expect(docsOf(res)).toEqual([
        { identifier: 'described', description: 'Tom & Jerry, a cartoon . Second paragraph.' },
      ]);
    }
    await app.close();
  });

  it('leaves the default doc and other field selections without it', async () => {
    const repo = new InMemoryItemRepository();
    await seedDescribed(repo);
    const app = await makeServer(repo);
    const plain = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*' });
    for (const d of docsOf(plain)) expect(d).not.toHaveProperty('description');
    const picked = await app.inject({
      method: 'GET',
      url: '/advancedsearch.php?q=*:*&fl%5B%5D=identifier&fl%5B%5D=title',
    });
    expect(docsOf(picked).find((d) => d.identifier === 'described')).toEqual({
      identifier: 'described',
      title: 'Described',
    });
    await app.close();
  });
});

describe('query splitting and extra facet fields', () => {
  it('splits AND outside quotes and parentheses, and opens a parenthesised list', async () => {
    const { parseQuery } = await import('./search.js');
    expect(parseQuery('(alice AND subject:"x") AND mediatype:texts')).toEqual({
      mediatype: 'texts',
      fields: [{ key: 'subject', value: 'x' }],
      text: 'alice',
    });
    expect(parseQuery('subject:"Salt AND Pepper" AND year:1999')).toEqual({
      fields: [{ key: 'subject', value: 'Salt AND Pepper' }],
      year: 1999,
    });
    expect(parseQuery('(alice)')).toEqual({ text: 'alice' });
    // Hostile input: a huge run of spaces parses quickly, and an over-long query matches nothing.
    const t0 = Date.now();
    expect(parseQuery('a' + ' '.repeat(3900) + 'b').text).toBeDefined();
    expect(parseQuery('x'.repeat(5000))).toEqual({ year: 0 });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(parseQuery('creator:(lewis carroll)')).toEqual({ fields: [{ key: 'creator', value: 'lewis carroll' }] });
  });

  it('returns value counts only for the fields asked for', async () => {
    const repo = new InMemoryItemRepository();
    await repo.ensureItem({ identifier: 'a', mediatype: 'texts', visibility: 'public', metadata: { subject: ['Maps'], date: ['1900'] }, createIfAbsent: true });
    await repo.ensureItem({ identifier: 'b', mediatype: 'texts', visibility: 'private', metadata: { subject: ['Maps'] }, createIfAbsent: true });
    const app = await makeServer(repo);
    const plain = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*&facet=true&output=json' });
    expect(Object.keys(plain.json().facet_counts.facet_fields)).toEqual(['mediatype']);
    const more = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*&facet=true&facet.field=subject&facet.field=year&facet.field=secret&output=json' });
    expect(more.json().facet_counts.facet_fields).toEqual({ mediatype: ['texts', 1], subject: ['Maps', 1], year: ['1900', 1] });
    const none = await app.inject({ method: 'GET', url: '/advancedsearch.php?q=*:*&facet.field=subject&output=json' });
    expect(none.json().facet_counts).toBeUndefined();
  });
});

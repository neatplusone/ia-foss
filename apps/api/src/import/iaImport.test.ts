import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import { InMemoryItemRepository } from '../repo/memory.js';
import {
  IaItemNotFoundError,
  SsrfBlockedError,
  downloadUrl,
  fetchIaMetadata,
  isArchiveOrgUrl,
  mapIaMetadata,
  planImport,
  runImport,
  type IaMetadata,
  type ImportPlan,
} from './iaImport.js';

/**
 * Unit tests for `import-ia` (src/import/iaImport.ts). NO real archive.org file bytes are fetched:
 *   - mapIaMetadata + planImport run against in-repo FIXTURES (real archive.org /metadata, with
 *     third-party PII redacted; the LibriVox one trimmed from 347 files to a representative subset).
 *   - runImport runs against an in-memory repo + a real temp blob store + a FAKE in-memory fetch.
 */

const md5 = (b: Buffer): string => createHash('md5').update(b).digest('hex');
const sha1 = (b: Buffer): string => createHash('sha1').update(b).digest('hex');
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

function loadFixture(name: string): Record<string, unknown> {
  const p = new URL(`./fixtures/${name}`, import.meta.url);
  return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
}

/** A fake fetch that returns one archive.org /metadata document (used to exercise fetchIaMetadata). */
function serveMetadata(doc: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(doc), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

/** Build an IaMetadata from a fixture doc by round-tripping it through fetchIaMetadata + a fake fetch. */
async function fixtureMeta(name: string, identifier: string): Promise<IaMetadata> {
  return fetchIaMetadata(identifier, { fetchImpl: serveMetadata(loadFixture(name)) });
}

// ---------------------------------------------------------------------------
// mapIaMetadata — against the real (redacted) fixtures
// ---------------------------------------------------------------------------

describe('mapIaMetadata — ready-for-setup-non-window-store fixture', () => {
  it('maps identity, mediatype, visibility, dates and multivalued subject[]', async () => {
    const meta = await fixtureMeta(
      'ready-for-setup-non-window-store.metadata.json',
      'ready-for-setup-non-window-store',
    );
    const mapped = mapIaMetadata(meta);

    expect(mapped.identifier).toBe('ready-for-setup-non-window-store');
    expect(mapped.mediatype).toBe('software');
    expect(mapped.visibility).toBe('public');

    // Multivalued subject preserved as an ordered array.
    expect(mapped.metadata.subject).toEqual(['moto', 'ready for assistant', 'software']);
    // Scalar collection normalized to a one-element array.
    expect(mapped.metadata.collection).toEqual(['open_source_software']);
    // Dates kept.
    expect(mapped.metadata.publicdate).toEqual(['2023-12-01 08:42:51']);
    expect(mapped.metadata.addeddate).toEqual(['2023-12-01 08:42:51']);
    expect(mapped.metadata.title).toEqual([
      'Moto/Motorola Ready For / Smart Connect  Setup Non Windows store',
    ]);

    // identifier/mediatype are top-level only, never metadata rows.
    expect(mapped.metadata.identifier).toBeUndefined();
    expect(mapped.metadata.mediatype).toBeUndefined();
    // archive.org-internal / PII keys dropped.
    expect(mapped.metadata.uploader).toBeUndefined();
    expect(mapped.metadata.curation).toBeUndefined();
    expect(mapped.metadata.scanner).toBeUndefined();
  });
});

describe('mapIaMetadata — in_chancery LibriVox fixture', () => {
  it('maps multivalued collection[], licenseurl, creator, date; drops IA-internal + PII keys', async () => {
    const meta = await fixtureMeta('in_chancery_0709_librivox.metadata.json', 'in_chancery_0709_librivox');
    const mapped = mapIaMetadata(meta);

    expect(mapped.mediatype).toBe('audio');
    // Genuine multi-element collection array preserved in order.
    expect(mapped.metadata.collection).toEqual(['librivoxaudio', 'audio_bookspoetry']);
    expect(mapped.metadata.licenseurl).toEqual(['http://creativecommons.org/licenses/publicdomain/']);
    expect(mapped.metadata.creator).toEqual(['John Galsworthy']);
    expect(mapped.metadata.date).toEqual(['2007-09-08']);
    expect(mapped.metadata.language).toEqual(['eng']);

    // archive.org's semicolon-joined subject is a SCALAR — preserved verbatim as one value
    // (we do not invent a split; losslessness over cleverness).
    expect(mapped.metadata.subject).toEqual(['LibriVox; audiobook; fiction; forsyte saga']);

    // A metadata KEY literally named "source" is ordinary metadata, NOT confused with a file source.
    expect(mapped.metadata.source).toEqual(['Librivox recording of a public-domain text']);

    // Dropped: account identities / per-edit audit / moderation log / storage pointer (PII + internal).
    for (const k of ['uploader', 'updater', 'updatedate', 'curation', 'backup_location']) {
      expect(mapped.metadata[k], `expected ${k} dropped`).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// mapIaMetadata — email PII scrub (IA-FOSS privacy: never serve an uploader's email)
// ---------------------------------------------------------------------------

/** A synthetic archive.org /metadata doc carrying leaked emails in several keys. */
function metaWithEmails(): IaMetadata {
  return {
    identifier: 'pii-item',
    metadata: {
      identifier: 'pii-item',
      mediatype: 'texts',
      title: 'An Item',
      uploader: 'uploader@example.com', // denylisted key (dropped outright)
      // A bare email that slipped into an ordinary, non-denylisted key — scrub must catch it.
      contributor: ['Jane Doe', 'jdoe@example.com'],
      // Free text that merely CONTAINS an email — left intact by default (operator policy call).
      description: 'Questions? email help@example.org for access.',
    },
    files: [],
  };
}

describe('mapIaMetadata — email scrub (default on)', () => {
  it('drops the uploader key AND scrubs a bare email from any other key, keeping non-emails', () => {
    const mapped = mapIaMetadata(metaWithEmails());
    // Denylisted uploader is gone (pre-existing behavior).
    expect(mapped.metadata.uploader).toBeUndefined();
    // The exact-email value is removed from contributor; the real name survives.
    expect(mapped.metadata.contributor).toEqual(['Jane Doe']);
    // Free text containing an email is preserved by default (not mangled).
    expect(mapped.metadata.description).toEqual(['Questions? email help@example.org for access.']);
    expect(mapped.metadata.title).toEqual(['An Item']);
  });

  it('can be disabled (scrubEmails:false) to import verbatim', () => {
    const mapped = mapIaMetadata(metaWithEmails(), { scrubEmails: false });
    // uploader is still denylisted, but the contributor email is now preserved verbatim.
    expect(mapped.metadata.contributor).toEqual(['Jane Doe', 'jdoe@example.com']);
  });

  it('planImport scrubs by default and honors scrubEmails:false', () => {
    const onByDefault = planImport(metaWithEmails());
    expect(onByDefault.mapped.metadata.contributor).toEqual(['Jane Doe']);
    const off = planImport(metaWithEmails(), { scrubEmails: false });
    expect(off.mapped.metadata.contributor).toEqual(['Jane Doe', 'jdoe@example.com']);
  });
});

// ---------------------------------------------------------------------------
// planImport — selection, source mapping, totals, encoding
// ---------------------------------------------------------------------------

describe('planImport — ready-for fixture (sidecars skipped)', () => {
  it('selects the 8 original .exe files and skips every IA-generated sidecar + torrent', async () => {
    const meta = await fixtureMeta(
      'ready-for-setup-non-window-store.metadata.json',
      'ready-for-setup-non-window-store',
    );
    const all = planImport(meta);
    const originals = planImport(meta, { originalsOnly: true });

    expect(all.files.length).toBe(8);
    expect(all.files.every((f) => f.source === 'original')).toBe(true);
    // originals-only == all here (every real file is an original).
    expect(originals.files.length).toBe(8);

    const names = all.files.map((f) => f.name);
    expect(names).not.toContain('ready-for-setup-non-window-store_meta.xml');
    expect(names).not.toContain('ready-for-setup-non-window-store_files.xml');
    expect(names).not.toContain('ready-for-setup-non-window-store_meta.sqlite');
    expect(names).not.toContain('ready-for-setup-non-window-store_reviews.xml');
    expect(names).not.toContain('ready-for-setup-non-window-store_archive.torrent');

    // Download URLs are archive.org, path-encoded.
    expect(all.files[0]!.downloadUrl.startsWith('https://archive.org/download/')).toBe(true);
  });
});

describe('planImport — in_chancery fixture (originals-only vs all + source mapping)', () => {
  it('maps archive.org source → our original|derivative and filters originals-only', async () => {
    const meta = await fixtureMeta('in_chancery_0709_librivox.metadata.json', 'in_chancery_0709_librivox');
    const all = planImport(meta);
    const originals = planImport(meta, { originalsOnly: true });

    // 3 original (m4b, jpg, pdf) + 2 derivative (chocr.html.gz, djvu.txt); 3 metadata sidecars skipped.
    expect(all.files.length).toBe(5);
    expect(originals.files.length).toBe(3);

    const srcOf = (plan: ImportPlan, name: string) => plan.files.find((f) => f.name === name)?.source;
    expect(srcOf(all, 'ForsyteSaga2InChanceryPart1_librivox.m4b')).toBe('original');
    expect(srcOf(all, 'In_Chancery_1110.pdf')).toBe('original');
    expect(srcOf(all, 'In_Chancery_1110_chocr.html.gz')).toBe('derivative');
    expect(srcOf(all, 'In_Chancery_1110_djvu.txt')).toBe('derivative');

    // metadata-source sidecars are gone from both plans.
    expect(all.files.map((f) => f.name)).not.toContain('in_chancery_0709_librivox_archive.torrent');
    expect(all.files.map((f) => f.name)).not.toContain('in_chancery_0709_librivox_files.xml');

    // totalBytes is the Σ of advertised sizes as a decimal string (CONTRACT §1).
    expect(all.totalBytes).toBe('196829160'); // 196355097 + 71785 + 378323 + 22388 + 1567
    expect(originals.totalBytes).toBe('196805205'); // 196355097 + 71785 + 378323

    // A download URL for a real file.
    expect(srcOf(all, 'ForsyteSaga2InChanceryPart1_librivox.m4b') && all.files[0]).toBeTruthy();
    const m4b = all.files.find((f) => f.name === 'ForsyteSaga2InChanceryPart1_librivox.m4b')!;
    expect(m4b.downloadUrl).toBe(
      'https://archive.org/download/in_chancery_0709_librivox/ForsyteSaga2InChanceryPart1_librivox.m4b',
    );
    // md5/sha1 carried for verification, lowercased.
    expect(m4b.md5).toBe('9def2f84591510e2c415612de0184e00');
  });
});

describe('planImport — URL encoding of odd file names', () => {
  it('encodes each path segment (spaces, #, subdirs) but keeps the / separators', () => {
    const meta: IaMetadata = {
      identifier: 'weird id',
      metadata: { identifier: 'weird id', mediatype: 'data' },
      files: [{ name: 'sub dir/a b#c&d.txt', source: 'original', size: '3' }],
    };
    const plan = planImport(meta);
    expect(plan.files[0]!.downloadUrl).toBe(
      'https://archive.org/download/weird%20id/sub%20dir/a%20b%23c%26d.txt',
    );
  });

  it('downloadUrl() encodes identifier + each segment', () => {
    expect(downloadUrl('an id', 'a/b c.txt')).toBe('https://archive.org/download/an%20id/a/b%20c.txt');
  });
});

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

describe('SSRF guard', () => {
  it('admits archive.org + *.archive.org over https only', () => {
    expect(isArchiveOrgUrl('https://archive.org/metadata/x')).toBe(true);
    expect(isArchiveOrgUrl('https://ia800506.us.archive.org/0/items/x/f.bin')).toBe(true);
    expect(isArchiveOrgUrl('https://web.archive.org/web/x')).toBe(true);
    // Rejections.
    expect(isArchiveOrgUrl('http://archive.org/x')).toBe(false); // not https
    expect(isArchiveOrgUrl('https://evil.com/x')).toBe(false);
    expect(isArchiveOrgUrl('https://archive.org.evil.com/x')).toBe(false); // suffix spoof
    expect(isArchiveOrgUrl('https://notarchive.org/x')).toBe(false);
    expect(isArchiveOrgUrl('not a url')).toBe(false);
  });

  it('fetchIaMetadata refuses a non-archive.org base URL (before any fetch)', async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response('{}');
    }) as unknown as typeof fetch;
    await expect(
      fetchIaMetadata('x', { baseUrl: 'https://evil.example.com', fetchImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(called).toBe(false);
  });

  it('runImport blocks a byte GET to a non-archive.org host (records errored, never fetches)', async () => {
    const dir = await tempDir();
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(dir) };
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response('bytes');
    }) as unknown as typeof fetch;

    const badPlan: ImportPlan = {
      mapped: { identifier: 'x', mediatype: 'data', visibility: 'public', metadata: {} },
      files: [
        { name: 'f.bin', source: 'original', downloadUrl: 'https://evil.example.com/f.bin' },
      ],
      totalBytes: '0',
    };
    const res = await runImport(badPlan, deps, { fetchImpl, sleep: noSleep });
    expect(res.files[0]!.status).toBe('errored');
    expect(res.files[0]!.reason).toContain('non-archive.org');
    expect(called).toBe(false); // the guard fired before any fetch
  });
});

// ---------------------------------------------------------------------------
// fetchIaMetadata — not-found handling
// ---------------------------------------------------------------------------

describe('fetchIaMetadata — not found', () => {
  it('throws IaItemNotFoundError for an empty ({}) body', async () => {
    await expect(fetchIaMetadata('ghost', { fetchImpl: serveMetadata({}) })).rejects.toBeInstanceOf(
      IaItemNotFoundError,
    );
  });

  it('throws IaItemNotFoundError on a 404', async () => {
    const fetchImpl = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
    await expect(fetchIaMetadata('ghost', { fetchImpl, sleep: noSleep })).rejects.toBeInstanceOf(
      IaItemNotFoundError,
    );
  });
});

// ---------------------------------------------------------------------------
// runImport — fake fetch + real temp blob store + in-memory repo
// ---------------------------------------------------------------------------

interface SynthFile {
  name: string;
  bytes: Buffer;
  source: 'original' | 'derivative';
  /** Override the advertised md5 (to simulate tampering). */
  advertisedMd5?: string;
  format?: string;
  /** archive.org's own date for the file (unix seconds). */
  mtime?: string;
  /** Anything else archive.org says about the file, sent as it is (may be hostile). */
  extra?: Record<string, unknown>;
}

/** A fake archive.org serving ONE item's /metadata + /download/<id>/<name>. */
function fakeArchive(
  identifier: string,
  mediatype: string,
  files: SynthFile[],
  opts: { downloadStatus?: (name: string, attempt: number) => { status: number; retryAfter?: string } } = {},
): { fetch: typeof fetch; downloadAttempts: () => Record<string, number> } {
  const attempts: Record<string, number> = {};
  const fetchFn = (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.pathname === `/metadata/${identifier}`) {
      return new Response(
        JSON.stringify({
          metadata: { identifier, mediatype, title: 'Synth Item', subject: ['a', 'b'] },
          files: files.map((f) => ({
            name: f.name,
            source: f.source,
            size: String(f.bytes.length),
            md5: f.advertisedMd5 ?? md5(f.bytes),
            sha1: sha1(f.bytes),
            ...(f.format ? { format: f.format } : {}),
            ...(f.mtime ? { mtime: f.mtime } : {}),
            ...(f.extra ?? {}),
          })),
          files_count: files.length,
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    const prefix = `/download/${identifier}/`;
    if (url.pathname.startsWith(prefix)) {
      const name = decodeURIComponent(url.pathname.slice(prefix.length));
      attempts[name] = (attempts[name] ?? 0) + 1;
      const f = files.find((x) => x.name === name);
      if (!f) return new Response('not found', { status: 404 });
      const decision = opts.downloadStatus?.(name, attempts[name]);
      if (decision && decision.status !== 200) {
        const headers: Record<string, string> = {};
        if (decision.retryAfter != null) headers['retry-after'] = decision.retryAfter;
        return new Response('retry', { status: decision.status, headers });
      }
      return new Response(f.bytes);
    }
    return new Response('nf', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetch: fetchFn, downloadAttempts: () => attempts };
}

const noSleep = async (): Promise<void> => undefined;

const tmpRoots: string[] = [];
afterAll(async () => {
  for (const r of tmpRoots) await fs.rm(r, { recursive: true, force: true });
});
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-iaimport-'));
  tmpRoots.push(dir);
  return dir;
}

describe('runImport — real import (fake fetch)', () => {
  it('streams bytes to the blob store, creates revisions, PRESERVES source, verifies md5', async () => {
    const a = Buffer.from('original payload bytes\n');
    const b = Buffer.from('<derivative>text</derivative>\n');
    const remote = fakeArchive('synth', 'texts', [
      { name: 'orig.txt', bytes: a, source: 'original', format: 'Text' },
      { name: 'deriv.xml', bytes: b, source: 'derivative' },
    ]);
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };

    const iaMeta = await fetchIaMetadata('synth', { fetchImpl: remote.fetch });
    const plan = planImport(iaMeta);
    const result = await runImport(plan, deps, { fetchImpl: remote.fetch, sleep: noSleep });

    expect(result.filesImported).toBe(2);
    expect(result.filesRejected).toBe(0);
    expect(result.dryRun).toBe(false);

    const item = await deps.repo.getItem('synth');
    expect(item).not.toBeNull();
    expect(item!.mediatype).toBe('texts');
    // Metadata mapped through, plus provenance.
    expect(item!.metadata.subject).toEqual(['a', 'b']);
    expect(item!.metadata['x-archive-source']).toEqual(['https://archive.org']);
    expect(item!.metadata['x-archive-source-identifier']).toEqual(['synth']);

    // source preserved per file.
    const orig = item!.files.get('orig.txt')!.currentRevision!;
    expect(orig.source).toBe('original');
    expect(orig.md5).toBe(md5(a));
    expect(orig.sha256).toBe(sha256(a));
    expect(item!.files.get('deriv.xml')!.currentRevision!.source).toBe('derivative');

    // Bytes physically sealed at content address.
    expect(await deps.blobStore.stat(sha256(a))).not.toBeNull();
    expect(await deps.blobStore.stat(sha256(b))).not.toBeNull();
  });

  it('keeps the date each file has on archive.org; a file with no usable date has none', async () => {
    const remote = fakeArchive('dated', 'data', [
      { name: 'old.txt', bytes: Buffer.from('old'), source: 'original', mtime: '1701561600' },
      { name: 'nodate.txt', bytes: Buffer.from('nodate'), source: 'original' },
      { name: 'junk.txt', bytes: Buffer.from('junk'), source: 'original', mtime: 'yesterday' },
    ]);
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    const plan = planImport(await fetchIaMetadata('dated', { fetchImpl: remote.fetch }));
    expect(plan.files.find((f) => f.name === 'old.txt')!.mtime).toBe('1701561600');
    await runImport(plan, deps, { fetchImpl: remote.fetch, sleep: noSleep });

    const item = await deps.repo.getItem('dated');
    expect(item!.files.get('old.txt')!.currentRevision!.mtime).toEqual(new Date('2023-12-03T00:00:00Z'));
    expect(item!.files.get('nodate.txt')!.currentRevision!.mtime).toBeUndefined();
    expect(item!.files.get('junk.txt')!.currentRevision!.mtime).toBeUndefined();
  });

  it('keeps what archive.org says about a track (title, number, length, ...) as short strings', async () => {
    const remote = fakeArchive('album', 'audio', [
      {
        name: '01.mp3',
        bytes: Buffer.from('one'),
        source: 'original',
        extra: {
          title: 'First Song',
          track: '1',
          length: '203.45',
          artist: 'The Band',
          album: 'The Album',
          creator: ['The Band', 'Somebody Else'],
          bitrate: 128,
          height: '0',
          width: '0',
        },
      },
      { name: '01.png', bytes: Buffer.from('wave'), source: 'derivative', extra: { original: '01.mp3', rotation: '0' } },
      { name: 'plain.txt', bytes: Buffer.from('plain'), source: 'original' },
    ]);
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    const plan = planImport(await fetchIaMetadata('album', { fetchImpl: remote.fetch }));
    const wanted = {
      title: 'First Song',
      track: '1',
      length: '203.45',
      artist: 'The Band',
      album: 'The Album',
      creator: 'The Band', // the first of several
      bitrate: '128', // a number becomes its text
      height: '0',
      width: '0',
    };
    expect(plan.files.find((f) => f.name === '01.mp3')!.fileMeta).toEqual(wanted);
    expect(plan.files.find((f) => f.name === 'plain.txt')!.fileMeta).toBeUndefined();
    await runImport(plan, deps, { fetchImpl: remote.fetch, sleep: noSleep });

    const item = await deps.repo.getItem('album');
    expect(item!.files.get('01.mp3')!.currentRevision!.fileMeta).toEqual(wanted);
    expect(item!.files.get('01.png')!.currentRevision!.fileMeta).toEqual({ original: '01.mp3', rotation: '0' });
    expect(item!.files.get('plain.txt')!.currentRevision!.fileMeta).toBeUndefined();
  });

  it('hostile per-file values: only the listed keys, cut short; nothing overrides the file itself', async () => {
    const bytes = Buffer.from('payload');
    const remote = fakeArchive('hostile', 'audio', [
      {
        name: 'a.mp3',
        bytes,
        source: 'original',
        extra: {
          title: 'T'.repeat(200_000),
          track: { $gt: '' },
          length: [{ nested: true }, '12'],
          artist: ['First', { x: 1 }],
          album: true,
          creator: null,
          bitrate: Number.NaN,
          height: '   ',
          width: 'wi\u0000d\nth',
          rotation: [],
          private: 'true',
          __proto__x: 'p',
          constructor: 'c',
          viruscheck: '1',
          downloads: 999,
          fileMeta: { title: 'smuggled' },
        },
      },
    ]);
    // The same document, with keys that would replace what the engine knows about the file.
    const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
      const res = await remote.fetch(input);
      if (!String(input).includes('/metadata/')) return res;
      const doc = (await res.json()) as { files: Record<string, unknown>[] };
      // `name`/`sha1`/`md5`/`size` stay the real ones; a second copy under odd spellings is ignored.
      Object.assign(doc.files[0]!, { Name: 'evil.exe', SHA1: 'f'.repeat(40), 'sha1 ': 'x', source: 'original' });
      return new Response(JSON.stringify(doc), { headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    const plan = planImport(await fetchIaMetadata('hostile', { fetchImpl }));
    const planned = plan.files[0]!;
    expect(Object.keys(planned.fileMeta!).sort()).toEqual(['artist', 'title', 'width']);
    expect(planned.fileMeta!.title).toBe('T'.repeat(500));
    expect(planned.fileMeta!.artist).toBe('First');
    expect(planned.fileMeta!.width).toBe('wi d th'); // control characters become spaces
    expect(JSON.stringify(planned.fileMeta).length).toBeLessThan(6000);
    const result = await runImport(plan, deps, { fetchImpl, sleep: noSleep });
    expect(result.filesImported).toBe(1);

    const item = await deps.repo.getItem('hostile');
    expect([...item!.files.keys()]).toEqual(['a.mp3']);
    const stored = item!.files.get('a.mp3')!.currentRevision!;
    expect(stored.sha1).toBe(sha1(bytes));
    expect(stored.md5).toBe(md5(bytes));
    expect(stored.fileMeta).toEqual(planned.fileMeta);
  });

  it('a plan built from a hand-made document is held to the same list (name, sha1 and the rest never ride along)', () => {
    const plan = planImport({
      identifier: 'handmade',
      metadata: { mediatype: 'audio', title: 'Hand Made' },
      files: [
        {
          name: 'a.mp3',
          source: 'original',
          sha1: 'A'.repeat(40),
          title: 'Song',
          track: ['3', '4'],
          length: { seconds: 5 },
          crc32: 'deadbeef',
          evil: 'x',
        },
      ],
    });
    expect(plan.files[0]!.fileMeta).toEqual({ title: 'Song', track: '3' });
    expect(plan.files[0]!.name).toBe('a.mp3');
    expect(plan.files[0]!.sha1).toBe('a'.repeat(40));
  });

  it('importing again repairs a file that has no date or track details, without fetching it again', async () => {
    const one = Buffer.from('track one');
    const two = Buffer.from('track two');
    const details = { title: 'Track One', track: '1', length: '61.5' };
    // What an older import left behind: the bytes and revisions, but no dates and no details.
    const before = fakeArchive('repair', 'audio', [
      { name: '01.mp3', bytes: one, source: 'original' },
      { name: '02.mp3', bytes: two, source: 'original', mtime: '1600000000', extra: { title: 'Kept Title' } },
    ]);
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    await runImport(planImport(await fetchIaMetadata('repair', { fetchImpl: before.fetch })), deps, {
      fetchImpl: before.fetch,
      sleep: noSleep,
    });
    expect((await deps.repo.getItem('repair'))!.files.get('01.mp3')!.currentRevision!.mtime).toBeUndefined();

    const after = fakeArchive('repair', 'audio', [
      { name: '01.mp3', bytes: one, source: 'original', mtime: '1701561600', extra: details },
      // Already has both: neither is replaced by what archive.org says now.
      { name: '02.mp3', bytes: two, source: 'original', mtime: '1701561600', extra: { title: 'New Title', track: '2' } },
    ]);
    const second = await runImport(planImport(await fetchIaMetadata('repair', { fetchImpl: after.fetch })), deps, {
      fetchImpl: after.fetch,
      sleep: noSleep,
    });
    expect(second.files.map((f) => f.status)).toEqual(['skipped', 'skipped']);
    expect(after.downloadAttempts()).toEqual({}); // not a byte fetched

    const item = await deps.repo.getItem('repair');
    const first = item!.files.get('01.mp3')!;
    expect(first.revisions).toHaveLength(1); // repaired in place, no new revision
    expect(first.currentRevision!.mtime).toEqual(new Date('2023-12-03T00:00:00Z'));
    expect(first.currentRevision!.fileMeta).toEqual(details);
    const kept = item!.files.get('02.mp3')!.currentRevision!;
    expect(kept.mtime).toEqual(new Date(1600000000 * 1000));
    expect(kept.fileMeta).toEqual({ title: 'Kept Title' });
  });

  it('a repair that cannot be written does not fail a file that is already imported', async () => {
    const bytes = Buffer.from('already here');
    const before = fakeArchive('repairfail', 'data', [{ name: 'a.bin', bytes, source: 'original' }]);
    const repo = new InMemoryItemRepository();
    const deps = { repo, blobStore: new LocalFsBlobStore(await tempDir()) };
    await runImport(planImport(await fetchIaMetadata('repairfail', { fetchImpl: before.fetch })), deps, {
      fetchImpl: before.fetch,
      sleep: noSleep,
    });
    repo.fillRevisionDetails = async () => {
      throw new Error('database went away');
    };
    const after = fakeArchive('repairfail', 'data', [{ name: 'a.bin', bytes, source: 'original', mtime: '1701561600' }]);
    const second = await runImport(planImport(await fetchIaMetadata('repairfail', { fetchImpl: after.fetch })), deps, {
      fetchImpl: after.fetch,
      sleep: noSleep,
    });
    expect(second.files[0]!.status).toBe('skipped');
  });

  it('rejects a file whose bytes do not match the advertised md5 (no revision)', async () => {
    const bytes = Buffer.from('authentic bytes');
    const remote = fakeArchive('tampered', 'data', [
      { name: 'payload.bin', bytes, source: 'original', advertisedMd5: 'f'.repeat(32) },
    ]);
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };

    const iaMeta = await fetchIaMetadata('tampered', { fetchImpl: remote.fetch });
    const result = await runImport(planImport(iaMeta), deps, { fetchImpl: remote.fetch, sleep: noSleep });

    expect(result.filesRejected).toBe(1);
    expect(result.filesImported).toBe(0);
    expect(result.files[0]!.status).toBe('rejected');
    expect(result.files[0]!.reason).toBe('md5 mismatch');

    const item = await deps.repo.getItem('tampered');
    expect(item!.files.get('payload.bin')).toBeUndefined();
  });

  it('honors a 429 Retry-After then succeeds (backoff waits the advertised seconds)', async () => {
    const bytes = Buffer.from('eventually served');
    // First download attempt → 429 with Retry-After: 2s; second → 200.
    const remote = fakeArchive(
      'slow',
      'data',
      [{ name: 'f.bin', bytes, source: 'original' }],
      { downloadStatus: (_n, attempt) => (attempt < 2 ? { status: 429, retryAfter: '2' } : { status: 200 }) },
    );
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    const sleeps: number[] = [];
    const recordSleep = async (ms: number): Promise<void> => {
      sleeps.push(ms);
    };

    const iaMeta = await fetchIaMetadata('slow', { fetchImpl: remote.fetch });
    const result = await runImport(planImport(iaMeta), deps, {
      fetchImpl: remote.fetch,
      sleep: recordSleep,
      maxRetries: 4,
    });

    expect(result.filesImported).toBe(1);
    expect(remote.downloadAttempts()['f.bin']).toBe(2); // one 429 + one 200
    expect(sleeps).toContain(2000); // Retry-After: 2 → 2000ms, honored
    expect(await deps.blobStore.stat(sha256(bytes))).not.toBeNull();
  });

  it('a long rate limit makes the import slower, not incomplete: waits grow, no file is given up', async () => {
    const files: SynthFile[] = ['a.bin', 'b.bin', 'c.bin'].map((name) => ({
      name,
      bytes: Buffer.from(`bytes of ${name}`),
      source: 'original',
    }));
    // Far more "slow down" answers than a file has attempts (maxRetries 2), with no Retry-After.
    const remote = fakeArchive('limited', 'data', files, {
      downloadStatus: (name, attempt) => (name === 'a.bin' && attempt <= 6 ? { status: 429 } : { status: 200 }),
    });
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    const waits: number[] = [];
    const iaMeta = await fetchIaMetadata('limited', { fetchImpl: remote.fetch });
    const result = await runImport(planImport(iaMeta), deps, {
      fetchImpl: remote.fetch,
      sleep: noSleep,
      maxRetries: 2,
      concurrency: 1,
      slowDownBaseMs: 1000,
      onSlowDown: (ms) => waits.push(ms),
    });
    expect(result.filesImported).toBe(3);
    expect(result.filesErrored).toBe(0);
    expect(result.gaveUpRateLimited).toBe(false);
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 32000]); // the wait doubles while it lasts
  });

  it('when the rate limit never lifts: the rest is reported as not fetched, and a second run fetches only that', async () => {
    const files: SynthFile[] = ['a.bin', 'b.bin', 'c.bin', 'd.bin'].map((name) => ({
      name,
      bytes: Buffer.from(`bytes of ${name}`),
      source: 'original',
    }));
    let limited = true;
    const remote = fakeArchive('stuck', 'data', files, {
      downloadStatus: (name) =>
        limited && name !== 'a.bin' ? { status: 429, retryAfter: '60' } : { status: 200 },
    });
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    const iaMeta = await fetchIaMetadata('stuck', { fetchImpl: remote.fetch });
    const first = await runImport(planImport(iaMeta), deps, {
      fetchImpl: remote.fetch,
      sleep: noSleep,
      concurrency: 1,
      patienceMs: 10 * 60_000,
    });
    expect(first.gaveUpRateLimited).toBe(true);
    expect(first.filesImported).toBe(1);
    const missing = first.files.filter((f) => f.status === 'errored');
    expect(missing.map((f) => f.name)).toEqual(['b.bin', 'c.bin', 'd.bin']);
    expect(missing.every((f) => f.rateLimited === true)).toBe(true);
    // 60 s, 120 s, 240 s fit in ten minutes of patience; the next wait would not. After giving
    // up nothing more is asked for: the files behind it are not each tried in turn.
    expect(remote.downloadAttempts()).toEqual({ 'a.bin': 1, 'b.bin': 4 });

    limited = false;
    const second = await runImport(planImport(iaMeta), deps, { fetchImpl: remote.fetch, sleep: noSleep });
    expect(second.filesImported).toBe(3);
    expect(second.files.find((f) => f.name === 'a.bin')!.status).toBe('skipped');
    expect(remote.downloadAttempts()['a.bin']).toBe(1); // not downloaded again
    expect(second.filesErrored).toBe(0);
  });

  it('a file archive.org refuses is reported with the answer it gave; the others still arrive', async () => {
    const files: SynthFile[] = ['gone.bin', 'here.bin'].map((name) => ({
      name,
      bytes: Buffer.from(name),
      source: 'original',
    }));
    const remote = fakeArchive('partly', 'data', files, {
      downloadStatus: (name) => (name === 'gone.bin' ? { status: 403 } : { status: 200 }),
    });
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    const iaMeta = await fetchIaMetadata('partly', { fetchImpl: remote.fetch });
    const result = await runImport(planImport(iaMeta), deps, { fetchImpl: remote.fetch, sleep: noSleep });
    expect(result.filesImported).toBe(1);
    expect(result.files.find((f) => f.name === 'gone.bin')).toMatchObject({ status: 'errored', httpStatus: 403 });
    expect(result.gaveUpRateLimited).toBe(false);
  });

  it('dryRun writes NOTHING (no item, no blobs) and reports the plan + totals', async () => {
    const a = Buffer.from('would be downloaded');
    const remote = fakeArchive('dry', 'texts', [{ name: 'a.txt', bytes: a, source: 'original' }]);
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };

    const iaMeta = await fetchIaMetadata('dry', { fetchImpl: remote.fetch });
    const plan = planImport(iaMeta);
    const result = await runImport(plan, deps, { dryRun: true, fetchImpl: remote.fetch });

    expect(result.dryRun).toBe(true);
    expect(result.files.every((f) => f.status === 'planned')).toBe(true);
    expect(result.totalBytesPlanned).toBe(String(a.length));
    expect(result.totalBytesImported).toBe('0');

    // Nothing persisted: no item, no blob.
    expect(await deps.repo.getItem('dry')).toBeNull();
    expect(await deps.blobStore.stat(sha256(a))).toBeNull();
  });

  it('is idempotent: a re-import skips files already present with matching digest + bytes', async () => {
    const bytes = Buffer.from('stable content');
    const remote = fakeArchive('stable', 'texts', [{ name: 'a.txt', bytes, source: 'original' }]);
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };

    const iaMeta = await fetchIaMetadata('stable', { fetchImpl: remote.fetch });
    const first = await runImport(planImport(iaMeta), deps, { fetchImpl: remote.fetch, sleep: noSleep });
    expect(first.filesImported).toBe(1);

    const second = await runImport(planImport(iaMeta), deps, { fetchImpl: remote.fetch, sleep: noSleep });
    expect(second.filesImported).toBe(0);
    expect(second.filesSkipped).toBe(1);
    expect(second.files[0]!.status).toBe('skipped');

    // Exactly one revision — no duplicate from re-import.
    const file = (await deps.repo.getItem('stable'))!.files.get('a.txt')!;
    expect(file.revisions.length).toBe(1);
  });

  it('skips a file larger than --max-bytes by the advertised-size pre-check (no fetch)', async () => {
    const big = Buffer.alloc(5000, 7);
    const remote = fakeArchive('capped', 'data', [{ name: 'big.bin', bytes: big, source: 'original' }]);
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };

    const iaMeta = await fetchIaMetadata('capped', { fetchImpl: remote.fetch });
    const result = await runImport(planImport(iaMeta), deps, {
      fetchImpl: remote.fetch,
      sleep: noSleep,
      maxBytesPerFile: 1000,
    });

    expect(result.filesImported).toBe(0);
    expect(result.files[0]!.status).toBe('skipped-too-large');
    expect(remote.downloadAttempts()['big.bin']).toBeUndefined(); // never fetched
    expect(await deps.blobStore.stat(sha256(big))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// A download that goes quiet
// ---------------------------------------------------------------------------
describe('runImport — a download that stops arriving', () => {
  const plan = (): ImportPlan => ({
    mapped: { identifier: 'quiet', mediatype: 'data', visibility: 'public', metadata: {} },
    files: [{ name: 'big.bin', source: 'original', downloadUrl: 'https://archive.org/download/quiet/big.bin' }],
    totalBytes: '0',
  });
  /** Sends a few bytes and then nothing more, for ever. */
  const quiet = (): Response =>
    new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('abc')) }));

  it('is cut and asked for again, and the progress counter ends at zero', async () => {
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    let asks = 0;
    let arriving = 0;
    let peak = 0;
    const fetchImpl = (async () => {
      asks += 1;
      return asks === 1 ? quiet() : new Response('abcdef');
    }) as unknown as typeof fetch;
    const res = await runImport(plan(), deps, {
      fetchImpl, sleep: noSleep, stallMs: 80,
      onBytes: (d) => { arriving += d; peak = Math.max(peak, arriving); },
    });
    expect(asks).toBe(2);
    expect(res.files[0]!.status).toBe('unverified-imported');
    expect(res.files[0]!.size).toBe(6);
    expect(peak).toBeGreaterThan(0);
    expect(arriving).toBe(0);
  });

  it('is given up after three tries, with a reason a person can read', async () => {
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    let asks = 0;
    const fetchImpl = (async () => { asks += 1; return quiet(); }) as unknown as typeof fetch;
    const res = await runImport(plan(), deps, { fetchImpl, sleep: noSleep, stallMs: 60 });
    expect(asks).toBe(3);
    expect(res.files[0]!.status).toBe('errored');
    expect(res.files[0]!.reason).toContain('stopped arriving');
    expect((await deps.repo.getItem('quiet'))?.files.get('big.bin')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// A download that only trickles, one that is slow but moving, and the order files are fetched in
// ---------------------------------------------------------------------------
describe('runImport — slow downloads and order', () => {
  const plan = (files: { name: string; size?: string }[]): ImportPlan => ({
    mapped: { identifier: 'slow', mediatype: 'data', visibility: 'public', metadata: {} },
    files: files.map((f) => ({
      name: f.name,
      source: 'original' as const,
      downloadUrl: `https://archive.org/download/slow/${f.name}`,
      ...(f.size ? { size: f.size } : {}),
    })),
    totalBytes: '0',
  });
  /** `chunk` bytes every `everyMs`, `times` times (for ever when `times` is Infinity). */
  const drip = (chunk: number, everyMs: number, times: number): Response => {
    let sent = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    return new Response(
      new ReadableStream({
        start(c) {
          timer = setInterval(() => {
            if (sent >= times) {
              clearInterval(timer);
              c.close();
              return;
            }
            sent += 1;
            c.enqueue(new Uint8Array(chunk).fill(97));
          }, everyMs);
        },
        cancel() {
          clearInterval(timer);
        },
      }),
    );
  };

  it('cuts a download that only trickles and asks again', async () => {
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    let asks = 0;
    const fetchImpl = (async () => {
      asks += 1;
      return asks === 1 ? drip(1, 10, Infinity) : new Response('abcdef');
    }) as unknown as typeof fetch;
    const res = await runImport(plan([{ name: 'f.bin' }]), deps, {
      fetchImpl, sleep: noSleep, stallMs: 10_000, slowWindowMs: 120, slowMinBytes: 1000,
    });
    expect(asks).toBe(2);
    expect(res.files[0]!.status).toBe('unverified-imported');
  });

  it('lets a slow download that keeps moving finish, with no deadline', async () => {
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    let asks = 0;
    const fetchImpl = (async () => { asks += 1; return drip(50, 10, 30); }) as unknown as typeof fetch;
    const res = await runImport(plan([{ name: 'f.bin' }]), deps, {
      fetchImpl, sleep: noSleep, stallMs: 10_000, slowWindowMs: 60, slowMinBytes: 100,
    });
    expect(asks).toBe(1);
    expect(res.files[0]!.size).toBe(1500);
  });

  it('fetches the smallest files first, a file of unknown size last, and names the file for each byte', async () => {
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    const order: string[] = [];
    const named = new Set<string>();
    const fetchImpl = (async (url: string) => {
      order.push(String(url).split('/').pop()!);
      return new Response('x');
    }) as unknown as typeof fetch;
    const res = await runImport(
      plan([{ name: 'big.mkv', size: '900' }, { name: 'unknown.bin' }, { name: 'a.txt', size: '1' }, { name: 'mid.jpg', size: '50' }]),
      deps,
      { fetchImpl, sleep: noSleep, concurrency: 1, onBytes: (_d, name) => void named.add(name) },
    );
    expect(order).toEqual(['a.txt', 'mid.jpg', 'big.mkv', 'unknown.bin']);
    expect([...named].sort()).toEqual(['a.txt', 'big.mkv', 'mid.jpg', 'unknown.bin']);
    // The report is still by name.
    expect(res.files.map((f) => f.name)).toEqual(['a.txt', 'big.mkv', 'mid.jpg', 'unknown.bin']);
  });
});

describe('runImport — a server that never answers', () => {
  it('drops a request whose answer does not come and asks again', async () => {
    const deps = { repo: new InMemoryItemRepository(), blobStore: new LocalFsBlobStore(await tempDir()) };
    let asks = 0;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      asks += 1;
      if (asks > 1) return new Response('abc');
      // Accepts the request and never answers, until it is dropped.
      return new Promise<Response>((_ok, fail) => init?.signal?.addEventListener('abort', () => fail(init.signal!.reason)));
    }) as unknown as typeof fetch;
    const res = await runImport(
      {
        mapped: { identifier: 'mute', mediatype: 'data', visibility: 'public', metadata: {} },
        files: [{ name: 'a.bin', source: 'original', downloadUrl: 'https://archive.org/download/mute/a.bin' }],
        totalBytes: '0',
      },
      deps,
      { fetchImpl, sleep: noSleep, stallMs: 50 },
    );
    expect(asks).toBe(2);
    expect(res.files[0]!.status).toBe('unverified-imported');
  });
});

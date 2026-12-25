import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LocalFsBlobStore } from '../storage/blobStore.js';
import { Readable } from 'node:stream';
import { InMemoryItemRepository } from '../repo/memory.js';
import { fetchIaMetadata, planImport, runImport } from './iaImport.js';
import {
  RemoteItemNotFoundError,
  RemoteItemsClient,
  ingestRemoteItem,
  type IngestDeps,
} from './remote-items.js';

const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
const sha1 = (b: Buffer) => createHash('sha1').update(b).digest('hex');
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const roots: string[] = [];
afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

const noSleep = async (): Promise<void> => undefined;

async function freshDeps(fetchFn: typeof fetch): Promise<IngestDeps> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-import-test-'));
  roots.push(dir);
  return {
    repo: new InMemoryItemRepository(),
    blobStore: new LocalFsBlobStore(dir),
    client: new RemoteItemsClient({
      baseUrl: 'https://remote.example.org',
      fetch: fetchFn,
      sleep: noSleep,
    }),
  };
}

interface FakeFile {
  name: string;
  bytes: Buffer;
  /** Override the advertised md5 (to simulate tampering). Default = real md5 of bytes. */
  advertisedMd5?: string;
  /** Set false to advertise NO digest (unverified import path). */
  advertiseDigest?: boolean;
  source?: string;
  format?: string;
  /** Anything else the source says about the file (title, track, length, ...), as it would send it. */
  extra?: Record<string, unknown>;
}

interface FakeItem {
  identifier: string;
  mediatype: string;
  metadata: Record<string, string | string[]>;
  files: FakeFile[];
}

/** A fake `fetch` serving one item's /metadata + /download like a remote IA-FOSS instance. */
function fakeRemote(item: FakeItem): { fetch: typeof fetch; calls: () => string[] } {
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    calls.push(url.pathname);
    if (url.pathname === `/metadata/${item.identifier}`) {
      const files = item.files.map((f) => {
        const entry: Record<string, unknown> = { ...f.extra, name: f.name, source: f.source ?? 'original' };
        if (f.format) entry.format = f.format;
        entry.size = String(f.bytes.length);
        if (f.advertiseDigest !== false) {
          entry.md5 = f.advertisedMd5 ?? md5(f.bytes);
          entry.sha1 = sha1(f.bytes);
          entry.mtime = '1700000000';
        }
        return entry;
      });
      return json({
        metadata: { identifier: item.identifier, mediatype: item.mediatype, ...item.metadata },
        files,
        files_count: files.length,
      });
    }
    const prefix = `/download/${item.identifier}/`;
    if (url.pathname.startsWith(prefix)) {
      const name = decodeURIComponent(url.pathname.slice(prefix.length));
      const f = item.files.find((x) => x.name === name);
      if (!f) return new Response('not found', { status: 404 });
      return new Response(f.bytes);
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetch: fetchFn, calls: () => calls };
}

function json(obj: unknown): Response {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('ingestRemoteItem — successful import', () => {
  it('imports metadata + files through the repo and blob store, with provenance', async () => {
    const a = Buffer.from('the quick brown fox\n');
    const b = Buffer.from('<svg>stylized</svg>\n');
    const remote = fakeRemote({
      identifier: 'demo-item',
      mediatype: 'texts',
      metadata: { title: 'A Demo Item', subject: ['one', 'two'], source: 'original-world' },
      files: [
        { name: 'doc.txt', bytes: a, format: 'Text' },
        { name: 'sub/pic.svg', bytes: b, format: 'SVG', source: 'derivative' },
        // A generated sidecar — must be filtered out, never imported.
        { name: 'demo-item_meta.xml', bytes: Buffer.from('<metadata/>') },
      ],
    });
    const deps = await freshDeps(remote.fetch);

    const report = await ingestRemoteItem(deps, { identifier: 'demo-item' });

    expect(report.filesImported).toBe(2);
    expect(report.filesRejected).toBe(0);
    expect(report.files.map((f) => f.filename)).toEqual(['doc.txt', 'sub/pic.svg']);
    expect(report.files.every((f) => f.status === 'imported')).toBe(true);

    // The item exists in the repo with the source metadata preserved + provenance added.
    const item = await deps.repo.getItem('demo-item');
    expect(item).not.toBeNull();
    expect(item!.mediatype).toBe('texts');
    expect(item!.metadata['title']).toEqual(['A Demo Item']);
    expect(item!.metadata['subject']).toEqual(['one', 'two']);
    expect(item!.metadata['source']).toEqual(['original-world']); // source's own key not clobbered
    expect(item!.metadata['x-archive-source']).toEqual(['https://remote.example.org']);
    expect(item!.metadata['x-archive-source-identifier']).toEqual(['demo-item']);

    // The file revisions resolve, with the right digests computed over the stored bytes.
    const rev = item!.files.get('doc.txt')!.currentRevision!;
    expect(rev.md5).toBe(md5(a));
    expect(rev.sha1).toBe(sha1(a));
    expect(rev.sha256).toBe(sha256(a));
    expect(rev.source).toBe('original');
    expect(item!.files.get('sub/pic.svg')!.currentRevision!.source).toBe('derivative');

    // The bytes are physically sealed at their content address and read back identical.
    const stat = await deps.blobStore.stat(sha256(a));
    expect(stat).not.toBeNull();
    const back = await collect(await deps.blobStore.get(sha256(a)));
    expect(back.equals(a)).toBe(true);

    // The sidecar was never fetched.
    expect(remote.calls()).not.toContain('/download/demo-item/demo-item_meta.xml');
  });

  it('flags a file with no advertised digest as unverified-imported', async () => {
    const bytes = Buffer.from('no digest advertised');
    const remote = fakeRemote({
      identifier: 'nodigest',
      mediatype: 'data',
      metadata: {},
      files: [{ name: 'blob.bin', bytes, advertiseDigest: false }],
    });
    const deps = await freshDeps(remote.fetch);
    const report = await ingestRemoteItem(deps, { identifier: 'nodigest' });
    expect(report.filesImported).toBe(1);
    expect(report.files[0]!.status).toBe('unverified-imported');
    // It is still stored and resolvable.
    expect(await deps.blobStore.stat(sha256(bytes))).not.toBeNull();
  });
});

describe('ingestRemoteItem — email PII scrub (never re-serve an uploader email)', () => {
  it('drops bare-email metadata values by default, keeping names and provenance', async () => {
    const remote = fakeRemote({
      identifier: 'pii-remote',
      mediatype: 'texts',
      metadata: {
        title: 'Private Uploader',
        uploader: 'leaked@example.com', // remote source stamped an email here
        contributor: ['Jane Doe', 'jdoe@example.com'],
      },
      files: [{ name: 'a.txt', bytes: Buffer.from('hi\n') }],
    });
    const deps = await freshDeps(remote.fetch);
    await ingestRemoteItem(deps, { identifier: 'pii-remote' });

    const item = await deps.repo.getItem('pii-remote');
    expect(item!.metadata['uploader']).toBeUndefined(); // email-only value → key dropped
    expect(item!.metadata['contributor']).toEqual(['Jane Doe']); // email entry removed, name kept
    expect(item!.metadata['title']).toEqual(['Private Uploader']);
    expect(item!.metadata['x-archive-source-identifier']).toEqual(['pii-remote']);
  });

  it('can be disabled with scrubEmails:false', async () => {
    const remote = fakeRemote({
      identifier: 'pii-verbatim',
      mediatype: 'texts',
      metadata: { uploader: 'leaked@example.com', contributor: ['Jane Doe', 'jdoe@example.com'] },
      files: [{ name: 'a.txt', bytes: Buffer.from('hi\n') }],
    });
    const deps = await freshDeps(remote.fetch);
    await ingestRemoteItem(deps, { identifier: 'pii-verbatim', scrubEmails: false });
    const item = await deps.repo.getItem('pii-verbatim');
    expect(item!.metadata['contributor']).toEqual(['Jane Doe', 'jdoe@example.com']);
    // `uploader` is one of the keys that are never kept, whatever is asked about emails.
    expect(item!.metadata['uploader']).toBeUndefined();
  });
});

describe('ingestRemoteItem — digest-mismatch rejection', () => {
  it('rejects a file whose bytes do not match the advertised md5; no revision is created', async () => {
    const bytes = Buffer.from('authentic bytes');
    const remote = fakeRemote({
      identifier: 'tampered',
      mediatype: 'data',
      metadata: { title: 'Tampered' },
      files: [{ name: 'payload.bin', bytes, advertisedMd5: 'f'.repeat(32) }],
    });
    const deps = await freshDeps(remote.fetch);

    const report = await ingestRemoteItem(deps, { identifier: 'tampered' });

    expect(report.filesRejected).toBe(1);
    expect(report.filesImported).toBe(0);
    const outcome = report.files[0]!;
    expect(outcome.status).toBe('rejected');
    expect(outcome.reason).toBe('md5 mismatch');
    expect(outcome.expected?.md5).toBe('f'.repeat(32));
    expect(outcome.actual?.md5).toBe(md5(bytes));

    // The item exists (ensureItem ran) but the rejected file has NO current revision.
    const item = await deps.repo.getItem('tampered');
    expect(item).not.toBeNull();
    expect(item!.files.get('payload.bin')).toBeUndefined();
    // Serving surface sees no file for it.
    expect([...item!.files.keys()]).toEqual([]);
  });
});

describe('ingestRemoteItem — idempotent re-import', () => {
  it('a second import creates no duplicate file revisions', async () => {
    const bytes = Buffer.from('stable content');
    const remote = fakeRemote({
      identifier: 'stable',
      mediatype: 'texts',
      metadata: { title: 'Stable' },
      files: [{ name: 'a.txt', bytes }],
    });
    const deps = await freshDeps(remote.fetch);

    const first = await ingestRemoteItem(deps, { identifier: 'stable' });
    expect(first.filesImported).toBe(1);
    expect(first.files[0]!.status).toBe('imported');
    expect(first.files[0]!.revision).toBe(1);

    const second = await ingestRemoteItem(deps, { identifier: 'stable' });
    expect(second.filesImported).toBe(0);
    expect(second.filesSkipped).toBe(1);
    expect(second.files[0]!.status).toBe('skipped');

    // Exactly one revision exists for the file — no duplicate from re-import.
    const file = (await deps.repo.getItem('stable'))!.files.get('a.txt')!;
    expect(file.revisions.length).toBe(1);
    expect(file.currentRevision!.revision).toBe(1);
  });

  it('re-fetches and adds a revision when the remote bytes changed (digest differs)', async () => {
    const v1 = Buffer.from('version one');
    const item: FakeItem = {
      identifier: 'changing',
      mediatype: 'data',
      metadata: {},
      files: [{ name: 'f.txt', bytes: v1 }],
    };
    const remote = fakeRemote(item);
    const deps = await freshDeps(remote.fetch);

    const first = await ingestRemoteItem(deps, { identifier: 'changing' });
    expect(first.files[0]!.revision).toBe(1);

    // The remote file's bytes change; re-import must notice (digest differs) and add revision 2.
    item.files[0]!.bytes = Buffer.from('version two is longer');
    const second = await ingestRemoteItem(deps, { identifier: 'changing' });
    expect(second.filesImported).toBe(1);
    expect(second.files[0]!.status).toBe('imported');
    expect(second.files[0]!.revision).toBe(2);

    const file = (await deps.repo.getItem('changing'))!.files.get('f.txt')!;
    expect(file.revisions.length).toBe(2);
  });
});

describe('RemoteItemsClient', () => {
  it('throws RemoteItemNotFoundError for an empty ({}) metadata body', async () => {
    const fetchFn = (async () => json({})) as unknown as typeof fetch;
    const client = new RemoteItemsClient({ baseUrl: 'https://x.test', fetch: fetchFn, sleep: noSleep });
    await expect(client.getMetadata('ghost')).rejects.toBeInstanceOf(RemoteItemNotFoundError);
  });

  it('retries on 503 then succeeds, honoring the retry budget', async () => {
    let n = 0;
    const fetchFn = (async () => {
      n += 1;
      if (n < 3) return new Response('busy', { status: 503 });
      return json({ metadata: { identifier: 'ok', mediatype: 'data' }, files: [] });
    }) as unknown as typeof fetch;
    const client = new RemoteItemsClient({
      baseUrl: 'https://x.test',
      fetch: fetchFn,
      sleep: noSleep,
      maxRetries: 3,
    });
    const meta = await client.getMetadata('ok');
    expect(meta.identifier).toBe('ok');
    expect(n).toBe(3);
  });

  it('does not retry a terminal 404', async () => {
    let n = 0;
    const fetchFn = (async () => {
      n += 1;
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
    const client = new RemoteItemsClient({ baseUrl: 'https://x.test', fetch: fetchFn, sleep: noSleep });
    await expect(client.getMetadata('x')).rejects.toBeTruthy();
    expect(n).toBe(1);
  });

  it('enumerates identifiers from advancedsearch', async () => {
    const fetchFn = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      expect(url.pathname).toBe('/advancedsearch.php');
      return json({ response: { numFound: 2, docs: [{ identifier: 'a' }, { identifier: 'b' }] } });
    }) as unknown as typeof fetch;
    const client = new RemoteItemsClient({ baseUrl: 'https://x.test', fetch: fetchFn, sleep: noSleep });
    expect(await client.searchIdentifiers('mediatype:texts')).toEqual(['a', 'b']);
  });
});

describe('ingestRemoteItem / client — resilience (R1/R2/R3)', () => {
  it('R1: aborts a stalled response body instead of hanging, retrying under the timeout', async () => {
    let attempts = 0;
    const fetchFn = (async (_input: unknown, init?: { signal?: AbortSignal }) => {
      attempts += 1;
      const signal = init?.signal;
      // Headers arrive, but the body never completes — it only errors when the request aborts
      // (exactly what undici does when the abort signal fires on a real stalled socket).
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const fail = (): void => controller.error(new Error('aborted'));
          if (signal?.aborted) return fail();
          signal?.addEventListener('abort', fail);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const client = new RemoteItemsClient({
      baseUrl: 'https://x.test',
      fetch: fetchFn,
      sleep: noSleep,
      timeoutMs: 20,
      maxRetries: 2,
    });
    // Before the fix the timer was cleared once headers arrived, so this `json()` read hung
    // forever; the 2s test timeout would trip. Now the timeout stays armed through the body.
    await expect(client.getMetadata('stall')).rejects.toBeTruthy();
    expect(attempts).toBe(2); // the stalled body tripped the timeout and re-entered the retry loop
  }, 2000);

  it('R2: records a per-file fetch failure as `errored` without aborting sibling imports', async () => {
    const good = Buffer.from('i import fine\n');
    const fetchFn = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/metadata/mixed') {
        return json({
          metadata: { identifier: 'mixed', mediatype: 'data' },
          files: [
            {
              name: 'good.bin',
              source: 'original',
              size: String(good.length),
              md5: md5(good),
              sha1: sha1(good),
            },
            { name: 'bad.bin', source: 'original', size: '3', md5: 'd'.repeat(32), sha1: 'e'.repeat(40) },
          ],
        });
      }
      if (url.pathname === '/download/mixed/good.bin') return new Response(good);
      // The broken file: a persistent 5xx that exhausts retries and throws out of getFile.
      if (url.pathname === '/download/mixed/bad.bin') return new Response('boom', { status: 500 });
      return new Response('nf', { status: 404 });
    }) as unknown as typeof fetch;
    const deps = await freshDeps(fetchFn);

    // Must NOT throw even though one file's fetch fails under concurrency.
    const report = await ingestRemoteItem(deps, { identifier: 'mixed', concurrency: 2 });

    expect(report.filesImported).toBe(1);
    expect(report.filesErrored).toBe(1);
    const bad = report.files.find((f) => f.filename === 'bad.bin')!;
    expect(bad.status).toBe('errored');
    expect(bad.reason).toContain('500');
    // The good sibling's revision + bytes landed despite the failure (no aborted/half-done batch).
    const item = (await deps.repo.getItem('mixed'))!;
    expect(item.files.get('good.bin')!.currentRevision!.sha256).toBe(sha256(good));
    expect(await deps.blobStore.stat(sha256(good))).not.toBeNull();
    expect(item.files.get('bad.bin')).toBeUndefined();
  });

  it('R3: re-imports when the backing blob is gone though the revision row remains (bytes-vs-rows)', async () => {
    const bytes = Buffer.from('bytes that can go missing');
    const remote = fakeRemote({
      identifier: 'restore',
      mediatype: 'data',
      metadata: {},
      files: [{ name: 'f.bin', bytes }],
    });
    const deps = await freshDeps(remote.fetch);

    const first = await ingestRemoteItem(deps, { identifier: 'restore' });
    expect(first.filesImported).toBe(1);
    expect(await deps.blobStore.stat(sha256(bytes))).not.toBeNull();

    // Simulate a DB restore without its blob dir / a fresh ephemeral store: the revision row
    // survives in the repo, but the content-addressed bytes are gone.
    const root = (deps.blobStore as LocalFsBlobStore).rootDir;
    await fs.rm(path.join(root, 'blobs'), { recursive: true, force: true });
    expect(await deps.blobStore.stat(sha256(bytes))).toBeNull();

    const second = await ingestRemoteItem(deps, { identifier: 'restore' });
    // Before the fix this reported "skipped" (trusting the row) and left the bytes missing; now
    // the missing blob is refetched and restored.
    expect(second.filesSkipped).toBe(0);
    expect(second.filesImported).toBe(1);
    expect(second.files[0]!.status).toBe('imported');
    expect(await deps.blobStore.stat(sha256(bytes))).not.toBeNull();
  });
});

/** An archive.org-like item: bookkeeping keys, generated files, and files with details. */
function boosterLike(): { doc: Record<string, unknown>; bytes: Map<string, Buffer> } {
  const id = 'diskmag';
  const bytes = new Map<string, Buffer>();
  const file = (name: string, source: string | undefined, extra: Record<string, unknown> = {}) => {
    const b = Buffer.from(`bytes of ${name}`);
    bytes.set(name, b);
    return {
      name,
      ...(source ? { source } : {}),
      size: String(b.length),
      md5: md5(b),
      sha1: sha1(b),
      mtime: '1700000000',
      ...extra,
    };
  };
  const doc = {
    metadata: {
      identifier: id,
      mediatype: 'audio',
      title: 'Disk Magazine',
      subject: ['demoscene', 'diskmag'],
      collection: ['opensource_audio'],
      contact: 'someone@example.com',
      uploader: 'uploader@example.com',
      updater: 'Some Updater',
      updatedate: '2020-01-01 00:00:00',
      curation: '[curator]staff@example.org[/curator][date]20200101000000[/date][comment]checked[/comment]',
      scanner: 'Internet Archive HTML5 Uploader 1.6.4',
      backup_location: 'ia905_1',
      external_metadata_update: '2020-01-02T00:00:00Z',
      filesxml: 'Wed Jan 1 00:00:00 UTC 2020',
    },
    files: [
      file('01 intro.mp3', 'original', {
        format: 'VBR MP3',
        title: 'Intro',
        track: '1',
        length: '123.45',
        artist: 'A Band',
        album: 'Disk Magazine',
        bitrate: '192',
        // not on the allow-list: never kept
        private: 'true',
        'external-identifier': 'urn:x:1',
      }),
      file('01 intro.png', 'derivative', { format: 'PNG', original: '01 intro.mp3' }),
      file('cover.jpg', undefined, { format: 'JPEG', width: 640, height: 480, rotation: '0' }),
      file(`${id}_meta.xml`, 'metadata', { format: 'Metadata' }),
      file(`${id}_files.xml`, 'metadata', { format: 'Metadata' }),
      file(`${id}_meta.sqlite`, 'original', { format: 'Metadata' }),
      file(`${id}_reviews.xml`, 'original', { format: 'Metadata' }),
      file(`${id}_archive.torrent`, 'metadata', { format: 'Archive BitTorrent' }),
      file('__ia_thumb.jpg', 'metadata', { format: 'Item Tile' }),
      file('../escape.txt', 'original'),
    ],
  };
  return { doc, bytes };
}

/** A fake `fetch` answering `/metadata/diskmag` and `/download/diskmag/...` on any host. */
function serveDoc(doc: Record<string, unknown>, bytes: Map<string, Buffer>): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    calls.push(url.pathname);
    if (url.pathname.startsWith('/metadata/')) return json(doc);
    const m = /^\/download\/[^/]+\/(.+)$/.exec(url.pathname);
    const b = m ? bytes.get(decodeURIComponent(m[1]!)) : undefined;
    return b ? new Response(b) : new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetch: fetchFn, calls };
}

/** What an item holds, in a form two repositories can be compared by. */
async function stored(deps: IngestDeps, identifier: string) {
  const item = (await deps.repo.getItem(identifier))!;
  return {
    mediatype: item.mediatype,
    visibility: item.visibility,
    metadata: Object.fromEntries(Object.entries(item.metadata).sort(([a], [b]) => a.localeCompare(b))),
    files: [...item.files.entries()]
      .map(([name, f]) => {
        const r = f.currentRevision!;
        return {
          name,
          source: r.source,
          format: r.format,
          size: String(r.size),
          md5: r.md5,
          sha1: r.sha1,
          sha256: r.sha256,
          mtime: r.mtime?.toISOString(),
          fileMeta: r.fileMeta,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

describe('ingestRemoteItem — keeps what the /import path keeps', () => {
  it('stores the same item as runImport does from the same archive.org document', async () => {
    const { doc, bytes } = boosterLike();

    // The operator command, pointed at archive.org.
    const viaCommand = serveDoc(doc, bytes);
    const commandDeps = await freshDeps(viaCommand.fetch);
    commandDeps.client = new RemoteItemsClient({ baseUrl: 'https://archive.org', fetch: viaCommand.fetch, sleep: noSleep });
    const report = await ingestRemoteItem(commandDeps, { identifier: 'diskmag' });

    // The /import path: fetchIaMetadata → planImport → runImport.
    const viaPage = serveDoc(doc, bytes);
    const pageDeps = await freshDeps(viaPage.fetch);
    const plan = planImport(await fetchIaMetadata('diskmag', { fetchImpl: viaPage.fetch }));
    const result = await runImport(plan, pageDeps, { fetchImpl: viaPage.fetch, sleep: noSleep });

    expect(report.files.map((f) => f.filename)).toEqual(['01 intro.mp3', '01 intro.png', 'cover.jpg']);
    expect(report.filesImported).toBe(3);
    expect(result.files.map((f) => f.name)).toEqual(report.files.map((f) => f.filename));
    expect(await stored(commandDeps, 'diskmag')).toEqual(await stored(pageDeps, 'diskmag'));

    // And, spelled out, what that is.
    const item = await stored(commandDeps, 'diskmag');
    expect(Object.keys(item.metadata)).toEqual([
      'collection',
      'subject',
      'title',
      'x-archive-source',
      'x-archive-source-identifier',
    ]);
    expect(JSON.stringify(item)).not.toContain('@');
    expect(item.files.map((f) => [f.name, f.source])).toEqual([
      ['01 intro.mp3', 'original'],
      ['01 intro.png', 'derivative'],
      ['cover.jpg', 'derivative'], // no source said: never taken for an original
    ]);
    expect(item.files[0]!.fileMeta).toEqual({
      title: 'Intro',
      track: '1',
      length: '123.45',
      artist: 'A Band',
      album: 'Disk Magazine',
      bitrate: '192',
    });
    expect(item.files[1]!.fileMeta).toEqual({ original: '01 intro.mp3' });
    expect(item.files[2]!.fileMeta).toEqual({ width: '640', height: '480', rotation: '0' });

    // No generated file was even asked for.
    expect(viaCommand.calls.filter((c) => c.startsWith('/download/')).sort()).toEqual([
      '/download/diskmag/01%20intro.mp3',
      '/download/diskmag/01%20intro.png',
      '/download/diskmag/cover.jpg',
    ]);
  });

  it('reads a date or format sent as a number, and takes a malformed date for no date', async () => {
    const a = Buffer.from('a');
    const b = Buffer.from('b');
    const doc = {
      metadata: { identifier: 'dates', mediatype: 'data' },
      files: [
        { name: 'a.bin', source: 'original', md5: md5(a), sha1: sha1(a), mtime: 1700000000 },
        { name: 'b.bin', source: 'original', md5: md5(b), sha1: sha1(b), mtime: '1700000000junk' },
      ],
    };
    const remote = serveDoc(doc, new Map([['a.bin', a], ['b.bin', b]]));
    const deps = await freshDeps(remote.fetch);
    await ingestRemoteItem(deps, { identifier: 'dates' });
    const item = await stored(deps, 'dates');
    expect(item.files.map((f) => f.mtime)).toEqual(['2023-11-14T22:13:20.000Z', undefined]);
  });

  it('applies the same rules to another IA-FOSS instance as the source', async () => {
    // What `routes/metadata.ts` serves: generated catalog files listed with source "metadata",
    // a file's details beside its other fields.
    const a = Buffer.from('track one');
    const doc = {
      metadata: { identifier: 'mirror', mediatype: 'audio', title: 'Mirrored', scanner: 'some tool', curation: 'x@example.org' },
      files: [
        { name: 'mirror_files.xml', source: 'metadata', format: 'Metadata' },
        { name: 'mirror_meta.xml', source: 'metadata', format: 'Metadata' },
        { name: 'a.mp3', source: 'original', format: 'VBR MP3', size: String(a.length), md5: md5(a), sha1: sha1(a), title: 'One', length: '9' },
      ],
    };
    const remote = serveDoc(doc, new Map([['a.mp3', a]]));
    const deps = await freshDeps(remote.fetch);
    const report = await ingestRemoteItem(deps, { identifier: 'mirror' });
    expect(report.files.map((f) => [f.filename, f.status])).toEqual([['a.mp3', 'imported']]);
    const item = await stored(deps, 'mirror');
    expect(item.metadata).toEqual({
      title: ['Mirrored'],
      'x-archive-source': ['https://remote.example.org'],
      'x-archive-source-identifier': ['mirror'],
    });
    expect(item.files[0]!.fileMeta).toEqual({ title: 'One', length: '9' });
  });

  it('stores the item under the name asked for, whatever name the source gives it', async () => {
    const a = Buffer.from('payload');
    const doc = {
      metadata: { identifier: 'someone-elses-item', mediatype: 'data', title: 'T' },
      files: [{ name: 'a.bin', source: 'original', size: String(a.length), md5: md5(a), sha1: sha1(a) }],
    };
    const remote = serveDoc(doc, new Map([['a.bin', a]]));
    const deps = await freshDeps(remote.fetch);
    const report = await ingestRemoteItem(deps, { identifier: 'asked-for' });
    expect(report.identifier).toBe('asked-for');
    expect(await deps.repo.getItem('someone-elses-item')).toBeNull();
    const item = (await deps.repo.getItem('asked-for'))!;
    expect([...item.files.keys()]).toEqual(['a.bin']);
    expect(item.metadata['identifier']).toBeUndefined();
  });
});

describe('ingestRemoteItem — importing again repairs an item an older run left incomplete', () => {
  /** The item as the command stored it before: no details, bookkeeping keys kept, torrent copied. */
  async function oldImport(deps: IngestDeps, bytes: Map<string, Buffer>, source: string): Promise<void> {
    await deps.repo.ensureItem({
      identifier: 'diskmag',
      mediatype: 'audio',
      metadata: {
        title: ['Disk Magazine'],
        scanner: ['Internet Archive HTML5 Uploader 1.6.4'],
        curation: ['[curator]staff@example.org[/curator][date]20200101000000[/date][comment]checked[/comment]'],
        'x-archive-source': [source],
        'x-archive-source-identifier': ['diskmag'],
      },
      createIfAbsent: true,
    });
    for (const name of ['01 intro.mp3', 'diskmag_archive.torrent']) {
      const sealed = await deps.blobStore.put(Readable.from(bytes.get(name)!));
      await deps.repo.putFileRevision({
        identifier: 'diskmag',
        filename: name,
        source: 'original',
        sha256: sealed.sha256,
        md5: sealed.md5,
        sha1: sealed.sha1,
        size: BigInt(sealed.size),
      });
    }
  }

  it('fills in details and dates of files it skips, and drops the bookkeeping keys, without fetching them again', async () => {
    const { doc, bytes } = boosterLike();
    const remote = serveDoc(doc, bytes);
    const deps = await freshDeps(remote.fetch);
    await oldImport(deps, bytes, 'https://remote.example.org');

    const report = await ingestRemoteItem(deps, { identifier: 'diskmag' });

    const intro = report.files.find((f) => f.filename === '01 intro.mp3')!;
    expect(intro.status).toBe('skipped');
    expect(remote.calls).not.toContain('/download/diskmag/01%20intro.mp3');
    const item = (await deps.repo.getItem('diskmag'))!;
    const rev = item.files.get('01 intro.mp3')!;
    expect(rev.revisions.length).toBe(1);
    expect(rev.currentRevision!.fileMeta).toMatchObject({ title: 'Intro', track: '1', length: '123.45' });
    expect(rev.currentRevision!.mtime?.toISOString()).toBe('2023-11-14T22:13:20.000Z');
    expect(item.metadata['scanner']).toBeUndefined();
    expect(item.metadata['curation']).toBeUndefined();
    expect(item.metadata['title']).toEqual(['Disk Magazine']);
    // A file an older run copied is not deleted by a later one (and is not fetched again).
    expect(item.files.has('diskmag_archive.torrent')).toBe(true);
    expect(remote.calls).not.toContain('/download/diskmag/diskmag_archive.torrent');
  });

  it('leaves details a file already has as they are', async () => {
    const { doc, bytes } = boosterLike();
    const remote = serveDoc(doc, bytes);
    const deps = await freshDeps(remote.fetch);
    await ingestRemoteItem(deps, { identifier: 'diskmag' });
    (doc.files as Record<string, unknown>[])[0]!.title = 'Renamed At The Source';
    const again = await ingestRemoteItem(deps, { identifier: 'diskmag' });
    expect(again.filesSkipped).toBe(3);
    const rev = (await deps.repo.getItem('diskmag'))!.files.get('01 intro.mp3')!.currentRevision!;
    expect(rev.fileMeta!.title).toBe('Intro');
  });

  it('keeps such a key when its value is not the one the source has (it was written here)', async () => {
    const { doc, bytes } = boosterLike();
    const remote = serveDoc(doc, bytes);
    const deps = await freshDeps(remote.fetch);
    await oldImport(deps, bytes, 'https://remote.example.org');
    await deps.repo.ensureItem({ identifier: 'diskmag', metadata: { scanner: ['our own scanner'] }, createIfAbsent: false });
    await ingestRemoteItem(deps, { identifier: 'diskmag' });
    const item = (await deps.repo.getItem('diskmag'))!;
    expect(item.metadata['scanner']).toEqual(['our own scanner']);
    expect(item.metadata['curation']).toBeUndefined();
  });

  it('does not remove such keys from an item that came from somewhere else', async () => {
    const { doc, bytes } = boosterLike();
    const remote = serveDoc(doc, bytes);
    const deps = await freshDeps(remote.fetch);
    await oldImport(deps, bytes, 'https://another.example.net');
    await ingestRemoteItem(deps, { identifier: 'diskmag' });
    const item = (await deps.repo.getItem('diskmag'))!;
    expect(item.metadata['scanner']).toEqual(['Internet Archive HTML5 Uploader 1.6.4']);
  });
});

async function collect(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
  return Buffer.concat(chunks);
}

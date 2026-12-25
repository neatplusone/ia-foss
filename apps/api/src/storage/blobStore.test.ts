import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { storageKeys } from '@ia-foss/core';
import { LocalFsBlobStore, createBlobStore } from './blobStore.js';

const roots: string[] = [];

async function freshStore(): Promise<LocalFsBlobStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-blob-test-'));
  roots.push(dir);
  return new LocalFsBlobStore(dir);
}

afterAll(async () => {
  for (const r of roots) await fs.rm(r, { recursive: true, force: true });
});

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

describe('LocalFsBlobStore', () => {
  it('writes bytes, seals at the sharded content address, reads back identical bytes', async () => {
    const store = await freshStore();
    const bytes = Buffer.from(`payload-${randomUUID()}-the quick brown fox`, 'utf8');

    const sealed = await store.put(Readable.from(bytes));

    // Digests computed independently over the stored bytes (CONTRACT §1 payload domain).
    expect(sealed.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(sealed.md5).toBe(createHash('md5').update(bytes).digest('hex'));
    expect(sealed.sha1).toBe(createHash('sha1').update(bytes).digest('hex'));
    expect(sealed.size).toBe(bytes.length);

    // Sealed at exactly core storageKeys.blob (blobs/<sha[:2]>/<sha[2:4]>/<sha>).
    const expectedKey = storageKeys.blob(sealed.sha256);
    expect(expectedKey).toBe(`blobs/${sealed.sha256.slice(0, 2)}/${sealed.sha256.slice(2, 4)}/${sealed.sha256}`);
    expect(existsSync(path.join(store.rootDir, expectedKey))).toBe(true);

    // Round-trip by content address.
    const back = await collect(await store.get(sealed.sha256));
    expect(back.equals(bytes)).toBe(true);

    const stat = await store.stat(sealed.sha256);
    expect(stat).toEqual({ sha256: sealed.sha256, size: bytes.length });
  });

  it('dedups identical payloads to a single physical blob', async () => {
    const store = await freshStore();
    const bytes = Buffer.from('identical-content');
    const a = await store.put(Readable.from(bytes));
    const b = await store.put(Readable.from(bytes));
    expect(a.sha256).toBe(b.sha256);
    // No orphaned staging files remain.
    const incoming = path.join(store.rootDir, 'uploads', 'incoming');
    const staged = existsSync(incoming) ? await fs.readdir(incoming) : [];
    expect(staged).toEqual([]);
  });

  it('round-trips an empty payload', async () => {
    const store = await freshStore();
    const sealed = await store.put(Readable.from(Buffer.alloc(0)));
    expect(sealed.size).toBe(0);
    expect(sealed.sha256).toBe(createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
    const back = await collect(await store.get(sealed.sha256));
    expect(back.length).toBe(0);
  });

  it('getRange returns the requested inclusive slice', async () => {
    const store = await freshStore();
    const bytes = Buffer.from('0123456789');
    const sealed = await store.put(Readable.from(bytes));
    const slice = await collect(await store.getRange(sealed.sha256, 2, 5));
    expect(slice.toString()).toBe('2345');
  });

  it('stat returns null for an unknown address', async () => {
    const store = await freshStore();
    expect(await store.stat('deadbeef'.repeat(8))).toBeNull();
  });
});

describe('createBlobStore', () => {
  it('persists under IA_BLOB_DIR so a second store at the same dir shares the bytes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-foss-blob-env-'));
    roots.push(dir);
    const bytes = Buffer.from(`env-${randomUUID()}`, 'utf8');

    const writer = createBlobStore({ IA_BLOB_DIR: dir } as NodeJS.ProcessEnv);
    const sealed = await writer.put(Readable.from(bytes));

    // A separate store built from the same env sees the sealed blob — this is the
    // seed-writes / API-reads contract that makes seeded files downloadable.
    const reader = createBlobStore({ IA_BLOB_DIR: dir } as NodeJS.ProcessEnv);
    expect(await reader.stat(sealed.sha256)).toEqual({ sha256: sealed.sha256, size: bytes.length });
    expect((await collect(await reader.get(sealed.sha256))).equals(bytes)).toBe(true);
  });

  it('falls back to an ephemeral temp dir when IA_BLOB_DIR is unset or blank', async () => {
    const a = createBlobStore({} as NodeJS.ProcessEnv);
    const b = createBlobStore({ IA_BLOB_DIR: '  ' } as NodeJS.ProcessEnv);
    roots.push(a.rootDir, b.rootDir);
    // Each fallback store is its own throwaway root (not shared, not IA_BLOB_DIR).
    expect(a.rootDir).not.toBe(b.rootDir);
    const sealed = await a.put(Readable.from(Buffer.from('x')));
    expect(await b.stat(sealed.sha256)).toBeNull();
  });
});

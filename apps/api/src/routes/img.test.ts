import { describe, expect, it, beforeEach } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { InMemoryItemRepository } from '../repo/memory.js';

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

let app: FastifyInstance;
let repo: InMemoryItemRepository;

beforeEach(async () => {
  repo = new InMemoryItemRepository();
  app = buildServer(loadConfig(testEnv), { repo });
});

async function seedImage(
  identifier: string,
  filename: string,
  visibility: 'public' | 'private' = 'public',
) {
  await repo.ensureItem({ identifier, mediatype: 'image', visibility, createIfAbsent: true });
  await repo.putFileRevision({
    identifier,
    filename,
    source: 'original',
    sha256: 'a'.repeat(64),
    md5: 'b'.repeat(32),
    sha1: 'c'.repeat(40),
    size: 10n,
  });
}

describe('GET /services/img/{identifier} (archive.org thumbnail parity)', () => {
  it('redirects (302) to the representative image on the absolute download origin', async () => {
    await seedImage('pic-item', 'photo.jpg');
    const res = await app.inject({ method: 'GET', url: '/services/img/pic-item' });
    expect(res.statusCode).toBe(302);
    // Pages embed it from another address; a same-origin policy would read as a blocked picture.
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    // Absolute, pinned to the configured download origin (not a relative path that the browser
    // would resolve against the API origin) — keeps the three-origin isolation (CONTRACT §5).
    expect(res.headers['location']).toBe('https://dl.example.com/download/pic-item/photo.jpg');
  });

  it('encodes each path segment of a subfolder file in the redirect', async () => {
    await seedImage('deep', 'sub dir/a b.png');
    const res = await app.inject({ method: 'GET', url: '/services/img/deep' });
    expect(res.statusCode).toBe(302);
    expect(res.headers['location']).toBe(
      'https://dl.example.com/download/deep/sub%20dir/a%20b.png',
    );
  });

  it('prefers the derived __ia_thumb.jpg over a full-size image, for any mediatype', async () => {
    await repo.ensureItem({ identifier: 'album', mediatype: 'audio', visibility: 'public', createIfAbsent: true });
    for (const [filename, source] of [
      ['cover.jpg', 'original'],
      ['__ia_thumb.jpg', 'derivative'],
    ] as const) {
      await repo.putFileRevision({
        identifier: 'album',
        filename,
        source,
        sha256: 'a'.repeat(64),
        md5: 'b'.repeat(32),
        sha1: 'c'.repeat(40),
        size: 10n,
      });
    }
    const res = await app.inject({ method: 'GET', url: '/services/img/album' });
    expect(res.statusCode).toBe(302);
    expect(res.headers['location']).toBe('https://dl.example.com/download/album/__ia_thumb.jpg');
  });

  it('404s for an item with no image file', async () => {
    await repo.ensureItem({ identifier: 'txt', mediatype: 'texts', createIfAbsent: true });
    await repo.putFileRevision({
      identifier: 'txt',
      filename: 'book.pdf',
      source: 'original',
      sha256: 'a'.repeat(64),
      md5: 'b'.repeat(32),
      sha1: 'c'.repeat(40),
      size: 10n,
    });
    const res = await app.inject({ method: 'GET', url: '/services/img/txt' });
    expect(res.statusCode).toBe(404);
  });

  it('404s for an unknown or non-public item (anonymous tile surface)', async () => {
    const missing = await app.inject({ method: 'GET', url: '/services/img/ghost' });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['cross-origin-resource-policy']).toBe('cross-origin');
    await seedImage('secret', 'photo.jpg', 'private');
    const priv = await app.inject({ method: 'GET', url: '/services/img/secret' });
    expect(priv.statusCode).toBe(404);
  });
});

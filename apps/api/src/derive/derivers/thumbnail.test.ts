import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import type { DeriveContext, DeriveInput } from '@ia-foss/core';
import {
  MAX_SOURCE_BYTES,
  THUMB_FILENAME,
  pickThumbnailSource,
  thumbnailDeriver,
} from './thumbnail.js';

/**
 * Thumbnail deriver unit tests: `appliesTo` gating + a real resize/encode from a tiny generated PNG.
 * No blob store / queue / DB — the deriver reads bytes through an injected {@link DeriveContext}.
 */

const baseInput = (over: Partial<DeriveInput>): DeriveInput => ({
  identifier: 'photos',
  filename: 'pic.png',
  mediatype: 'image',
  sha256: 'a'.repeat(64),
  size: 123n,
  ...over,
});

function ctxFor(bytes: Buffer): DeriveContext {
  return { readOriginal: async () => bytes };
}

describe('thumbnailDeriver.appliesTo', () => {
  it('applies to a raster image file in an image item', () => {
    expect(thumbnailDeriver.appliesTo(baseInput({ filename: 'pic.png' }))).toBe(true);
    expect(thumbnailDeriver.appliesTo(baseInput({ filename: 'a/b/photo.JPEG' }))).toBe(true);
  });

  it('applies to a picture whatever the item mediatype (cover art, screenshots, scans)', () => {
    for (const mediatype of ['audio', 'texts', 'software', 'movies', 'data']) {
      expect(thumbnailDeriver.appliesTo(baseInput({ mediatype, filename: 'cover.jpg' }))).toBe(true);
    }
    expect(thumbnailDeriver.appliesTo(baseInput({ filename: 'drawing.svg' }))).toBe(true);
  });

  it('does not apply to engine-generated files or files that are not pictures', () => {
    expect(thumbnailDeriver.appliesTo(baseInput({ filename: THUMB_FILENAME }))).toBe(false);
    expect(thumbnailDeriver.appliesTo(baseInput({ filename: 'sub/__ia_other.png' }))).toBe(false);
    for (const filename of ['notes.txt', 'book.pdf', 'song.mp3', 'film.mp4', 'data.zip']) {
      expect(thumbnailDeriver.appliesTo(baseInput({ filename }))).toBe(false);
    }
  });

  it('does not apply to a picture too large to read into memory', () => {
    expect(thumbnailDeriver.appliesTo(baseInput({ size: MAX_SOURCE_BYTES }))).toBe(true);
    expect(thumbnailDeriver.appliesTo(baseInput({ size: MAX_SOURCE_BYTES + 1n }))).toBe(false);
  });

  it('with the item file list, applies only to the representative picture', () => {
    const siblings = ['track.mp3', 'scan10.png', 'scan2.png', 'notes.txt', THUMB_FILENAME];
    expect(thumbnailDeriver.appliesTo(baseInput({ filename: 'scan2.png', siblings }))).toBe(true);
    expect(thumbnailDeriver.appliesTo(baseInput({ filename: 'scan10.png', siblings }))).toBe(false);
    // A picture missing from the list (a locked file) is never the representative.
    expect(thumbnailDeriver.appliesTo(baseInput({ filename: 'a.png', siblings }))).toBe(false);
  });
});

describe('pickThumbnailSource', () => {
  it('picks the first picture in natural name order, ignoring non-pictures and __ia_ files', () => {
    expect(pickThumbnailSource(['b.jpg', 'a.txt', '__ia_thumb.jpg', 'A.png', '10.gif'])).toBe('10.gif');
    expect(pickThumbnailSource(['page10.png', 'page2.png'])).toBe('page2.png');
    expect(pickThumbnailSource(['book.pdf', 'song.mp3'])).toBeUndefined();
    expect(pickThumbnailSource([])).toBeUndefined();
  });
});

describe('thumbnailDeriver.run', () => {
  it('produces a valid, smaller JPEG __ia_thumb.jpg from a larger PNG', async () => {
    // A 400x400 solid-red PNG — larger than the 180px thumbnail box.
    const original = await sharp({
      create: { width: 400, height: 400, channels: 3, background: { r: 220, g: 20, b: 60 } },
    })
      .png()
      .toBuffer();

    const outputs = await thumbnailDeriver.run(baseInput({ size: BigInt(original.length) }), ctxFor(original));

    expect(outputs).toHaveLength(1);
    const out = outputs[0]!;
    expect(out.filename).toBe(THUMB_FILENAME);
    expect(out.format).toBe('Item Tile');
    expect(out.replace).toBe(true);

    // JPEG SOI magic bytes.
    expect(out.bytes[0]).toBe(0xff);
    expect(out.bytes[1]).toBe(0xd8);

    // Re-decode: a real JPEG, bounded to the 180px box, and smaller than the source.
    const meta = await sharp(out.bytes).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(180);
    expect(meta.height).toBe(180);
    expect(out.bytes.length).toBeLessThan(original.length);
  });

  it('does not enlarge an already-small image', async () => {
    const small = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 10, g: 10, b: 10 } },
    })
      .png()
      .toBuffer();
    const outputs = await thumbnailDeriver.run(baseInput({ filename: 'tiny.png' }), ctxFor(small));
    const meta = await sharp(outputs[0]!.bytes).metadata();
    expect(meta.width).toBe(64);
    expect(meta.height).toBe(48);
  });

  it('rasterizes an SVG and flattens transparency onto white', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><circle cx="20" cy="20" r="10" fill="#c00"/></svg>',
    );
    const outputs = await thumbnailDeriver.run(baseInput({ filename: 'drawing.svg' }), ctxFor(svg));
    const img = sharp(outputs[0]!.bytes);
    const meta = await img.metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(180);
    expect(meta.height).toBe(90);
    // Bottom-right corner is transparent in the SVG: white in the JPEG, not black.
    const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
    const last = (info.width * info.height - 1) * info.channels;
    expect(data[last]).toBeGreaterThan(240);
  });
});

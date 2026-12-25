import sharp from 'sharp';
import type { Deriver, DeriveContext, DeriveInput, DerivedOutput } from '@ia-foss/core';
import { THUMB_FILENAME } from '../names.js';

export { THUMB_FILENAME };

/**
 * Thumbnail deriver (archive.org parity: `__ia_thumb.jpg`, format `Item Tile`). ONE per item: a small
 * JPEG of the item's representative picture, which the search/browse tiles and `/services/img`
 * redirect to. Max 180px on the long edge (archive.org's thumbnail box), EXIF-rotated, flattened onto
 * white (JPEG has no alpha) and re-encoded as baseline JPEG.
 *
 * It applies to a picture in an item of ANY mediatype — an audio item's cover art, a software item's
 * screenshot, a scanned page next to a PDF — not only `image` items. The representative is the first
 * picture in natural file-name order ({@link pickThumbnailSource}), the same one the web app's
 * theater shows first (`apps/web/app/lib/preview.ts` `pickImages`). Items with no picture among their
 * files (PDF only, audio without a cover, video, plain data) get no thumbnail: nothing here renders a
 * PDF page or a video frame.
 *
 * Kept in `apps/api` (not core) because it needs the `sharp` native codec — core stays I/O- and
 * dependency-free (it owns only the {@link Deriver} port). The worker seals the output as a
 * `source='derivative'` FileRevision linked to the original (`derivedFromId`).
 */

/** Max edge length of the generated thumbnail, in px (archive.org's `__ia_thumb` box). */
const MAX_DIM = 180;

/** Largest original read into memory for a thumbnail. A bigger picture is skipped (no thumbnail from
 *  it); `/services/img` then falls back to the full-size file as before. */
export const MAX_SOURCE_BYTES = 256n * 1024n * 1024n;

/** Formats sharp (libvips, with its bundled librsvg) decodes. */
const SOURCE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'tif', 'tiff', 'bmp', 'avif', 'svg']);

function extOf(name: string): string {
  const base = name.split('/').pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

/** A file a thumbnail can be made from: a decodable picture that is not itself engine-generated
 *  (`__ia_thumb.jpg` and friends). */
export function isThumbnailSource(filename: string): boolean {
  const leaf = filename.split('/').pop() ?? filename;
  return !leaf.startsWith('__ia_') && SOURCE_EXTS.has(extOf(filename));
}

const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/**
 * The item's representative picture among `filenames`: the first in natural name order (`2.png`
 * before `10.png`), ties broken by plain string order so the choice is deterministic. Undefined when
 * the item has no picture.
 */
export function pickThumbnailSource(filenames: readonly string[]): string | undefined {
  let best: string | undefined;
  for (const name of filenames) {
    if (!isThumbnailSource(name)) continue;
    if (best === undefined) {
      best = name;
      continue;
    }
    const c = byName.compare(name, best);
    if (c < 0 || (c === 0 && name < best)) best = name;
  }
  return best;
}

export const thumbnailDeriver: Deriver = {
  module: 'thumbnail',
  moduleVersion: '2.0.0',

  appliesTo(input: DeriveInput): boolean {
    if (!isThumbnailSource(input.filename)) return false;
    if (input.size > MAX_SOURCE_BYTES) return false;
    // With the item's file list, only the representative picture makes the thumbnail, so the result
    // does not depend on which upload's job ran first. Without it (a caller that supplies no list),
    // any picture qualifies.
    if (input.siblings) return pickThumbnailSource(input.siblings) === input.filename;
    return true;
  },

  async run(input: DeriveInput, ctx: DeriveContext): Promise<DerivedOutput[]> {
    const original = await ctx.readOriginal();
    const bytes = await sharp(original, { failOn: 'none', animated: false })
      // Honour EXIF orientation so the thumbnail is upright, then drop metadata.
      .rotate()
      .resize({ width: MAX_DIM, height: MAX_DIM, fit: 'inside', withoutEnlargement: true })
      // Transparent PNG/SVG/GIF areas would otherwise come out black in a JPEG.
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 80, mozjpeg: false })
      .toBuffer();
    ctx.log?.('thumbnail derived', { identifier: input.identifier, bytes: bytes.length });
    // `replace`: when the representative picture changes (an earlier-sorting picture is added, or the
    // picture is overwritten), the thumbnail follows it.
    return [{ filename: THUMB_FILENAME, bytes, format: 'Item Tile', replace: true }];
  },
};

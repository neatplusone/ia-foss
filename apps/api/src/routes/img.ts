import { lockedNamesOf } from '../native/lockedFiles.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sendBareError } from '../native/errors.js';
import { isDarkened } from '../repo/types.js';
import { THUMB_FILENAME, waveformNames } from '../derive/names.js';

/**
 * Item thumbnail service (archive.org parity: `GET /services/img/{identifier}`). Search and
 * browse tiles reference this per identifier — they carry no file list, so the representative
 * image is resolved here (server-side, with DB access) and the request is 302-redirected to the
 * actual bytes on the download path. The derived `__ia_thumb.jpg` (derive worker) takes precedence;
 * until it exists (or when the worker is not running) the first inline-renderable image file is used.
 *
 * Only public items resolve (tiles are an anonymous surface); anything else, or an item with no
 * image file, is a 404 and the caller falls back to a glyph. Bytes are never proxied through
 * this route — it only redirects — so the download origin stays the single place raw bytes live.
 *
 * The redirect Location is ABSOLUTE, built from the configured, validated download origin
 * (`config.downloadBaseUrl`), NOT a relative `/download/...` path. The browser reaches this route
 * on the API origin; a relative Location would resolve against the API origin and pull bytes from
 * the wrong host when the three origins differ (public mode, CONTRACT §5 — app/replay/download are
 * distinct sites). Pinning it to the download origin keeps the raw-bytes isolation intact.
 */
export function registerImgRoutes(app: FastifyInstance): void {
  app.get('/services/img/:identifier', imgHandler);
}

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg']);

function extOf(name: string): string {
  const base = name.split('/').pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

async function imgHandler(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  // Every page of the archive shows these as pictures from another address. The edge's default
  // (`same-origin`) would make the browser report a missing picture as a blocked one; the answer is
  // only ever a redirect to a public file or "no thumbnail", so any page may embed it.
  reply.header('cross-origin-resource-policy', 'cross-origin');
  const identifier = (req.params as Record<string, string>).identifier!;
  const item = await req.server.deps.repo.getItem(identifier);
  // A DARKENED item (moderation 451, D27) has no thumbnail — never redirect to its (now-451) bytes.
  // The tile falls back to a glyph, matching the non-disclosing 404 used for non-public items.
  if (!item || item.visibility !== 'public' || item.state !== 'active' || isDarkened(item)) {
    return sendBareError(reply, 404, 'no thumbnail');
  }

  let pick: string | undefined;
  // Derived `__ia_thumb.jpg` (Phase 4 derive) takes precedence — it is the purpose-built, size-
  // bounded thumbnail (archive.org parity), so prefer it over an arbitrary full-size image file when
  // the derive worker has produced one (current revision complete).
  // A locked file's bytes — and those of anything made from it, a thumbnail included — are refused to
  // the public, so none of them can be what a tile points at.
  const lockedNames = lockedNamesOf(item);
  const thumb = item.files.get(THUMB_FILENAME);
  if (
    thumb?.currentRevision &&
    thumb.currentRevision.state === 'complete' &&
    !lockedNames.has(THUMB_FILENAME)
  ) {
    pick = THUMB_FILENAME;
  }
  if (!pick) {
    // The waveform picture made of a sound file is a working file of the player, never the
    // item's picture: an album uploaded without a cover has no tile, not a chart of track 1.
    const waveforms = waveformNames(item.files.keys());
    for (const [filename, file] of item.files) {
      if (lockedNames.has(filename)) continue;
      if (file.currentRevision?.source === 'derivative' && waveforms.has(filename)) continue;
      if (file.currentRevision && IMAGE_EXT.has(extOf(filename))) {
        pick = filename;
        break;
      }
    }
  }
  if (!pick) return sendBareError(reply, 404, 'no thumbnail');

  // Same per-segment encoding as the download links (apps/web `downloadUrl`): encode each path
  // segment on its own so subfolder `/`s survive; drop empty segments (no `//`).
  const path = pick
    .split('/')
    .filter((s) => s !== '')
    .map(encodeURIComponent)
    .join('/');
  const base = req.server.config.downloadBaseUrl.replace(/\/+$/, '');
  const location = `${base}/download/${encodeURIComponent(identifier)}/${path}`;
  // 302 (not 301): the representative file can change as the item is re-derived/overwritten.
  return reply.status(302).header('location', location).header('cache-control', 'no-cache').send();
}

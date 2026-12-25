/**
 * The item's MP3 playlist — `GET /playlist/{identifier}` (archive.org's "VBR M3U" row in the
 * download box: `/download/{id}/{id}_vbr.m3u`). Not a stored file: it is written when asked for,
 * one line per track in the player's order, each an absolute address on the download origin that a
 * music player opens to play the whole item.
 *
 * WHAT IT MAY SAY. Exactly what the item page shows the same visitor, decided the same way:
 *   - the item is read ANONYMOUSLY first (public + unlisted only). A private item reads back as
 *     not found; only its OWNER — a database check that they created it, never anything in the
 *     request — gets the owner-aware read. Darkened, missing and someone else's private item all
 *     answer the same 404, so the route never confirms that an identifier exists;
 *   - a login-gated item answers 403 to a visitor who is not signed in (the page shows them the
 *     login wall instead of the player);
 *   - locked files are left out for everyone but the owner, as in the player;
 *   - each address carries the token the page would give that visitor for that file
 *     (`tokenForFile`), or none. The file service stays the one place that hands out bytes.
 */
import { downloadUrl, fetchItem, fetchItemForViewer } from '../../lib/api';
import { getSession } from '../../lib/session';
import { isItemRestricted, lockedFilesOf, tokenForFile } from '../../lib/download-token';
import { getOwnedItem } from '../../lib/owner-manage';
import { buildM3u, pickPlaylistTracks } from '../../details/[identifier]/audio';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A non-disclosing plain-text refusal (the same for every blocked case). */
function deny(status: 403 | 404): Response {
  return new Response(status === 403 ? 'Forbidden' : 'Not found', {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    },
  });
}

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ identifier: string }> },
): Promise<Response> {
  const { identifier } = await ctx.params;

  const uid = (await getSession())?.user?.id;
  const owned = uid ? await getOwnedItem(uid, identifier) : null;
  let item = await fetchItem(identifier);
  if (!item.found && !item.darkened && !item.error && uid && owned?.visibility === 'private') {
    item = await fetchItemForViewer(identifier, uid);
  }
  if (!item.found || item.darkened || item.mediatype !== 'audio') return deny(404);

  const isOwner = Boolean(owned);
  const restricted = isItemRestricted(item.metadata);
  const signedIn = Boolean(uid);
  if (restricted && !signedIn) return deny(403);

  const locked = lockedFilesOf(item.metadata, item.files ?? []);
  const files = (item.files ?? []).filter((f) => isOwner || !locked.has(f.name));
  const tracks = pickPlaylistTracks(files);
  if (tracks.length === 0) return deny(404);

  const body = buildM3u(
    tracks.map((t) => ({
      label: t.label,
      length: t.length,
      url: downloadUrl(
        identifier,
        t.name,
        tokenForFile(identifier, t.name, {
          locked,
          isOwner,
          restricted,
          signedIn,
          ownerOfPrivate: owned?.visibility === 'private',
        }),
      ),
    })),
  );

  // Identifiers are letters, digits, `.`, `_` and `-`; anything else is dropped from the file name.
  const filename = `${identifier.replace(/[^A-Za-z0-9._-]/g, '')}_vbr.m3u`;
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'audio/x-mpegurl; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'x-content-type-options': 'nosniff',
      // Made for this visitor (it can carry their file tokens): never stored by anything shared.
      'cache-control': 'private, no-store',
    },
  });
}

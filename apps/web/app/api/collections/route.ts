/**
 * Create a collection — `POST /api/collections`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * A collection is an item of mediatype `collection`, so this is the upload proxy's item-creation
 * step with that type: same-origin check, a signed-in member with a confirmed email address, then
 * the real write to the items service with the member's OWN key — which is what makes the member
 * the collection's owner. An optional picture is stored as the collection's one file; the site
 * shows it as the collection's image.
 *
 * Unlike an upload, this never adds to something that already exists: an identifier that is taken
 * (by anyone, for anything) is refused, so an existing item can not be turned into a collection.
 *
 * Form fields: `title`, `identifier` (optional — suggested from the title), `description`,
 * `image` (optional file). Response: `{ ok, identifier, detailsUrl }` or `{ ok: false, error }`.
 */
import { defaultVisibility, isVisibilityAllowed } from '@ia-foss/core';
import { itemsFetch } from '../../lib/items-fetch';
import { getSession } from '../../lib/session';
import { isSameOrigin, jsonResponse } from '../../lib/same-origin';
import { recoverActiveSecret } from '../../lib/keypair';
import { lowAuthHeader, metadataToIas3Headers } from '../../lib/ias3-upload';
import { imageExtension, imageProblem, validateCollection } from '../../lib/collection-create';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const IA_API_BASE_URL = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');

/** A description up to this many bytes rides in a header; a longer one is sent as an edit. */
const DESCRIPTION_HEADER_BYTES = 2000;

const DOWN = 'The archive could not create your collection right now. Please try again in a moment.';
const taken = (identifier: string): string =>
  `The identifier "${identifier}" is already in use. Choose another one.`;

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return jsonResponse({ ok: false, error: 'You must be signed in to create a collection.' }, 401);
  }
  if (session?.user?.emailVerified === false) {
    return jsonResponse(
      {
        ok: false,
        error:
          'Confirm your email address to create collections. Open the link we emailed you, then try again.',
      },
      403,
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonResponse({ ok: false, error: 'The form could not be read. Please try again.' }, 400);
  }
  const text = (k: string): string | undefined => {
    const v = form.get(k);
    return typeof v === 'string' ? v : undefined;
  };
  const checked = validateCollection({
    title: text('title'),
    identifier: text('identifier'),
    description: text('description'),
  });
  if (!checked.ok) return jsonResponse({ ok: false, error: checked.error }, 400);
  const { title, identifier, description } = checked.value;

  const rawImage = form.get('image');
  const image = rawImage && typeof rawImage !== 'string' && rawImage.size > 0 ? rawImage : null;
  if (image) {
    const problem = imageProblem(image);
    if (problem) return jsonResponse({ ok: false, error: problem }, 400);
  }

  const creds = await recoverActiveSecret(userId);
  if (!creds) {
    return jsonResponse(
      {
        ok: false,
        error:
          'Your account cannot create collections yet. If you have not confirmed your email ' +
          'address, open the link we sent you; otherwise reload the page and try again.',
      },
      403,
    );
  }
  const authorization = lowAuthHeader(creds.accessKey, creds.secret);
  const itemUrl = `${IA_API_BASE_URL}/${encodeURIComponent(identifier)}`;
  const metadataUrl = `${IA_API_BASE_URL}/metadata/${encodeURIComponent(identifier)}`;

  // Is the identifier free? Asked AS THE MEMBER, so their own private items answer too. Someone
  // else's private item looks free here and is refused by the items service on the write below.
  try {
    const current = await itemsFetch(metadataUrl, { cache: 'no-store', headers: { authorization } });
    if (current.status === 451) return jsonResponse({ ok: false, error: taken(identifier) }, 409);
    if (!current.ok) return jsonResponse({ ok: false, error: DOWN }, 502);
    const data = (await current.json()) as Record<string, unknown>;
    if (data && Object.keys(data).length > 0) {
      return jsonResponse({ ok: false, error: taken(identifier) }, 409);
    }
  } catch {
    return jsonResponse({ ok: false, error: DOWN }, 502);
  }

  const longDescription =
    Buffer.byteLength(description, 'utf8') > DESCRIPTION_HEADER_BYTES ? description : '';
  const meta: Record<string, string[]> = { title: [title], mediatype: ['collection'] };
  if (description && !longDescription) meta.description = [description];
  const creatorName = session.user?.name?.trim();
  if (creatorName) meta.uploader = [creatorName];

  // A collection is there to be browsed, so it is public whenever this archive allows that.
  const visibility = isVisibilityAllowed('public') ? 'public' : defaultVisibility();

  let made: Response;
  try {
    made = await itemsFetch(itemUrl, {
      method: 'PUT',
      headers: {
        authorization,
        'x-archive-auto-make-bucket': '1',
        'x-archive-visibility': visibility,
        ...metadataToIas3Headers(meta),
      },
    });
  } catch {
    return jsonResponse({ ok: false, error: DOWN }, 502);
  }
  if (!made.ok) {
    if (made.status === 403) return jsonResponse({ ok: false, error: taken(identifier) }, 409);
    if (made.status === 429) {
      return jsonResponse(
        { ok: false, error: 'You are doing that too often. Please wait a moment and try again.' },
        429,
      );
    }
    return jsonResponse({ ok: false, error: DOWN }, made.status >= 500 ? 502 : 400);
  }

  const detailsUrl = `/details/${encodeURIComponent(identifier)}`;
  const partial = (what: string): Response =>
    jsonResponse(
      {
        ok: false,
        error: `Your collection was created, but ${what} could not be saved. Open the collection and choose Edit to add it.`,
        identifier,
        detailsUrl,
      },
      502,
    );

  if (longDescription) {
    const patch = new URLSearchParams();
    patch.set('-patch', JSON.stringify([{ op: 'add', path: '/description', value: longDescription }]));
    patch.set('-target', 'metadata');
    const saved = await itemsFetch(metadataUrl, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/x-www-form-urlencoded' },
      body: patch.toString(),
    }).catch(() => null);
    if (!saved || !saved.ok) return partial('its description');
  }

  if (image) {
    // Stored under a fixed name so replacing the picture later replaces this one file.
    const filename = `${identifier}.${imageExtension(image.name)}`;
    const stored = await itemsFetch(`${itemUrl}/${encodeURIComponent(filename)}`, {
      method: 'PUT',
      headers: { authorization, 'content-type': image.type || 'application/octet-stream' },
      body: image,
    }).catch(() => null);
    if (!stored || !stored.ok) return partial('its image');
  }

  return jsonResponse({ ok: true, identifier, detailsUrl }, 200);
}

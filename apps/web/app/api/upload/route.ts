/**
 * Browser-upload proxy (Phase 6, slice d) — `POST /api/upload`, same-origin, SERVER-SIDE ONLY.
 *
 * This is the ONLY bridge from a browser session to an ias3 write. The app session cookie is
 * host-only on APP_ORIGIN (CONTRACT §5), so a browser can never speak ias3 directly; it POSTs a
 * multipart form here, and this handler — after authenticating the session and recovering the
 * caller's own ias3 secret server-side — performs the real `LOW`-authed ias3 PUT(s) to apps/api.
 * Because the PUT carries the user's own keypair, apps/api attributes `createdById` from the
 * verified keypair exactly as it would for a raw `ia`-CLI upload (session-subsystem design §2B).
 *
 * Guarantees: the secret never reaches the client and is never logged; the request must be
 * same-origin (CSRF defense-in-depth atop the SameSite cookie); files are streamed through to
 * apps/api rather than re-buffered as Buffers.
 */
import { itemsFetch } from '../../lib/items-fetch';
import { MAX_VALUE_LENGTH } from '../../lib/item-edit';
import { cleanDescriptionHtml } from '../../lib/description-clean';
import { createHash } from 'node:crypto';
import { getSession } from '../../lib/session';
import { recoverActiveSecret } from '../../lib/keypair';
import {
  buildMetadataMap,
  deriveIdentifier,
  isReservedIdentifier,
  lowAuthHeader,
  metadataToIas3Headers,
  s3ErrorMessage,
  STORAGE_DOWN,
  storageDown,
  sanitizeFilename,
} from '../../lib/ias3-upload';
import { isUploadVisibility } from '../../lib/upload-preset';
import { getEditableItem } from '../../lib/owner-manage';
import { defaultVisibility, isVisibilityAllowed } from '@ia-foss/core';

/** A description up to this many bytes rides in a header; a longer one is sent as an edit. */
const DESCRIPTION_HEADER_BYTES = 2000;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Server-side ias3 base (internal; never exposed to the browser). Mirrors app/lib/api.ts. */
const IA_API_BASE_URL = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

// --- CSRF / same-origin guard ------------------------------------------------------------------

function hostOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

/** Hosts this app answers on: its own request host, a forwarded host, and any configured origin. */
function allowedHosts(req: Request): Set<string> {
  const hosts = new Set<string>();
  const selfHost = hostOf(req.url);
  if (selfHost) hosts.add(selfHost);
  const forwarded = req.headers.get('x-forwarded-host');
  if (forwarded) hosts.add(forwarded);
  for (const envKey of ['IA_BASE_URL', 'BETTER_AUTH_URL', 'IA_APP_ORIGIN']) {
    const h = hostOf(process.env[envKey]);
    if (h) hosts.add(h);
  }
  return hosts;
}

/**
 * Same-origin check. A browser `fetch`/form POST always carries `Origin`; if it is present it must
 * name a host this app answers on, otherwise the request is cross-site and rejected. An absent
 * `Origin` (a non-browser client, or a proxy that strips it) falls through to the SameSite cookie +
 * session check below, so it cannot bypass auth.
 */
function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  const originHost = hostOf(origin);
  if (!originHost) return false;
  return allowedHosts(req).has(originHost);
}

// --- ias3 upstream helpers ---------------------------------------------------------------------

/** Map an upstream ias3 status to the status we surface: pass client errors through, mask 5xx. */
function proxyStatus(upstream: number): number {
  return upstream >= 500 ? 502 : upstream;
}

/** Stream a File once to compute its hex MD5 (for `Content-MD5`) without buffering a second copy. */
async function md5OfFile(file: File): Promise<string> {
  const hash = createHash('md5');
  const reader = file.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) hash.update(value);
  }
  return hash.digest('hex');
}

// --- handler -----------------------------------------------------------------------------------

export async function POST(req: Request): Promise<Response> {
  // 1. CSRF / same-origin hardening (before any auth work).
  if (!isSameOrigin(req)) {
    return json({ ok: false, error: 'Cross-origin upload blocked.' }, 403);
  }

  // 2. Require an authenticated session (the session cookie is host-only on APP_ORIGIN).
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return json({ ok: false, error: 'You must be signed in to upload.' }, 401);
  }

  // 2b. Email-verified gate (slice f). Uploading is a privileged action gated on a verified
  // address — the keypair itself is only issued on the emailVerified false→true event
  // (auth.ts afterEmailVerification), and apps/api independently rejects an unverified keypair
  // (ias3 requireVerifiedAuth). This is the explicit, user-facing front door: fail fast with a
  // clear message BEFORE any multipart parse or credential recovery, rather than surfacing the
  // downstream "no active key" 403. We deliberately do NOT flip Better-Auth's
  // `requireEmailVerification` (which would block sign-in and break the demo flow) — the gate
  // lives in the privileged paths instead.
  if (session?.user?.emailVerified === false) {
    return json(
      {
        ok: false,
        error:
          'Verify your email address to enable uploads. Check your inbox for the verification ' +
          'link, then try again.',
      },
      403,
    );
  }

  // 3. Parse multipart/form-data (platform parser — no third-party multipart dep).
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json({ ok: false, error: 'Expected a multipart/form-data upload.' }, 400);
  }

  const field = (k: string): string | undefined => {
    const v = form.get(k);
    return typeof v === 'string' ? v : undefined;
  };
  const multi = (k: string): string[] =>
    form.getAll(k).filter((v): v is string => typeof v === 'string');

  const files = form.getAll('file').filter((v): v is File => typeof v !== 'string' && v != null);
  if (files.length === 0) {
    return json({ ok: false, error: 'Attach at least one file to upload.' }, 400);
  }

  // 4. Resolve + validate the identifier.
  const { identifier, error: idError } = deriveIdentifier(field('identifier'), field('title'));
  if (idError || !identifier) {
    return json({ ok: false, error: idError ?? 'Invalid identifier.' }, 400);
  }
  if (isReservedIdentifier(identifier)) {
    return json(
      { ok: false, error: `"${identifier}" is a reserved identifier; choose another.` },
      400,
    );
  }

  // 5. Visibility (dedicated out-of-band header, CONTRACT addendum §SESSION-03). Default public.
  const visRaw = field('visibility');
  const visibility = visRaw && isUploadVisibility(visRaw) ? visRaw : defaultVisibility();
  if (!isVisibilityAllowed(visibility)) {
    return json(
      { ok: false, error: `This archive does not allow ${visibility} items. Choose another visibility.` },
      400,
    );
  }

  // 6. Metadata → ias3 headers (repeated subject/collection numbered, uri()-encoded as needed).
  // A long description does not fit in request headers (they have a small total size limit), so
  // it travels separately, as a normal metadata edit, right after the item is created.
  // It is HTML from the formatting editor: only what the item page shows is kept.
  const description = cleanDescriptionHtml(field('description') ?? '') || undefined;
  if (description && description.length > MAX_VALUE_LENGTH) {
    return json(
      {
        ok: false,
        error: `The description is too long (${description.length.toLocaleString('en-US')} characters; the most is ${MAX_VALUE_LENGTH.toLocaleString('en-US')}).`,
      },
      400,
    );
  }
  const longDescription =
    description && Buffer.byteLength(description, 'utf8') > DESCRIPTION_HEADER_BYTES ? description : undefined;
  const metaMap = buildMetadataMap({
    title: field('title'),
    description: longDescription ? undefined : description,
    creator: field('creator'),
    date: field('date'),
    mediatype: field('mediatype'),
    licenseurl: field('licenseurl'),
    language: field('language'),
    subject: multi('subject'),
    collection: multi('collection'),
  });
  // Stamp the uploader as item metadata (archive.org stores `uploader`), so the revamped /details
  // shows "Uploaded by {name}". Use the signed-in user's DISPLAY NAME only — never the email, which
  // would leak a PII address into public metadata. Absent name ⇒ no uploader field (degrade clean).
  const uploaderName = session.user?.name?.trim();
  if (uploaderName) metaMap.uploader = [uploaderName];
  const metaHeaders = metadataToIas3Headers(metaMap);

  // 7. Recover the caller's ias3 credentials server-side. No active key ⇒ unverified ⇒ 403.
  const creds = await recoverActiveSecret(userId);
  if (!creds) {
    return json(
      {
        ok: false,
        error:
          'Your account cannot upload yet. If you have not confirmed your email address, open the ' +
          'link we sent you; otherwise reload the page and try again.',
      },
      403,
    );
  }
  const authorization = lowAuthHeader(creds.accessKey, creds.secret);

  // 8. Make the bucket (create the item), carrying metadata + visibility atomically.
  const DOWN = 'The archive could not store your upload right now. Please try again in a moment.';
  let makeBucket: Response;
  try {
    makeBucket = await itemsFetch(`${IA_API_BASE_URL}/${encodeURIComponent(identifier)}`, {
      method: 'PUT',
      headers: {
        authorization,
        'x-archive-auto-make-bucket': '1',
        // A NEW item or nothing: an address already in use is refused, and that item is not
        // touched (this page sends a whole new item's details, which would overwrite its own).
        'x-ia-create-only': '1',
        'x-archive-visibility': visibility,
        ...metaHeaders,
      },
    });
  } catch {
    // The storage service did not answer at all: say so plainly instead of a bare server error.
    return json({ ok: false, error: DOWN }, 502);
  }
  if (makeBucket.status === 409) {
    // Files are added to an existing item from its file editor, by the people who may change it.
    const editable = await getEditableItem(userId, identifier).catch(() => null);
    return json(
      {
        ok: false,
        error: editable
          ? `There is already an item at this address (${identifier}). To add these files to it, use its file editor.`
          : `There is already an item at this address (${identifier}). Choose another Page URL.`,
        ...(editable ? { editUrl: `/edit/${encodeURIComponent(identifier)}/files` } : {}),
      },
      409,
    );
  }
  if (!makeBucket.ok) {
    return json(
      {
        ok: false,
        error: storageDown(makeBucket)
          ? STORAGE_DOWN
          : makeBucket.status >= 500
            ? DOWN
            : `Upload failed: ${await s3ErrorMessage(makeBucket)}`,
        status: makeBucket.status,
      },
      proxyStatus(makeBucket.status),
    );
  }

  // 8b. The long description, as a metadata edit on the item just created.
  if (longDescription) {
    const form = new URLSearchParams();
    form.set('-patch', JSON.stringify([{ op: 'add', path: '/description', value: longDescription }]));
    form.set('-target', 'metadata');
    const saved = await itemsFetch(`${IA_API_BASE_URL}/metadata/${encodeURIComponent(identifier)}`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    }).catch(() => null);
    if (!saved || !saved.ok) {
      return json(
        {
          ok: false,
          error:
            'Your item was created, but its description could not be saved and no files were added. ' +
            'Open the item, choose Edit to add the description, and upload the files again.',
          identifier,
        },
        502,
      );
    }
  }

  // 9. Upload each file (single whole-body PUT — ias3 has no multipart, CONTRACT §7). The parsed
  //    `File` is passed through to undici as the body by reference (same in-memory blob the
  //    multipart parser already holds — no second Buffer copy), and undici derives Content-Length
  //    from it. `Content-MD5` is computed in one streaming pass so apps/api verifies integrity.
  for (const file of files) {
    const filename = sanitizeFilename(file.name);
    const contentMd5 = await md5OfFile(file);
    let res: Response;
    try {
      res = await itemsFetch(
        `${IA_API_BASE_URL}/${encodeURIComponent(identifier)}/${encodeURIComponent(filename)}`,
        {
          method: 'PUT',
          headers: {
            authorization,
            'x-archive-auto-make-bucket': '1',
            'content-md5': contentMd5,
          },
          body: file,
        },
      );
    } catch {
      // The storage service did not answer at all: say so plainly instead of a bare server error.
      return json(
        {
          ok: false,
          error: `Upload of "${filename}" failed. ${DOWN}`,
        },
        502,
      );
    }
    if (!res.ok) {
      return json(
        {
          ok: false,
          error:
            storageDown(res)
              ? `Upload of "${filename}" failed. ${STORAGE_DOWN}`
              : res.status >= 500
              ? `Upload of "${filename}" failed. ${DOWN}`
              : `Upload of "${filename}" failed: ${await s3ErrorMessage(res)}`,
          status: res.status,
        },
        proxyStatus(res.status),
      );
    }
  }

  // 10. Success — point the browser at the app's own details page (never an internal URL).
  return json(
    { ok: true, identifier, detailsUrl: `/details/${encodeURIComponent(identifier)}` },
    200,
  );
}

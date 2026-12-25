import { pageMetadata, pageTitle } from '../lib/page-title';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getEditableItem } from '../lib/owner-manage';
import { UploadIcon } from '../components/icons';
import { getSession, isOpenRegistration } from '../lib/session';
import { mailConfigured } from '../lib/mail';
import { parsePreset } from '../lib/upload-preset';
import { allowedVisibilities, isStaffRole } from '@ia-foss/core';
import { getPrisma } from '@ia-foss/db';
import { fetchMyItems, fetchSearch } from '../lib/api';
import { COMMUNITY_COLLECTIONS } from '../lib/collection-create';
import type { CollectionChoice } from './CollectionPicker';

const hasVisibilityParam = (sp?: Record<string, string | string[] | undefined>) =>
  sp?.visibility !== undefined;
import { UploadForm } from './UploadForm';

/**
 * Upload page (archive.org-style /upload). SERVER component: it reads the Better-Auth session
 * server-side (slice b) to decide what to render, and parses the 2013-beta-uploader-style URL-query
 * presets (`/upload?title=…&collection=foo&subject=a&subject=b&mediatype=texts`) so the deep-link
 * prefills the form. Signed-in + verified users get the real upload form (a client component that
 * POSTs to the same-origin `/api/upload` proxy); everyone else gets a sign-in / verify prompt. The
 * raw ias3 (`ia` CLI / internetarchive) path stays documented for drop-in compat parity.
 */
export function generateMetadata() {
  return pageMetadata(pageTitle('Upload'));
}
export const dynamic = 'force-dynamic';

export default async function UploadPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = (await searchParams) ?? {};
  const allowed = allowedVisibilities();
  const parsed = parsePreset(sp);
  // A link may ask for a visibility this archive does not allow; fall back to the archive's default.
  const preset = allowed.includes(parsed.visibility) && hasVisibilityParam(sp)
    ? parsed
    : { ...parsed, visibility: allowed[0]! };
  const session = await getSession();
  const user = session?.user;
  // archive.org's "upload to this item" link (`/upload?identifier=X`): files are added to an item
  // that already exists from its file editor, not from the form that makes a new one.
  const asked = preset.identifier.trim();
  if (user?.id && asked && (await getEditableItem(user.id, asked).catch(() => null))) {
    redirect(`/edit/${encodeURIComponent(asked)}/files`);
  }
  // The collections offered in the form's Collection search: the member's own, the community
  // collections, and — for the people who run the archive, who may add to any — every other
  // public collection. The server checks the choice again on upload.
  const collectionChoices = user?.id && user.emailVerified ? await collectionChoicesFor(user.id) : [];

  const canUpload = Boolean(user?.emailVerified);

  return (
    <main className="content">
      <div className={`container upload-wrap${canUpload ? ' upload-wrap-wide' : ''}`}>
        {/* The form has archive.org's own centred heading, and drops it once files are chosen. */}
        {canUpload ? null : (
          <h1 className="upload-title">
            <UploadIcon size={24} aria-hidden /> Upload
          </h1>
        )}

        {!user ? (
          <SignInPrompt openRegistration={isOpenRegistration()} />
        ) : !user.emailVerified ? (
          <VerifyEmailPrompt email={user.email} mail={mailConfigured()} />
        ) : (
          <>
            <UploadForm preset={preset} visibilities={allowed} collectionChoices={collectionChoices} />
            <Ias3Reference centred />
          </>
        )}
      </div>
    </main>
  );
}

function SignInPrompt({ openRegistration }: { openRegistration: boolean }) {
  return (
    <>
      <p className="upload-lead">
        You need to be signed in to upload. What you upload appears under your account.
      </p>
      <section className="upload-card muted">
        <h2>Sign in to upload</h2>
        <p>
          {openRegistration
            ? 'Log in (or create a free account) to publish items from your browser.'
            : 'Log in to publish items. Accounts on this archive are created by the people who run it.'}
        </p>
        <div className="form-actions">
          <Link href="/login" className="btn btn-primary">
            Log in to upload
          </Link>
          {openRegistration ? (
            <Link href="/signup" className="btn">
              Create an account
            </Link>
          ) : null}
        </div>
      </section>
      <Ias3Reference />
    </>
  );
}

function VerifyEmailPrompt({ email, mail }: { email?: string | null; mail: boolean }) {
  return (
    <>
      <p className="upload-lead">
        You are signed in{email ? ` as ${email}` : ''}, but your email address is not verified yet.
      </p>
      <p className="notice" role="status">
        {mail
          ? 'Open the link we emailed you to activate your account. Once that is done, this page becomes the upload form.'
          : 'This archive cannot send email, so no confirmation link was sent. Ask the people who run this archive to confirm your account, and tell them the email address you signed up with. Once that is done, this page becomes the upload form.'}
      </p>
      <Ias3Reference />
    </>
  );
}

async function collectionChoicesFor(userId: string): Promise<CollectionChoice[]> {
  const byTitle = (a: CollectionChoice, b: CollectionChoice) =>
    a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) || a.identifier.localeCompare(b.identifier);
  const [mine, role] = await Promise.all([
    fetchMyItems(userId),
    getPrisma().user.findUnique({ where: { id: userId }, select: { role: true } }).then((u) => u?.role ?? null),
  ]);
  const yours: CollectionChoice[] = mine
    .filter((d) => d.mediatype === 'collection' && !d.darkened)
    .map((d) => ({ identifier: d.identifier, title: d.title || d.identifier, group: 'yours' as const }))
    .sort(byTitle);
  const seen = new Set(yours.map((c) => c.identifier));
  const community: CollectionChoice[] = COMMUNITY_COLLECTIONS.filter((c) => !seen.has(c.identifier)).map((c) => ({
    identifier: c.identifier,
    title: c.title,
    group: 'community' as const,
  }));
  for (const c of community) seen.add(c.identifier);
  let other: CollectionChoice[] = [];
  if (isStaffRole(role)) {
    const found = await fetchSearch('', 'collection', '', { rows: 1000, noDescription: true });
    other = found.docs
      .filter((d) => !seen.has(d.identifier))
      .map((d) => ({ identifier: d.identifier, title: d.title || d.identifier, group: 'other' as const }))
      .sort(byTitle);
  }
  return [...yours, ...community, ...other];
}

/** Scripted uploads are a developer feature; the details live with the key in account settings. */
function Ias3Reference({ centred = false }: { centred?: boolean }) {
  return (
    <p className="upload-foot" style={{ marginTop: 18, ...(centred ? { textAlign: 'center' as const } : {}) }}>
      Uploading from a script or another program? Your upload key and instructions are in{' '}
      <Link href="/account/s3">the S3-Like API Keys page</Link>.
    </p>
  );
}

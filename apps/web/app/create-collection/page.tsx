import Link from 'next/link';
import { pageMetadata, pageTitle } from '../lib/page-title';
import { getSession, isOpenRegistration } from '../lib/session';
import { mailConfigured } from '../lib/mail';
import { COMMUNITY_COLLECTIONS } from '../lib/collection-create';
import { CollectionForm } from './CollectionForm';

/**
 * "Create a collection" (/create-collection). SERVER component: any signed-in member with a
 * confirmed email address may make a collection of their own; everyone else is asked to sign in.
 * The form itself is a client component posting to the same-origin `/api/collections`.
 */
export function generateMetadata() {
  return pageMetadata(pageTitle('Create a collection'));
}
export const dynamic = 'force-dynamic';

export default async function CreateCollectionPage() {
  const session = await getSession();
  const user = session?.user;
  const handle = (user as { username?: string | null } | undefined)?.username?.trim();
  const profileHref = handle ? `/details/@${encodeURIComponent(handle)}?tab=collections` : null;

  return (
    <main className="content">
      <div className="container upload-wrap">
        <h1 className="upload-title">Create a collection</h1>

        {!user ? (
          <>
            <p className="upload-lead">
              You need to be signed in to create a collection. It appears under your account.
            </p>
            <section className="upload-card muted">
              <h2>Sign in to create a collection</h2>
              <div className="form-actions">
                <Link href="/login" className="btn btn-primary">
                  Log in
                </Link>
                {isOpenRegistration() ? (
                  <Link href="/signup" className="btn">
                    Create an account
                  </Link>
                ) : null}
              </div>
            </section>
          </>
        ) : !user.emailVerified ? (
          <p className="notice" role="status">
            {mailConfigured()
              ? 'Your email address is not confirmed yet. Open the link we emailed you; once that is done, this page becomes the form.'
              : 'Your email address is not confirmed yet. This archive cannot send email, so no confirmation link was sent. Ask the people who run this archive to confirm your account, and tell them the email address you signed up with. Once that is done, this page becomes the form.'}
          </p>
        ) : (
          <>
            <p className="upload-lead">
              A collection is a page that gathers items under one title. You decide which of your
              items go into it: name it when you <Link href="/upload">upload</Link>, or add it to
              an item you already have from that item&rsquo;s Edit page.
              {profileHref ? (
                <>
                  {' '}
                  Collections you create are listed on{' '}
                  <Link href={profileHref}>your profile</Link>.
                </>
              ) : null}
            </p>
            <CollectionForm profileHref={profileHref} />
            <p className="upload-foot" style={{ marginTop: 18 }}>
              Only you (and the people who run this archive) can add items to a collection you
              create. Everyone can add to the community collections:{' '}
              {COMMUNITY_COLLECTIONS.map((c, i) => (
                <span key={c.identifier}>
                  {i > 0 ? ', ' : ''}
                  <Link href={`/details/${c.identifier}`}>{c.title}</Link>
                </span>
              ))}
              .
            </p>
          </>
        )}
      </div>
    </main>
  );
}

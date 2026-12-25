import { pageMetadata, pageTitle } from '../../lib/page-title';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getSession } from '../../lib/session';
import { getUserStorageUsage } from '../../lib/quota';
import { formatStorageSize } from '../../lib/api';
import { getPrisma } from '@ia-foss/db';
import { SettingsForm } from './SettingsForm';
import { DeleteAccount } from './DeleteAccount';
import { ProfilePicture } from './ProfilePicture';
import { pictureUrlFor } from '../../lib/profile';
import { sendingEnabled } from '../../lib/archive-org-account';
import { mailConfigured } from '../../lib/mail';

/**
 * Account Settings, laid out like archive.org's: heading with Cancel / Save Changes, then the
 * screenname, the page address, the password. `/account` itself redirects to the profile. The
 * upload keys have their own page at `/account/s3`. Requires a session.
 */
export function generateMetadata() {
  return pageMetadata(pageTitle('Account settings'));
}
export const dynamic = 'force-dynamic';

export default async function AccountPage() {
  const session = await getSession();
  const user = session?.user;
  if (!user) redirect('/login?next=/account/settings');

  // The public handle and the "about" text live on the user row; read them fresh so a save shows.
  const row = await getPrisma()
    .user.findUnique({ where: { id: user.id }, select: { name: true, username: true, bio: true, updatedAt: true } })
    .catch(() => null);
  const handle = row?.username ?? null;
  const picture = row ? await pictureUrlFor(user.id, handle, row.updatedAt).catch(() => null) : null;
  const shownName = row?.name ?? user.name ?? '';

  // Storage usage vs the per-user limit. Informational: a read error must not break the page.
  const usage = await getUserStorageUsage(user.id).catch(() => null);

  return (
    <main className="content">
      <div className="container acct-wrap">
        <SettingsForm
          name={row?.name ?? user.name ?? ''}
          email={user.email}
          handle={handle}
          bio={row?.bio ?? ''}
          profileHref={handle ? `/details/@${handle}` : '/'}
          canChangeEmail={mailConfigured() && Boolean(user.emailVerified)}
          picture={
            handle ? (
              <ProfilePicture src={picture} initial={(shownName || handle).trim().charAt(0).toUpperCase()} />
            ) : null
          }
        />

        {!user.emailVerified && (
          <p className="notice" role="status">
            {mailConfigured()
              ? 'Your email address is not verified yet. Open the link we emailed you to activate your account.'
              : 'Your email address is not verified yet. This archive cannot send email, so no confirmation link was sent. Ask the people who run this archive to confirm your account, and tell them the email address you signed up with.'}
          </p>
        )}

        <section className="acct-section">
          <h2>Uploading from a script</h2>
          <p>
            Your keys for uploading from a script or another program are on their own page:{' '}
            <Link href="/account/s3">S3-Like API Keys</Link>. Most people never need them; the{' '}
            <Link href="/upload">upload form</Link> does the same job.
          </p>
        </section>

        {sendingEnabled() && (
          <section className="acct-section">
            <h2>archive.org</h2>
            <p>
              This archive can put a copy of your public items on archive.org for you, so you
              upload once. <Link href="/account/archive-org">Sending to archive.org</Link>
            </p>
          </section>
        )}

        {usage && (
          <section className="acct-section">
            <h2>Storage</h2>
            {usage.unlimited ? (
              <p>
                You are using <b>{formatStorageSize(usage.usedBytes)}</b> across your items. There
                is no storage limit on this archive.
              </p>
            ) : (
              <>
                <p>
                  <b>{formatStorageSize(usage.usedBytes)}</b> of{' '}
                  <b>{formatStorageSize(usage.limitBytes)}</b> used ({usage.percent}%).
                </p>
                <div
                  className="quota-bar"
                  role="progressbar"
                  aria-label="Storage used"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={usage.percent ?? 0}
                >
                  <div
                    className="quota-bar-fill"
                    style={{
                      width: `${Math.min(100, usage.percent ?? 0)}%`,
                      ...((usage.percent ?? 0) >= 90 ? { background: 'var(--ia-red)' } : null),
                    }}
                  />
                </div>
                <p className="acct-note">
                  This counts every file in every item you own. Need more room? Contact the people
                  who run this archive.
                </p>
              </>
            )}
          </section>
        )}
        <DeleteAccount />
      </div>
    </main>
  );
}

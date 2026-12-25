import Link from 'next/link';
import { redirect } from 'next/navigation';
import { pageMetadata, pageTitle } from '../../lib/page-title';
import { getSession } from '../../lib/session';
import { linkedAccount, sendingEnabled } from '../../lib/archive-org-account';
import { ArchiveOrgKeys } from './ArchiveOrgKeys';

export function generateMetadata() {
  return pageMetadata(pageTitle('Sending to archive.org'));
}
export const dynamic = 'force-dynamic';

/** Where a person gives this archive their archive.org keys, so it can send their items there. */
export default async function ArchiveOrgAccountPage() {
  const user = (await getSession())?.user;
  if (!user) redirect('/login?next=/account/archive-org');
  const linked = sendingEnabled() ? await linkedAccount(user.id).catch(() => null) : null;
  return (
    <main className="content">
      <div className="container acct-wrap">
        <div className="breadcrumb">
          <Link href="/account/settings">Account settings</Link> · archive.org
        </div>
        <h1 style={{ marginTop: 0 }}>Sending to archive.org</h1>
        {!sendingEnabled() ? (
          <p className="notice">This archive does not send items to archive.org.</p>
        ) : (
          <>
            <p>
              Upload here once, and this archive can put a copy of an item on archive.org for you,
              under your own archive.org account. You choose which items, one by one, on each
              item’s <b>Manage</b> page. Only public items can be sent, because everything on
              archive.org is public.
            </p>
            <ArchiveOrgKeys linked={linked} verified={Boolean(user.emailVerified)} />
            <section className="acct-section">
              <h2>What happens to your keys</h2>
              <p className="acct-note">
                They are stored here in sealed form and used only to talk to archive.org when you
                ask for an item to be sent. They are never shown again. Whoever runs this archive
                could technically use them, as with any service you give keys to, so only do this
                on an archive you trust. You can remove them here at any time, and make new ones on
                archive.org, which makes the old ones useless.
              </p>
            </section>
          </>
        )}
      </div>
    </main>
  );
}

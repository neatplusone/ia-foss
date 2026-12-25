import Link from 'next/link';
import { redirect } from 'next/navigation';
import { pageMetadata, pageTitle } from '../../lib/page-title';
import { getSession } from '../../lib/session';
import { mailConfigured } from '../../lib/mail';
import { getActiveKeypair, provisionVerifiedUser } from '../../lib/keypair';
import { S3Keys } from '../settings/S3Keys';

/**
 * "Get Your S3-Like API Keys" — the same layout as https://archive.org/account/s3.php (whose address still leads here),
 * so scripts' documentation and people's habits carry over. One difference on purpose: archive.org
 * prints the secret key into the page on every visit; here it stays hidden until its owner asks to
 * see it. SERVER component: only the access key is sent with the page.
 */
export function generateMetadata() {
  return pageMetadata(pageTitle('S3-Like API Keys'));
}
export const dynamic = 'force-dynamic';

/** Display host for the example, derived from IA_BASE_URL. */
function instanceHost(): string {
  try {
    return new URL(process.env.IA_BASE_URL ?? 'http://localhost:3000').host;
  } catch {
    return 'localhost:3000';
  }
}

export default async function S3KeysPage() {
  const session = await getSession();
  const user = session?.user;
  if (!user) redirect('/login?next=/account/s3');

  // Make sure a verified account has a key even if it was verified before keys existed.
  let keypair = await getActiveKeypair(user.id);
  if (!keypair && user.emailVerified) {
    keypair = (await provisionVerifiedUser(user.id))?.keypair ?? null;
  }

  return (
    <main className="content">
      <div className="container s3keys-wrap">
        <h1 className="s3keys-title">Get Your S3-Like API Keys</h1>
        {!user.emailVerified ? (
          <p className="notice" role="status">
            {mailConfigured()
              ? 'Your email address is not verified yet. Open the link we emailed you to activate your account; your keys appear here afterwards.'
              : 'Your email address is not verified yet. This archive cannot send email, so no confirmation link was sent. Ask the people who run this archive to confirm your account, and tell them the email address you signed up with. Your keys appear here afterwards.'}
          </p>
        ) : keypair ? (
          <S3Keys accessKey={keypair.accessKey} host={instanceHost()} />
        ) : (
          <p className="notice" role="status">
            We could not load your keys just now. Reload this page; if that does not help, contact
            the people who run this archive.
          </p>
        )}
        <p className="s3keys-back">
          <Link href="/account/settings">Back to account settings</Link>
        </p>
      </div>
    </main>
  );
}

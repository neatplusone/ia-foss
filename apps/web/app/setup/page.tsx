import Link from 'next/link';
import { pageMetadata, pageTitle } from '../lib/page-title';
import { hasAccounts, setupCode } from '../lib/first-setup';
import { SetupForm } from './SetupForm';

export function generateMetadata() {
  return pageMetadata(pageTitle('Set up this archive'));
}
export const dynamic = 'force-dynamic';

/** The first account, made in the browser. Closes by itself once any account exists. */
export default async function SetupPage() {
  const done = await hasAccounts().catch(() => true);
  return (
    <main className="content">
      <div className="container auth-wrap">
        <div className="auth-card">
          <h1>Set up this archive</h1>
          {done ? (
            <p className="notice">
              This archive is already set up. <Link href="/login">Log in →</Link>
            </p>
          ) : setupCode() ? (
            <>
              <p style={{ color: 'var(--ia-muted)' }}>
                Create the first account. It becomes the owner of this archive: it can appoint
                administrators and moderators and change every setting that is made in the browser.
              </p>
              <SetupForm />
            </>
          ) : (
            <p className="notice">
              This archive has no accounts yet. The person who installed it creates the first one.
            </p>
          )}
        </div>
      </div>
    </main>
  );
}

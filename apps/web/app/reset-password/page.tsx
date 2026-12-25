import { pageMetadata, pageTitle } from '../lib/page-title';
import { ResetForm } from './ResetForm';

export const dynamic = 'force-dynamic';

export function generateMetadata() {
  // The address carries the one-use link: keep this page out of search engines and say nothing
  // of where the visitor came from to any site they go to next.
  return { ...pageMetadata(pageTitle('Choose a new password')), robots: { index: false }, referrer: 'no-referrer' as const };
}

/** Where the mailed link lands: choose the new password. */
export default function ResetPasswordPage() {
  return (
    <main className="content">
      <div className="container auth-wrap">
        <div className="auth-card">
          <h1 className="auth-title">Choose a new password</h1>
          <ResetForm />
        </div>
      </div>
    </main>
  );
}

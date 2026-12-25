import Link from 'next/link';
import { pageMetadata, pageTitle } from '../lib/page-title';
import { mailConfigured } from '../lib/mail';
import { ForgotForm } from './ForgotForm';

export const dynamic = 'force-dynamic';

export function generateMetadata() {
  return pageMetadata(pageTitle('Forgot password'));
}

/** "Forgot password": ask for a link by mail. An archive that sends no mail says so instead of
 *  taking an address and sending nothing; there, an administrator makes the new password. */
export default function ForgotPasswordPage() {
  return (
    <main className="content">
      <div className="container auth-wrap">
        <div className="auth-card">
          <h1 className="auth-title">Forgot your password?</h1>
          {mailConfigured() ? (
            <ForgotForm />
          ) : (
            <>
              <p>
                This archive does not send email, so it cannot mail you a link. Ask the person who
                runs it to make a new password for you.
              </p>
              <p className="auth-alt">
                <Link href="/login">Back to log in</Link>
              </p>
            </>
          )}
        </div>
      </div>
    </main>
  );
}

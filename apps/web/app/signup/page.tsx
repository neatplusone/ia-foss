import { pageMetadata, pageTitle } from '../lib/page-title';
import Link from 'next/link';
import { UserPlusIcon } from '../components/icons';
import { isOpenRegistration } from '../lib/session';
import { SignupForm } from './SignupForm';
import { mailConfigured } from '../lib/mail';

/** Sign-up page (archive.org-style /account/signup). Registration-policy seam: open signup is
 *  honored only in `IA_MODE=public`; `self-host` keeps it closed (the Better-Auth sign-up endpoint
 *  itself also refuses — see app/lib/auth.ts `disableSignUp`). This is a SERVER component so the
 *  policy decision happens before any form is rendered; the interactive form is a client child. */
export function generateMetadata() {
  return pageMetadata(pageTitle('Sign up'));
}

export default function SignupPage() {
  const open = isOpenRegistration();

  return (
    <main className="content">
      <div className="container auth-wrap">
        <div className="auth-card">
          <h1 className="auth-title">
            <UserPlusIcon size={22} aria-hidden /> Sign up for free
          </h1>

          {open ? (
            <SignupForm mail={mailConfigured()} />
          ) : (
            <p className="notice" role="status">
              Sign-ups are closed on this archive. If you&apos;d like an account, ask the people
              who run it.
            </p>
          )}

          <p className="auth-alt">
            Already have an account? <Link href="/login">Log in</Link>
          </p>
        </div>
      </div>
    </main>
  );
}

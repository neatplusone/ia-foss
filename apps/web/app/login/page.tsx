import { pageMetadata, pageTitle } from '../lib/page-title';
import { LogInIcon } from '../components/icons';
import { isOpenRegistration } from '../lib/session';
import { LoginForm } from './LoginForm';

/** Log-in page (archive.org-style /account/login). SERVER component: it reads the registration
 *  policy so the "Sign up" alt-link is hidden on instances with closed registration, then renders
 *  the interactive form (a client child). Login is available in both modes (self-host operators
 *  sign in to seeded accounts); open registration is what the mode gates, not sign-in. */
export function generateMetadata() {
  return pageMetadata(pageTitle('Log in'));
}

export default function LoginPage() {
  const openRegistration = isOpenRegistration();

  return (
    <main className="content">
      <div className="container auth-wrap">
        <div className="auth-card">
          <h1 className="auth-title">
            <LogInIcon size={22} aria-hidden /> Log in
          </h1>

          <LoginForm openRegistration={openRegistration} />
        </div>
      </div>
    </main>
  );
}

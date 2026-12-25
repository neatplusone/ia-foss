'use client';
import { useEffect } from 'react';
import { signOut } from '../lib/auth-client';

/** Logout route (/logout). A linkable fallback for the header's log-out control: it clears the
 *  session on the app origin and returns home. Signing out is also available directly from the
 *  header button. */
export default function LogoutPage() {
  useEffect(() => {
    let cancelled = false;
    signOut().finally(() => {
      if (!cancelled) window.location.assign('/');
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="content">
      <div className="container auth-wrap">
        <div className="auth-card">
          <p className="notice" role="status">
            Signing you out…
          </p>
        </div>
      </div>
    </main>
  );
}

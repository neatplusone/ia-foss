import Link from 'next/link';
import { pageMetadata, pageTitle } from '../../lib/page-title';
import { ADMIN_ROLES, requireRole } from '../../lib/roles';
import { mailSettings } from '../../lib/mail';
import { TestEmail } from './TestEmail';

export function generateMetadata() {
  return pageMetadata(pageTitle('Email'));
}
export const dynamic = 'force-dynamic';

/**
 * Administration → Email: whether this archive can send email, with which server and sender
 * address, and a test message. Owners and administrators only. The password and the user name
 * for the mail server are never read into this page.
 */
export default async function AdminEmailPage() {
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return (
      <main className="content">
        <div className="container" style={{ maxWidth: 720 }}>
          <h1>Email</h1>
          <p className="notice">This page is for the people who run this archive.</p>
        </div>
      </main>
    );
  }
  const mail = mailSettings();

  return (
    <main className="content">
      <div className="container">
        <h1 style={{ marginTop: 0 }}>Email</h1>
        <section className="upload-card">
          <h2>Outgoing mail</h2>
          {mail ? (
            <>
              <p>
                <b>Set up.</b> This archive sends email through the server below.
              </p>
              <table className="meta-table admin-mail-facts">
                <tbody>
                  <tr>
                    <th scope="row">Mail server</th>
                    <td>{mail.host}</td>
                  </tr>
                  <tr>
                    <th scope="row">Port</th>
                    <td>{Number.isFinite(mail.port) ? mail.port : 'Not a number: check the setting'}</td>
                  </tr>
                  <tr>
                    <th scope="row">Sender address</th>
                    <td>{mail.from}</td>
                  </tr>
                  <tr>
                    <th scope="row">Encrypted from the start</th>
                    <td>{mail.secure ? 'Yes' : 'No (the connection is upgraded if the server offers it)'}</td>
                  </tr>
                  <tr>
                    <th scope="row">Signs in to the server</th>
                    <td>{mail.signsIn ? 'Yes, with a user name and password (not shown)' : 'No'}</td>
                  </tr>
                </tbody>
              </table>
              <p className="acct-note" style={{ marginBottom: 0 }}>
                Whether the server really accepts mail from this archive only shows when a message
                is sent: use the test below.
              </p>
            </>
          ) : (
            <>
              <p>
                <b>Not set up.</b> This archive cannot send email.
              </p>
              <p>
                To turn it on, whoever installed the archive gives it a mail server: its name,
                port and a sender address, plus a user name and password if the server asks for
                them. These are the <code>SMTP_…</code> lines under “Outgoing mail” in the settings
                file (<code>.env.prod.example</code> shows them); the archive has to be restarted
                afterwards.
              </p>
              <p className="acct-note" style={{ marginBottom: 0 }}>
                Until then: people who sign up get no confirmation link, so they cannot upload
                until an administrator confirms their account under <Link href="/admin">Users</Link>{' '}
                (“Confirm account”, shown for every account marked “Not confirmed”; the link is
                also written to the web app’s log, should you prefer to pass it on);
                nobody can change the address they sign in with; and people who ask for saved pages
                to be removed are not told the decision by email. Accounts you add yourself under{' '}
                <Link href="/admin">Users</Link> work without email.
              </p>
            </>
          )}
        </section>
        <section className="upload-card">
          <h2>Send a test email</h2>
          <p className="acct-note">
            {mail
              ? 'Sends one short message to your own address, or to another one you enter, and tells you here how it went. Each test is noted in the activity record.'
              : 'Not available until outgoing mail is set up.'}
          </p>
          <TestEmail ownAddress={principal.email ?? ''} enabled={Boolean(mail)} />
        </section>
      </div>
    </main>
  );
}

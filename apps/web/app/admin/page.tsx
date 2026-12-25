import { LocalTime } from '../components/LocalTime';
import Link from 'next/link';
import { pageMetadata, pageTitle } from '../lib/page-title';
import { ADMIN_ROLES, requireRole } from '../lib/roles';
import { listUsers, USERS_PAGE } from '../lib/user-admin';
import { UsersTable } from './UsersTable';
import { StorageCard } from './StorageCard';
import { NewAccount } from './NewAccount';
import { storageInfo } from '../lib/storage-info';
import { buildInfo } from '../lib/build-info';
import { ASSIGNABLE_ROLES, ROLE_LABEL, accountChangeProblem, roleChangeProblem } from '@ia-foss/core';

export function generateMetadata() {
  return pageMetadata(pageTitle('Administration'));
}
export const dynamic = 'force-dynamic';

/**
 * Administration: the accounts on this archive, their roles, and who may import from archive.org.
 * Owners and administrators only; everyone else is told so, with nothing else shown.
 */
export default async function AdminPage({
  searchParams,
}: {
  searchParams?: Promise<{ q?: string; page?: string }>;
}) {
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return (
      <main className="content">
        <div className="container" style={{ maxWidth: 720 }}>
          <h1>Administration</h1>
          <p className="notice">This page is for the people who run this archive.</p>
        </div>
      </main>
    );
  }
  const sp = (await searchParams) ?? {};
  const q = (sp.q ?? '').slice(0, 100);
  const page = Math.max(0, Number.parseInt(sp.page ?? '0', 10) || 0);
  const { users, total, counts } = await listUsers(q, page);
  // Which roles may be offered for each account. "2 owners" = do not pre-judge the last-owner
  // rule here; the server applies every rule again when a change is made.
  const actor = { id: principal.userId, role: principal.role };
  const offered = Object.fromEntries(
    users.map((u) => [
      u.id,
      ASSIGNABLE_ROLES.filter((r) => r === u.role || roleChangeProblem(actor, u, r, 2) === null),
    ]),
  );
  // Accounts whose address is not confirmed and which the person looking may confirm.
  const confirmable = users.filter((u) => !u.verified && accountChangeProblem(actor, u) === null).map((u) => u.id);
  // Accounts the person looking may make a new password for: anyone they may change, but not
  // themselves (their own is changed in Account settings, with the current password).
  const resettable = users
    .filter((u) => u.id !== principal.userId && accountChangeProblem(actor, u) === null)
    .map((u) => u.id);
  const pageHref = (n: number) => `/admin?${new URLSearchParams({ ...(q ? { q } : {}), page: String(n) })}`;

  return (
    <main className="content">
      <div className="container">
        <h1 style={{ marginTop: 0 }}>Users</h1>
        <p style={{ color: 'var(--ia-muted)' }}>
          {(counts.owner ?? 0).toLocaleString('en-US')} owner{counts.owner === 1 ? '' : 's'},{' '}
          {(counts.admin ?? 0).toLocaleString('en-US')} administrator{counts.admin === 1 ? '' : 's'},{' '}
          {(counts.moderator ?? 0).toLocaleString('en-US')} moderator{counts.moderator === 1 ? '' : 's'}.
          You are {principal.role === 'owner' ? 'an owner' : 'an administrator'}.
        </p>
        <BuildLine />
        <StorageCard {...(await storageInfo())} />
        <section className="upload-card">
          <h2>Roles</h2>
          <ul className="admin-roles">
            <li>
              <b>Owner</b> — everything an administrator can do, and the only role that can make
              or remove administrators and owners. There can be several; the last one cannot be
              removed.
            </li>
            <li>
              <b>Administrator</b> — runs the archive: this page, imports, moderation. Can make
              members moderators, give or take the import permission, and confirm an account
              whose email address is not confirmed. Cannot change an administrator or an owner.
            </li>
            <li>
              <b>Moderator</b> — the moderation page: reports, web archive rules, saved pages.
            </li>
            <li>
              <b>Member</b> — an ordinary account.
            </li>
          </ul>
        </section>
        <form className="admin-search" action="/admin" method="get">
          <input type="search" name="q" defaultValue={q} placeholder="Name, email or @address" aria-label="Find an account" />
          <button type="submit" className="btn">
            Find
          </button>
          {q && <Link href="/admin">Show everyone</Link>}
        </form>
        <NewAccount mayMakeModerators />
        <UsersTable users={users} me={principal.userId} offered={offered} confirmable={confirmable} resettable={resettable} labels={ROLE_LABEL} />
        <p className="webx-meta">
          {total === 0
            ? 'No accounts found.'
            : `${page * USERS_PAGE + 1}–${page * USERS_PAGE + users.length} of ${total.toLocaleString('en-US')}`}{' '}
          {page > 0 && <Link href={pageHref(page - 1)}>Previous</Link>}{' '}
          {(page + 1) * USERS_PAGE < total && <Link href={pageHref(page + 1)}>Next</Link>}
        </p>
      </div>
    </main>
  );
}

/** Which build of IA-FOSS this site runs: the commit's date and time is the version. */
function BuildLine() {
  const b = buildInfo();
  if (!b.version && !b.built) return null;
  return (
    <p className="admin-build" style={{ color: 'var(--ia-muted)', fontSize: 13 }}>
      IA-FOSS version{' '}
      <b style={{ color: 'var(--ia-text)' }}>
        <LocalTime at={b.version ?? b.built} />
      </b>
      {b.commit ? (
        <>
          {' '}
          · commit <code>{b.commit}</code>
        </>
      ) : null}
      {b.version && b.built ? (
        <>
          {' '}
          · built <LocalTime at={b.built} />
        </>
      ) : null}
    </p>
  );
}

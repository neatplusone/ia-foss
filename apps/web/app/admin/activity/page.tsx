import { LocalTime } from '../../components/LocalTime';
import Link from 'next/link';
import { getPrisma } from '@ia-foss/db';
import { pageMetadata, pageTitle } from '../../lib/page-title';
import { ADMIN_ROLES, requireRole } from '../../lib/roles';
import { AUDIT_GROUPS, describeAudit } from '../../lib/audit-view';
import { describeMailAudit } from '../email/audit-line';

export function generateMetadata() {
  return pageMetadata(pageTitle('Activity'));
}
export const dynamic = 'force-dynamic';

const PAGE = 100;

/**
 * Administration → Activity: the record of role changes, staff opening private files, moderation
 * decisions and changes to items — who, what, when. Owners and administrators only. Read-only:
 * nothing here can be edited or removed.
 */
export default async function ActivityPage({
  searchParams,
}: {
  searchParams?: Promise<{ kind?: string; q?: string; page?: string }>;
}) {
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return (
      <main className="content">
        <div className="container" style={{ maxWidth: 720 }}>
          <h1>Activity</h1>
          <p className="notice">This page is for the people who run this archive.</p>
        </div>
      </main>
    );
  }
  const sp = (await searchParams) ?? {};
  const kind = AUDIT_GROUPS.some((g) => g.key === sp.kind) ? (sp.kind ?? '') : '';
  const q = (sp.q ?? '').trim().slice(0, 100);
  const page = Math.min(2000, Math.max(0, Number.parseInt(sp.page ?? '0', 10) || 0));
  const prisma = getPrisma();

  // A search matches the item a record is about, or the account that acted (by email or name).
  const actors = q
    ? await prisma.user.findMany({
        where: { OR: [{ email: { contains: q, mode: 'insensitive' } }, { name: { contains: q, mode: 'insensitive' } }] },
        select: { id: true },
        take: 50,
      })
    : [];
  const where = {
    ...(kind ? { action: { startsWith: kind } } : {}),
    ...(q
      ? { OR: [{ target: { contains: q, mode: 'insensitive' as const } }, { actor: { in: actors.map((a) => a.id) } }] }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: page * PAGE, take: PAGE }),
    prisma.auditLog.count({ where }),
  ]);
  const ids = [...new Set(rows.map((r) => r.actor).filter((a): a is string => Boolean(a) && a !== 'command line'))];
  const people = new Map(
    (await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } })).map(
      (u) => [u.id, u],
    ),
  );
  const href = (over: Record<string, string>) => {
    const p = new URLSearchParams({ ...(kind ? { kind } : {}), ...(q ? { q } : {}), ...over });
    const s = p.toString();
    return s ? `/admin/activity?${s}` : '/admin/activity';
  };

  return (
    <main className="content">
      <div className="container">
        <h1 style={{ marginTop: 0 }}>Activity</h1>
        <p style={{ color: 'var(--ia-muted)' }}>
          Who did what: role changes, staff opening private files, moderation decisions, and
          changes people made to items. Newest first. This record cannot be edited.
        </p>
        <form className="admin-search" action="/admin/activity" method="get">
          <select name="kind" defaultValue={kind} aria-label="Kind of activity">
            {AUDIT_GROUPS.map((g) => (
              <option key={g.key} value={g.key}>
                {g.label}
              </option>
            ))}
          </select>
          <input type="search" name="q" defaultValue={q} placeholder="Item name, or a person's name or email" aria-label="Search" />
          <button type="submit" className="btn">
            Show
          </button>
          {(q || kind) && <Link href="/admin/activity">Show everything</Link>}
        </form>
        {rows.length === 0 ? (
          <p className="notice">Nothing recorded{q || kind ? ' that matches' : ' yet'}.</p>
        ) : (
          <div className="saves-scroll">
            <table className="meta-table saves-table">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Who</th>
                  <th scope="col">What</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const mailLine = describeMailAudit(r);
                  const line = mailLine ? { what: mailLine, item: null } : describeAudit(r);
                  const person = r.actor ? people.get(r.actor) : undefined;
                  return (
                    <tr key={r.id}>
                      <td className="saves-when">
                        <LocalTime at={r.createdAt} />
                      </td>
                      <td>
                        {person
                          ? `${person.name || person.email} (${person.email})`
                          : r.actor === 'command line'
                            ? 'Command-line tool'
                            : r.actor
                              ? 'An account that no longer exists'
                              : '—'}
                      </td>
                      <td>
                        {line.what}
                        {line.item && (
                          <>
                            {': '}
                            <Link href={`/details/${encodeURIComponent(line.item)}`}>{line.item}</Link>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="webx-meta">
          {total > 0 && `${page * PAGE + 1}–${page * PAGE + rows.length} of ${total.toLocaleString('en-US')}`}{' '}
          {page > 0 && <Link href={href(page > 1 ? { page: String(page - 1) } : {})}>Newer</Link>}{' '}
          {(page + 1) * PAGE < total && <Link href={href({ page: String(page + 1) })}>Older</Link>}
        </p>
      </div>
    </main>
  );
}

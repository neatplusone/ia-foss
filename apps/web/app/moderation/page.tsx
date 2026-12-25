import { RemovalRequests } from './RemovalRequests';
import { listRemovalRequests } from '../lib/removal-requests';
import { mailConfigured } from '../lib/mail';
import { pageMetadata, pageTitle } from '../lib/page-title';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ShieldAlert } from 'lucide-react';
import { getSession } from '../lib/session';
import { requireRole, MODERATION_ROLES } from '../lib/roles';
import { listTakedowns } from '../lib/moderation';
import { ModerationQueue } from './ModerationQueue';
import { WebExclusions, type WebExclusion } from './WebExclusions';
import { RecentSaves, type SaveRecord } from './RecentSaves';
import { getPrisma } from '@ia-foss/db';

/**
 * Moderation queue (slice g). SERVER component, ROLE-GATED: a moderator/admin reviews reported items
 * (open Takedowns) and darkens (HTTP 451) or dismisses them; an upheld (darkened) item can be
 * reverted. An anonymous visitor is redirected to log in; a signed-in but under-privileged user
 * (viewer / uploader) gets an access-denied notice — never the queue.
 */
const WEB_BASE = process.env.IA_WEB_BASE_URL ?? 'http://127.0.0.1:8081';

/** Called only after the role check below; an unreachable web archive shows an empty list. */
async function fetchWebExclusions(): Promise<WebExclusion[]> {
  try {
    const res = await fetch(`${WEB_BASE}/internal/exclusions`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    return ((await res.json()) as { exclusions?: WebExclusion[] }).exclusions ?? [];
  } catch {
    return [];
  }
}

/** Called only after the role check below. The newest save requests and the accounts behind them. */
async function fetchRecentSaves(): Promise<{
  saves: SaveRecord[];
  people: Record<string, { name: string; username: string | null }>;
}> {
  let saves: SaveRecord[] = [];
  try {
    const res = await fetch(`${WEB_BASE}/internal/saves?limit=50`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) saves = ((await res.json()) as { saves?: SaveRecord[] }).saves ?? [];
  } catch {
    /* an unreachable web archive shows an empty list */
  }
  const ids = [...new Set(saves.map((s) => s.actor).filter((a): a is string => Boolean(a)))];
  const rows = ids.length
    ? await getPrisma()
        .user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, username: true } })
        .catch(() => [])
    : [];
  return { saves, people: Object.fromEntries(rows.map((r) => [r.id, { name: r.name, username: r.username }])) };
}

export function generateMetadata() {
  return pageMetadata(pageTitle('Moderation'));
}
export const dynamic = 'force-dynamic';

const TABS = ['reports', 'removal', 'rules', 'saves'] as const;
type Tab = (typeof TABS)[number];

export default async function ModerationPage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string }>;
}) {
  // Anonymous ⇒ send to log in (then back here). A signed-in non-moderator falls through to the
  // access-denied notice below so we don't bounce an already-authenticated user to a login form.
  const session = await getSession();
  if (!session?.user) redirect('/login?next=/moderation');

  const principal = await requireRole(MODERATION_ROLES);
  if (!principal) {
    return (
      <main className="content">
        <div className="container upload-wrap">
          <h1 className="upload-title">
            <ShieldAlert size={24} aria-hidden /> Moderation
          </h1>
          <p className="notice" role="alert">
            You do not have access to the moderation queue. This area is limited to moderators and
            administrators. <Link href="/">Return home →</Link>
          </p>
        </div>
      </main>
    );
  }

  const asked = ((await searchParams) ?? {}).tab ?? '';
  const tab: Tab = (TABS as readonly string[]).includes(asked) ? (asked as Tab) : 'reports';

  // The two counts on the tabs come from this archive's own database and are cheap; the web
  // archive is only asked for the tab that is open.
  const [{ open, upheld }, removal] = await Promise.all([
    listTakedowns(),
    listRemovalRequests().catch(() => ({ open: [], decided: [] })),
  ]);
  const tabs: { key: Tab; label: string; count?: number }[] = [
    { key: 'reports', label: 'Reported items', count: open.length },
    { key: 'removal', label: 'Removal requests', count: removal.open.length },
    { key: 'rules', label: 'Web archive rules' },
    { key: 'saves', label: 'Saved pages' },
  ];

  return (
    <main className="content">
      <div className="container upload-wrap">
        <h1 className="upload-title">
          <ShieldAlert size={24} aria-hidden /> Moderation
        </h1>
        <nav className="search-tabs" aria-label="Moderation sections">
          {tabs.map((t) => (
            <Link
              key={t.key}
              href={t.key === 'reports' ? '/moderation' : `/moderation?tab=${t.key}`}
              className={t.key === tab ? 'active' : undefined}
              aria-current={t.key === tab ? 'page' : undefined}
            >
              {t.label}
              {t.count ? ` (${t.count})` : ''}
            </Link>
          ))}
        </nav>
        {tab === 'reports' && (
          <>
            <p className="upload-lead">
              Review reported items. <b>Uphold</b> darkens an item — it then returns{' '}
              <b>HTTP 451 (Unavailable For Legal Reasons)</b> everywhere and drops out of search,
              without being deleted. <b>Reject</b> dismisses a report. <b>Revert</b> un-darkens an
              upheld item.
            </p>
            <ModerationQueue open={open} upheld={upheld} />
          </>
        )}
        {tab === 'removal' && <RemovalRequests {...removal} mail={mailConfigured()} />}
        {tab === 'rules' && <WebExclusions initial={await fetchWebExclusions()} />}
        {tab === 'saves' && <RecentSaves {...(await fetchRecentSaves())} />}
      </div>
    </main>
  );
}

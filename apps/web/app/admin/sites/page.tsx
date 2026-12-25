import Link from 'next/link';
import { pageMetadata, pageTitle } from '../../lib/page-title';
import { ADMIN_ROLES, requireRole } from '../../lib/roles';

export function generateMetadata() {
  return pageMetadata(pageTitle('Web sites'));
}
export const dynamic = 'force-dynamic';

const WEB_BASE = process.env.IA_WEB_BASE_URL ?? 'http://127.0.0.1:8081';
const PER_PAGE = 50;

interface SiteRow {
  site: string;
  captures: number;
  addresses: number;
  first: string;
  last: string;
  hidden: boolean;
  saving_stopped: boolean;
  on_allow_list: boolean;
  from?: Partial<Record<Origin, number>>;
}
interface Sites {
  total: number;
  captures: number;
  sites: SiteRow[];
}

const SORTS = [
  { key: 'captures', label: 'Most captures' },
  { key: 'recent', label: 'Last saved' },
  { key: 'oldest', label: 'First saved' },
  { key: 'name', label: 'Domain' },
] as const;
type Sort = (typeof SORTS)[number]['key'];

/** Where captures came from (the web engine's SITE_ORIGINS). */
const ORIGINS = [
  { key: 'wayback', label: 'Copied from the Wayback Machine', short: 'Wayback Machine' },
  { key: 'uploaded', label: 'Uploaded as files', short: 'uploaded' },
  { key: 'saved', label: 'Saved here', short: 'saved here' },
] as const;
type Origin = (typeof ORIGINS)[number]['key'];

const n = (v: number) => v.toLocaleString('en-US');
/** `20071012033952` → `2007-10-12`. */
const day = (ts: string) => (/^\d{8}/.test(ts) ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : '–');

async function readSites(q: string, sort: Sort, origin: Origin | '', offset: number): Promise<Sites | null> {
  try {
    const query = new URLSearchParams({ q, sort, origin, limit: String(PER_PAGE), offset: String(offset) });
    const res = await fetch(`${WEB_BASE}/internal/sites?${query}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<Sites>;
    return { total: Number(data.total) || 0, captures: Number(data.captures) || 0, sites: data.sites ?? [] };
  } catch {
    return null;
  }
}

/**
 * Administration → Web sites: every site the web archive holds captures of, so the people running
 * the archive can see what is in it without having to guess a name to search for. Sites that are
 * hidden from visitors are listed too, and marked.
 */
export default async function AdminSitesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return (
      <main className="content">
        <div className="container" style={{ maxWidth: 720 }}>
          <h1>Web sites</h1>
          <p className="notice">This page is for the people who run this archive.</p>
        </div>
      </main>
    );
  }
  const params = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? '';
  const q = one(params.q).trim().slice(0, 100);
  const sort: Sort = SORTS.find((s) => s.key === one(params.sort))?.key ?? 'captures';
  const origin: Origin | '' = ORIGINS.find((o) => o.key === one(params.from))?.key ?? '';
  const page = Math.max(1, Math.min(100_000, Number.parseInt(one(params.page), 10) || 1));
  const data = await readSites(q, sort, origin, (page - 1) * PER_PAGE);

  const href = (over: { sort?: Sort; page?: number; origin?: Origin | ''; q?: string }) => {
    const p = new URLSearchParams();
    const search = over.q ?? q;
    if (search) p.set('q', search);
    const o = over.origin ?? origin;
    if (o) p.set('from', o);
    const s = over.sort ?? sort;
    if (s !== 'captures') p.set('sort', s);
    const pg = over.page ?? 1;
    if (pg > 1) p.set('page', String(pg));
    const text = p.toString();
    return text ? `/admin/sites?${text}` : '/admin/sites';
  };
  const pages = data ? Math.max(1, Math.ceil(data.total / PER_PAGE)) : 1;

  return (
    <main className="content">
      <div className="container">
        <h1 style={{ marginTop: 0 }}>Web sites</h1>
        <p className="acct-note">
          Every site the web archive holds saved pages of, including sites hidden from visitors.
        </p>
        <form className="admin-sites-find" action="/admin/sites" method="get" role="search">
          <input type="search" name="q" defaultValue={q} placeholder="Part of a site's name" aria-label="Find a site" />
          {sort !== 'captures' && <input type="hidden" name="sort" value={sort} />}
          {origin && <input type="hidden" name="from" value={origin} />}
          <button type="submit" className="btn">
            Find
          </button>
          {q && (
            <Link className="btn" href={href({ q: '' })}>
              Show all
            </Link>
          )}
        </form>
        <p className="admin-sites-count">
          Show:{' '}
          {[{ key: '' as const, label: 'All' }, ...ORIGINS].map((o, i) => (
            <span key={o.key || 'all'}>
              {i > 0 && ' · '}
              {o.key === origin ? <b>{o.label}</b> : <Link href={href({ origin: o.key })}>{o.label}</Link>}
            </span>
          ))}
        </p>
        {!data ? (
          <p className="notice" role="alert">
            The web archive is not answering right now.
          </p>
        ) : data.sites.length === 0 ? (
          <p className="notice">
            {q
              ? `No site has “${q}” in its name${origin ? ' among these' : ''}.`
              : origin
                ? 'No web pages came this way yet.'
                : 'No web pages have been saved yet.'}
          </p>
        ) : (
          <>
            <p className="admin-sites-count">
              <b>{n(data.total)}</b> {data.total === 1 ? 'site' : 'sites'}, <b>{n(data.captures)}</b>{' '}
              {data.captures === 1 ? 'capture' : 'captures'}
              {q ? ` matching “${q}”` : ''}. Sorted by:{' '}
              {SORTS.map((s, i) => (
                <span key={s.key}>
                  {i > 0 && ' · '}
                  {s.key === sort ? <b>{s.label}</b> : <Link href={href({ sort: s.key })}>{s.label}</Link>}
                </span>
              ))}
            </p>
            <div className="admin-sites-scroll">
              <table className="meta-table saves-table admin-sites">
                <thead>
                  <tr>
                    <th scope="col">Site</th>
                    <th scope="col">Captures</th>
                    <th scope="col">Addresses</th>
                    <th scope="col">First saved</th>
                    <th scope="col">Last saved</th>
                    {!origin && <th scope="col">From</th>}
                    <th scope="col">State</th>
                  </tr>
                </thead>
                <tbody>
                  {data.sites.map((s) => (
                    <tr key={s.site}>
                      <td className="admin-sites-name">
                        <Link href={`/web/*/${s.site}/*`} title="Every saved address of this site">
                          {s.site}
                        </Link>
                      </td>
                      <td className="saves-when">
                        <Link href={`/web/*/${s.site}`} title="Capture calendar of its front page">
                          {n(s.captures)}
                        </Link>
                      </td>
                      <td className="saves-when">{n(s.addresses)}</td>
                      <td className="saves-when">{day(s.first)}</td>
                      <td className="saves-when">{day(s.last)}</td>
                      {!origin && (
                        <td>
                          {ORIGINS.filter((o) => (s.from?.[o.key] ?? 0) > 0)
                            .map((o) => `${n(s.from?.[o.key] ?? 0)} ${o.short}`)
                            .join(' · ') || '–'}
                        </td>
                      )}
                      <td>
                        {[
                          s.hidden ? 'Hidden from visitors' : '',
                          s.saving_stopped ? 'Saving stopped' : '',
                          s.on_allow_list ? 'On the allow list' : '',
                        ]
                          .filter(Boolean)
                          .join(' · ') || '–'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {pages > 1 && (
              <nav className="admin-sites-pager" aria-label="Pages">
                {page > 1 ? <Link href={href({ page: page - 1 })}>‹ Previous</Link> : <span>‹ Previous</span>}
                <span>
                  Page {n(page)} of {n(pages)}
                </span>
                {page < pages ? <Link href={href({ page: page + 1 })}>Next ›</Link> : <span>Next ›</span>}
              </nav>
            )}
            <p className="acct-note">
              To hide a site or stop saving it, use <Link href="/moderation">Moderation</Link>.
            </p>
          </>
        )}
      </div>
    </main>
  );
}

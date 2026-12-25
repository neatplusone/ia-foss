import { pageMetadata, pageTitle } from '../../lib/page-title';
import { ADMIN_ROLES, requireRole } from '../../lib/roles';
import { formatStorageSize } from '../../lib/api';
import { itemStorage, webStorage } from '../../lib/storage-info';
import { usageByAccount, USAGE_ROWS, type UsageRow } from '../../lib/storage-usage';
import { storageLimitBytes } from '../../lib/quota';
import { StorageCard } from '../StorageCard';

export function generateMetadata() {
  return pageMetadata(pageTitle('Storage'));
}
export const dynamic = 'force-dynamic';

/**
 * Administration → Storage: how much the archive holds, how much room is left, and which accounts
 * it belongs to. The amounts come from the archive's own records, so they are shown with S3 too.
 */
export default async function AdminStoragePage() {
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return (
      <main className="content">
        <div className="container" style={{ maxWidth: 720 }}>
          <h1>Storage</h1>
          <p className="notice">This page is for the people who run this archive.</p>
        </div>
      </main>
    );
  }
  const [items, { web, savers }] = await Promise.all([itemStorage(), webStorage()]);
  let rows: UsageRow[] = [];
  let failed = false;
  try {
    rows = await usageByAccount(savers);
  } catch {
    failed = true;
  }
  const limit = Number(storageLimitBytes());
  const top = Math.max(1, ...rows.map((r) => r.uploadBytes + r.savedBytes));

  return (
    <main className="content">
      <div className="container">
        <h1 style={{ marginTop: 0 }}>Storage</h1>
        <StorageCard items={items} web={web} more={false} />
        <section className="upload-card">
          <h2>By account</h2>
          <p className="acct-note">
            Largest first{rows.length >= USAGE_ROWS ? `, the first ${USAGE_ROWS}` : ''}.{' '}
            {limit > 0
              ? `Each account may upload up to ${formatStorageSize(limit)}.`
              : 'There is no upload limit per account on this archive.'}
          </p>
          {failed ? (
            <p className="notice" role="alert">
              The figures could not be read just now.
            </p>
          ) : rows.length === 0 ? (
            <p className="notice">Nothing has been uploaded or saved yet.</p>
          ) : (
            <div className="saves-scroll">
              <table className="meta-table saves-table">
                <thead>
                  <tr>
                    <th scope="col">Account</th>
                    <th scope="col">Uploads</th>
                    <th scope="col">Items</th>
                    <th scope="col">Saved web pages</th>
                    <th scope="col">Pages saved</th>
                    <th scope="col" style={{ width: '18%' }}>
                      Share
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const both = r.uploadBytes + r.savedBytes;
                    const over = limit > 0 && r.id !== null && r.uploadBytes >= limit;
                    return (
                      <tr key={r.id ?? 'none'}>
                        <td>
                          {r.id === null ? (
                            <>
                              <b>No account</b>
                              <div className="webx-meta">Imported or added by the archive itself, or the account was deleted</div>
                            </>
                          ) : (
                            <>
                              <b>{r.name || r.email}</b>
                              <div className="webx-meta">
                                {r.email}
                                {r.handle ? (
                                  <>
                                    {' · '}
                                    <a href={`/details/@${r.handle}`}>@{r.handle}</a>
                                  </>
                                ) : null}
                              </div>
                            </>
                          )}
                        </td>
                        <td className="saves-when">
                          {r.uploadBytes > 0 ? formatStorageSize(r.uploadBytes) : '–'}
                          {over ? ' (at the limit)' : ''}
                        </td>
                        <td className="saves-when">{r.items.toLocaleString('en-US')}</td>
                        <td className="saves-when">{r.savedBytes > 0 ? formatStorageSize(r.savedBytes) : '–'}</td>
                        <td className="saves-when">{r.saves.toLocaleString('en-US')}</td>
                        <td>
                          <div className="quota-bar" aria-hidden style={{ margin: 0 }}>
                            <div className="quota-bar-fill" style={{ width: `${Math.max(1, Math.round((both / top) * 100))}%` }} />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <p className="acct-note" style={{ marginBottom: 0 }}>
            Uploads are the size of an account’s files as uploaded. Identical files are stored once,
            so the room really taken can be smaller. Saved web pages are counted as downloaded; they
            are stored compressed, and pages brought in by an import or a crawl belong to no account.
          </p>
        </section>
      </div>
    </main>
  );
}

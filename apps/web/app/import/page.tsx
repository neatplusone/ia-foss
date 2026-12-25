import Link from 'next/link';
import { Archive } from 'lucide-react';
import { ADMIN_ROLES, hasRole, requireImporter } from '../lib/roles';
import { findCollections } from '../lib/admin-items';
import { ImportForm } from './ImportForm';
import { ItemImportForm } from './ItemImportForm';
import { WebFileImport } from './WebFileImport';
import { webFileMode } from '../lib/web-file-mode';
import { allowedVisibilities } from '@ia-foss/core';

export const dynamic = 'force-dynamic';

/** Import from archive.org: a site's captures from web.archive.org, one item with its files, or
 *  everything an account uploaded; and captures made elsewhere, from the visitor's own computer.
 *  For owners, administrators and accounts given the import permission (estimate/check, start,
 *  track, stop). Everyone else gets a plain pointer to Save Page Now and the upload page. */
export default async function ImportPage({ searchParams }: { searchParams?: Promise<{ tab?: string; from?: string }> }) {
  const admin = await requireImporter();
  const params = await searchParams;
  const tab = params?.tab === 'web' ? 'web' : 'items';
  // Websites: copied from web.archive.org, or files made elsewhere (.wacz, .warc) from this computer.
  const from = params?.from === 'file' ? 'file' : 'wayback';
  // Administrators can have an import put straight into a collection here.
  const collections =
    admin && hasRole(admin.role, ADMIN_ROLES) && tab === 'items'
      ? (await findCollections('').catch(() => [])).map((c) => ({ identifier: c.identifier, title: c.title }))
      : undefined;
  return (
    <main className="content">
      <div className="container" style={{ maxWidth: 720 }}>
        <h1 style={{ marginTop: 0 }}>
          <Archive size={24} style={{ verticalAlign: '-5px', marginRight: 8 }} />
          Import
        </h1>
        {admin ? (
          <>
            <nav className="search-tabs" aria-label="What to import">
              <Link href="/import" className={tab === 'items' ? 'active' : undefined} aria-current={tab === 'items' ? 'page' : undefined}>
                Items and accounts
              </Link>
              <Link href="/import?tab=web" className={tab === 'web' ? 'active' : undefined} aria-current={tab === 'web' ? 'page' : undefined}>
                Websites
              </Link>
            </nav>
            {tab === 'items' ? (
              <>
                <p style={{ color: 'var(--ia-muted)' }}>
                  Copy one archive.org item — its description and its files — into this archive. It
                  becomes an item of yours here. Files already copied are not downloaded again, so
                  an import that stopped can simply be started again. Enter an account&rsquo;s page
                  link instead (archive.org/details/@name) to import everything that account
                  uploaded; you can look for new uploads later, and items already here are not
                  fetched again.
                </p>
                <ItemImportForm
                  visibilities={allowedVisibilities()}
                  collections={collections}
                  seesEveryone={hasRole(admin.role, ADMIN_ROLES)}
                />
              </>
            ) : (
              <>
                <nav className="import-source-tabs" aria-label="Where the pages come from">
                  <Link
                    href="/import?tab=web"
                    className={from === 'wayback' ? 'active' : undefined}
                    aria-current={from === 'wayback' ? 'page' : undefined}
                  >
                    From web.archive.org
                  </Link>
                  <Link
                    href="/import?tab=web&from=file"
                    className={from === 'file' ? 'active' : undefined}
                    aria-current={from === 'file' ? 'page' : undefined}
                  >
                    From your computer
                  </Link>
                </nav>
                {from === 'wayback' ? (
                  <>
                    <p style={{ color: 'var(--ia-muted)' }}>
                      Copy a site&rsquo;s captures from the Wayback Machine (web.archive.org) into
                      this archive. Each different version of a page is downloaded once. When a page
                      was saved again without having changed, the date is still recorded but the page
                      is not downloaded a second time.
                    </p>
                    <ImportForm seesEveryone={hasRole(admin.role, ADMIN_ROLES)} />
                  </>
                ) : (
                  <WebFileImport visibilities={allowedVisibilities()} mode={webFileMode()} />
                )}
              </>
            )}
          </>
        ) : (
          <p className="notice">
            Importing from archive.org is limited to people this archive&rsquo;s administrators
            have chosen. To keep a copy of a single page yourself, use{' '}
            <Link href="/save">Save Page Now</Link>; to add your own files, use{' '}
            <Link href="/upload">Upload</Link>.
          </p>
        )}
      </div>
    </main>
  );
}

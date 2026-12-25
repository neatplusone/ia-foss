import { formatStorageSize } from '../lib/api';
import { fullness, type StoreInfo } from '../lib/storage-info';

function Row({ name, store, unit }: { name: string; store: StoreInfo; unit: [string, string] }) {
  const f = fullness(store);
  const n = store.files ?? null;
  return (
    <div style={{ marginBottom: 14 }}>
      <b>{name}</b>
      {typeof store.usedBytes === 'number' && (
        <p style={{ margin: '4px 0' }}>
          <b>{formatStorageSize(store.usedBytes)}</b> stored
          {n !== null ? ` in ${n.toLocaleString('en-US')} ${n === 1 ? unit[0] : unit[1]}` : ''}.
        </p>
      )}
      {store.backend === null ? (
        <p className="acct-note">The service that keeps these did not answer just now.</p>
      ) : store.backend === 's3' ? (
        <p className="acct-note">
          Kept in S3 storage. How much room is left there is not known here; look at your storage
          provider. The amount stored is counted from this archive’s own records.
        </p>
      ) : !store.kept ? (
        <p className="acct-note">
          No folder is set for these, so they go to a temporary one and may be lost on restart.
        </p>
      ) : !f || store.freeBytes === null || store.totalBytes === null ? (
        <p className="acct-note">Kept on this server’s disk. Its free space could not be read.</p>
      ) : (
        <>
          <p style={{ margin: '4px 0' }}>
            <b>{formatStorageSize(store.freeBytes)}</b> free of {formatStorageSize(store.totalBytes)} on
            the disk they are kept on ({f.percentUsed}% in use).
          </p>
          <div className="quota-bar" role="progressbar" aria-label={`${name}: disk in use`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={f.percentUsed}>
            <div className="quota-bar-fill" style={{ width: `${f.percentUsed}%`, ...(f.low ? { background: 'var(--ia-red)' } : null) }} />
          </div>
          {f.low && (
            <p className="flag-error" role="status">
              Little room is left. Uploads and saving web pages will start to fail when the disk is full.
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** Administration: where the archive keeps its files and how much room the disk has left. */
export function StorageCard({ items, web, more = true }: { items: StoreInfo; web: StoreInfo; more?: boolean }) {
  const sameDisk =
    items.backend === 'local' && web.backend === 'local' && items.totalBytes !== null &&
    items.totalBytes === web.totalBytes && items.freeBytes === web.freeBytes;
  return (
    <section className="upload-card">
      <h2>Storage</h2>
      <Row name="Uploaded files" store={items} unit={['item', 'items']} />
      <Row name="Saved web pages" store={web} unit={['archive file', 'archive files']} />
      {(items.freeBytes !== null || web.freeBytes !== null) && (
        <p className="acct-note">
          {sameDisk ? 'Both appear to be on the same disk, so this is one amount of room, shown twice. ' : ''}
          The figures are for the whole disk, which other things on the server may also use.
        </p>
      )}
      {more && (
        <p style={{ marginBottom: 0 }}>
          <a href="/admin/storage">Who is using it →</a>
        </p>
      )}
    </section>
  );
}

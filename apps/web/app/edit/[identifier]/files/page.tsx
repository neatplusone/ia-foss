import Link from 'next/link';
import { fetchItemForViewer, formatStorageSize } from '../../../lib/api';
import { OwnerShell } from '../../../owner/OwnerShell';
import { requireOwnedItem } from '../../../owner/owner-page';
import { FileManager, type ManagedFile } from './FileManager';
import { lockedFilesOf } from '../../../lib/download-token';

export const dynamic = 'force-dynamic';

/**
 * Owner file manager ("change the files in my item"): every file in the item with its size and
 * format, a Delete button per file, and Add files (from the computer, straight into this item). System sidecars (`{id}_meta.xml`,
 * `{id}_files.xml`) are listed by the engine but can never be deleted, so they get no button.
 */
export default async function EditFilesPage({
  params,
}: {
  params: Promise<{ identifier: string }>;
}) {
  const { userId, identifier, owned } = await requireOwnedItem((await params).identifier);
  const item = await fetchItemForViewer(identifier, userId);
  const rawTitle = item.metadata?.title;
  const title = (Array.isArray(rawTitle) ? rawTitle[0] : rawTitle) || identifier;
  const enc = encodeURIComponent(identifier);
  const system = new Set([`${identifier}_meta.xml`, `${identifier}_files.xml`]);
  const lockedNames = lockedFilesOf(item.metadata);

  const sorted = [...(item.files ?? [])].sort((a, b) =>
    a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }),
  );
  const files: ManagedFile[] = sorted.map((f) => {
    const bytes = Number(f.size);
    return {
      name: f.name,
      size: Number.isFinite(bytes) && f.size !== undefined ? formatStorageSize(bytes) : '',
      format: f.format ?? '',
      source: f.source ?? 'original',
      locked: system.has(f.name),
      downloadLocked: lockedNames.has(f.name),
    };
  });

  return (
    <OwnerShell identifier={identifier} title={title} active="edit" staff={!owned.own}>
      <p className="breadcrumb">
        <Link href={`/edit/${enc}`}>← Edit choices</Link>
      </p>
      {owned.darkened || !item.found ? (
        <p className="notice">This item is currently unavailable, so its files cannot be changed.</p>
      ) : (
        <>
          <section className="owner-section">
            <h2>Files in this item</h2>
            <p className="owner-muted">
              <strong>Add files</strong> from your computer, into the top of the item or into a folder. A file
              with the same name as one already here replaces it; the earlier version stays in the item&rsquo;s
              history. <strong>Rename</strong> a file, or put it in a folder: its content and earlier versions
              stay, and the files made from it (thumbnail, waveform, text) keep its name. <strong>Lock</strong> a
              file to keep it in the listing but stop everyone except {owned.own ? 'you' : 'the uploader'} from
              downloading it.
            </p>
            <FileManager identifier={identifier} files={files} />
          </section>
        </>
      )}
    </OwnerShell>
  );
}

import Link from 'next/link';
import { FileText, Files } from 'lucide-react';
import { fetchItemForViewer } from '../../lib/api';
import { OwnerShell } from '../../owner/OwnerShell';
import { requireOwnedItem } from '../../owner/owner-page';

export const dynamic = 'force-dynamic';

/**
 * `/edit/{identifier}` — the same fork archive.org shows: change the item's information (the
 * metadata editor, `/editxml/{identifier}`) or change its files (`/edit/{identifier}/files`).
 */
export default async function EditChooserPage({
  params,
}: {
  params: Promise<{ identifier: string }>;
}) {
  const { userId, identifier, owned } = await requireOwnedItem((await params).identifier);
  const item = await fetchItemForViewer(identifier, userId);
  const rawTitle = item.metadata?.title;
  const title = (Array.isArray(rawTitle) ? rawTitle[0] : rawTitle) || identifier;
  const enc = encodeURIComponent(identifier);

  return (
    <OwnerShell identifier={identifier} title={title} active="edit" staff={!owned.own}>
      <h2 className="edit-choice-heading">Please pick from one of the two choices:</h2>
      <div className="edit-choices">
        <Link className="edit-choice" href={`/editxml/${enc}`}>
          <FileText size={44} aria-hidden />
          <span>
            I want to <strong>change the information</strong> (metadata) about my item.
            <small>For example, I want to change my title or description.</small>
          </span>
        </Link>
        <Link className="edit-choice" href={`/edit/${enc}/files`}>
          <Files size={44} aria-hidden />
          <span>
            I want to <strong>change the files</strong> in my item.
            <small>For example, I want to add a file or delete a file.</small>
          </span>
        </Link>
      </div>
    </OwnerShell>
  );
}

import { LocalTime } from '../../components/LocalTime';
import Link from 'next/link';
import { fetchItemForViewer, formatStorageSize } from '../../lib/api';
import { OwnerShell } from '../../owner/OwnerShell';
import { requireOwnedItem } from '../../owner/owner-page';
import { VisibilityControl } from './VisibilityControl';
import { MediatypeControl } from './MediatypeControl';
import { MEDIA_TYPES } from '../../lib/media';
import { allowedVisibilities, guessMediatype, isAdminRole } from '@ia-foss/core';
import { getPrisma } from '@ia-foss/db';
import { AccessControl } from './AccessControl';
import { DeleteItem } from './DeleteItem';
import { SendToArchiveOrg } from './SendToArchiveOrg';
import { linkedAccount, sendingEnabled } from '../../lib/archive-org-account';
import { isItemRestricted, lockedFilesOf } from '../../lib/download-token';

export const dynamic = 'force-dynamic';

const VISIBILITY_NOTE: Record<string, string> = {
  public: 'Listed in search and collections; anyone can open it.',
  unlisted: 'Not listed in search or collections; anyone with the link can open it.',
  private: 'Only you can open it. It is hidden from search, collections and your public profile.',
};

/**
 * Owner item management (archive.org "Manage"): the item's status at a glance and the reversible
 * visibility choice (public / unlisted / private, `/api/items/visibility`). Nothing here deletes.
 */
export default async function ManageItemPage({
  params,
}: {
  params: Promise<{ identifier: string }>;
}) {
  const { userId, identifier, owned } = await requireOwnedItem((await params).identifier);
  const item = await fetchItemForViewer(identifier, userId);
  const viewerRole = owned.own
    ? null
    : ((await getPrisma().user.findUnique({ where: { id: userId }, select: { role: true } }))?.role ?? null);
  const md = item.metadata ?? {};
  const rawTitle = md.title;
  const title = (Array.isArray(rawTitle) ? rawTitle[0] : rawTitle) || identifier;
  const enc = encodeURIComponent(identifier);
  // What most of the item's own files are, offered when it is filed as something else.
  const looksLike = guessMediatype(
    (item.files ?? [])
      .filter((f) => f.source !== 'derivative' && /^\d+$/.test(f.size ?? ''))
      .map((f) => ({ name: f.name, size: BigInt(f.size!) })),
  );
  const suggestion = looksLike !== 'data' && looksLike !== owned.mediatype ? looksLike : null;

  return (
    <OwnerShell identifier={identifier} title={title} active="manage" staff={!owned.own}>
      <section className="owner-section">
        <h2>Status</h2>
        <dl className="primary-meta">
          <div className="pm-row">
            <dt>Visibility</dt>
            <dd>
              <strong className="owner-badge" data-v={owned.visibility}>
                {owned.visibility}
              </strong>{' '}
              <span className="owner-muted">{VISIBILITY_NOTE[owned.visibility] ?? ''}</span>
            </dd>
          </div>
          <div className="pm-row">
            <dt>Media type</dt>
            <dd>{MEDIA_TYPES.find((m) => m.key === owned.mediatype)?.label ?? owned.mediatype}</dd>
          </div>
          <div className="pm-row">
            <dt>Files</dt>
            <dd>
              {owned.fileCount.toLocaleString('en-US')} ({formatStorageSize(owned.itemSize)}) ·{' '}
              <Link href={`/download/${enc}`}>Browse files</Link>
            </dd>
          </div>
          <div className="pm-row">
            <dt>Created</dt>
            <dd>
              <LocalTime at={owned.createdAt} seconds />
            </dd>
          </div>
          <div className="pm-row">
            <dt>Last changed</dt>
            <dd>
              <LocalTime at={owned.updatedAt} seconds />
            </dd>
          </div>
        </dl>
      </section>

      <section className="owner-section">
        <h2>Visibility</h2>
        {owned.darkened ? (
          <p className="notice">
            This item has been made unavailable by a moderator. Its visibility cannot be changed
            while that is in effect.
          </p>
        ) : (
          <VisibilityControl
            identifier={identifier}
            visibility={owned.visibility}
            active={owned.state === 'active'}
            allowed={allowedVisibilities()}
            own={owned.own}
            mayPublish={owned.own || isAdminRole(viewerRole)}
          />
        )}
      </section>

      {!owned.darkened && owned.mediatype !== 'collection' && (
        <section className="owner-section">
          <h2>Media type</h2>
          <MediatypeControl
            identifier={identifier}
            mediatype={owned.mediatype}
            guessed={owned.mediatypeGuessed}
            suggestion={suggestion}
          />
        </section>
      )}

      {!owned.darkened && item.found && (
        <section className="owner-section">
          <h2>Downloads</h2>
          <AccessControl identifier={identifier} restricted={isItemRestricted(md)} />
          <p className="owner-muted">
            {lockedFilesOf(md).size > 0
              ? `${lockedFilesOf(md).size} locked ${lockedFilesOf(md).size === 1 ? 'file' : 'files'} — only ${owned.own ? 'you' : 'the uploader'} can download ${lockedFilesOf(md).size === 1 ? 'it' : 'them'}. `
              : 'To stop downloads of individual files while keeping the rest open, lock them: '}
            <Link href={`/edit/${enc}/files`}>Edit files</Link>
          </p>
        </section>
      )}

      {!owned.darkened && item.found && owned.own && sendingEnabled() && (
        <section className="owner-section">
          <h2>archive.org</h2>
          <SendToArchiveOrg
            identifier={identifier}
            connected={Boolean(await linkedAccount(userId).catch(() => null))}
            isPublic={owned.visibility === 'public'}
          />
        </section>
      )}

      {!owned.darkened && (owned.own || isAdminRole(viewerRole)) && (
        <section className="owner-section">
          <h2>Delete</h2>
          <DeleteItem identifier={identifier} title={title} own={owned.own} after={owned.own ? '/' : '/admin/items'} />
        </section>
      )}

      <section className="owner-section">
        <h2>More</h2>
        <ul className="owner-links">
          <li>
            <Link href={`/editxml/${enc}`}>Edit metadata</Link> — title, description, topics and
            other fields.
          </li>
          <li>
            <Link href={`/edit/${enc}/files`}>Edit files</Link> — remove a file, or add more.
          </li>
          <li>
            <Link href={`/history/${enc}`}>View history</Link> — uploads, replaced files,
            tasks and metadata edits.
          </li>
          <li>
            <Link href="/upload">Upload</Link> more files to this item by using the same identifier.
          </li>
        </ul>
      </section>
    </OwnerShell>
  );
}

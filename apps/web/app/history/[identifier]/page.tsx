import { LocalTime } from '../../components/LocalTime';
import { fetchItemForViewer } from '../../lib/api';
import { loadHistory } from '../../lib/owner-manage';
import { OwnerShell } from '../../owner/OwnerShell';
import { requireOwnedItem } from '../../owner/owner-page';

export const dynamic = 'force-dynamic';

const KIND_LABEL: Record<string, string> = {
  created: 'Item',
  file: 'File',
  derive: 'Task',
  metadata: 'Metadata',
};

/**
 * Owner item history (archive.org "History"): creation, every file revision (uploads and
 * overwrites), derive tasks, and metadata edits made in the editor — newest first, times in UTC.
 */
export default async function ItemHistoryPage({
  params,
}: {
  params: Promise<{ identifier: string }>;
}) {
  const { userId, identifier, owned } = await requireOwnedItem((await params).identifier);
  const [item, events] = await Promise.all([
    fetchItemForViewer(identifier, userId),
    loadHistory(owned),
  ]);
  const rawTitle = item.metadata?.title;
  const title = (Array.isArray(rawTitle) ? rawTitle[0] : rawTitle) || identifier;

  return (
    <OwnerShell identifier={identifier} title={title} active="history" staff={!owned.own}>
      <table className="meta-table owner-history" aria-label="Item history">
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">Type</th>
            <th scope="col">Event</th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e, i) => (
            <tr key={i}>
              <td className="oh-when">
                <LocalTime at={e.at} seconds />
              </td>
              <td>{KIND_LABEL[e.kind] ?? e.kind}</td>
              <td>
                {e.summary}
                {e.by ? ` — by ${e.by}` : ''}
                {e.details.map((d, k) => (
                  <div className="oh-detail" key={k}>
                    {d}
                  </div>
                ))}
              </td>
              <td>{e.status ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="owner-muted">
        Metadata edits made before this page existed, or made with the <code>ia</code> command-line
        tool, are not listed.
      </p>
    </OwnerShell>
  );
}

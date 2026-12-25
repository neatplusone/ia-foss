/**
 * The activity record, made readable. Pure: one audit row → one sentence. The administration
 * page lists these so the people running the archive can see who did what without a database
 * client. Unknown kinds of record are still shown, by their name.
 */
export interface AuditRow {
  id: string;
  actor: string | null;
  action: string;
  target: string | null;
  detail: unknown;
  createdAt: Date;
}

export const AUDIT_GROUPS = [
  { key: '', label: 'Everything' },
  { key: 'account.', label: 'Accounts and roles' },
  { key: 'staff.', label: 'Staff opening private files' },
  { key: 'takedown.', label: 'Moderation decisions' },
  { key: 'item.', label: 'Changes to items' },
  { key: 'web.', label: 'Web archive' },
  { key: 'mail.', label: 'Email tests' },
] as const;

const ROLE: Record<string, string> = {
  owner: 'owner',
  admin: 'administrator',
  moderator: 'moderator',
  uploader: 'member',
  viewer: 'member (not verified)',
};

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export interface AuditLine {
  /** What happened, as a sentence without its subject ("made bob@x an administrator"). */
  what: string;
  /** An item this is about, to link to, if any. */
  item: string | null;
}

export function describeAudit(row: Pick<AuditRow, 'action' | 'target' | 'detail'>): AuditLine {
  const d = obj(row.detail);
  const target = row.target ?? '';
  switch (row.action) {
    case 'account.role': {
      const who = str(d.email) || 'an account';
      const from = ROLE[str(d.from)] ?? str(d.from);
      const to = ROLE[str(d.to)] ?? str(d.to);
      const via = d.source === 'cli' ? ' (with the command-line tool)' : '';
      return { what: `changed ${who} from ${from} to ${to}${via}`, item: null };
    }
    case 'account.create':
      return { what: `created the account ${str(d.email) || ''} (${ROLE[str(d.role)] ?? str(d.role)})`.replace('  ', ' '), item: null };
    case 'account.confirm':
      return { what: `confirmed the account ${str(d.email) || ''} without a mailed link`.replace('  ', ' '), item: null };
    case 'account.may_import':
      return {
        what: `${d.to === true ? 'allowed' : 'no longer allows'} ${str(d.email) || 'an account'} to import from archive.org`,
        item: null,
      };
    case 'staff.private_files.open':
      return { what: 'opened the files of a private item as staff', item: target || null };
    case 'takedown.uphold':
      return { what: 'made an item unavailable after a report', item: target || null };
    case 'takedown.reject':
      return { what: 'dismissed a report about an item', item: target || null };
    case 'takedown.revert':
      return { what: 'made an item available again', item: target || null };
    case 'item.metadata.edit': {
      const changes = Array.isArray(d.changes) ? d.changes : [];
      const keys = changes.map((c) => str(obj(c).key)).filter(Boolean);
      const shown = keys.slice(0, 4).join(', ') + (keys.length > 4 ? `, and ${keys.length - 4} more` : '');
      return { what: `edited the description of an item${shown ? ` (${shown})` : ''}`, item: target || null };
    }
    case 'web.import':
      return { what: `started importing ${str(d.site) || 'a site'} from the Wayback Machine`, item: null };
    case 'web.removal.accepted':
      return { what: `accepted a request to remove saved pages of ${target}`, item: null };
    case 'web.removal.declined_all':
      return { what: `declined all ${typeof d.count === 'number' ? d.count : ''} waiting requests to remove saved pages`.replace('  ', ' '), item: null };
    case 'web.removal.declined':
      return { what: `declined a request to remove saved pages of ${target}`, item: null };
    case 'item.push':
      return { what: 'started sending an item to archive.org', item: target || null };
    case 'account.archive_org.link':
      return { what: 'connected their archive.org account', item: null };
    case 'account.archive_org.unlink':
      return { what: 'removed their archive.org keys', item: null };
    case 'item.import':
      return { what: 'started importing an item from archive.org', item: target || null };
    case 'item.transfer': {
      const from = str(d.fromEmail) || 'no account';
      return { what: `moved an item from ${from} to ${str(d.toEmail) || 'another account'}`, item: target || null };
    }
    case 'item.collection.add':
      return { what: `added an item to the collection “${str(d.collection).slice(0, 120)}”`, item: target || null };
    case 'item.collection.remove':
      return { what: `took an item out of the collection “${str(d.collection).slice(0, 120)}”`, item: target || null };
    case 'item.delete': {
      const whose = d.own === true ? 'their own item' : `an item of ${str(d.uploaderEmail) || 'no account'}`;
      return { what: `deleted ${whose}, “${str(d.title).slice(0, 120) || target}” (${target})`, item: null };
    }
    case 'item.file.rename':
      return { what: `renamed the file “${str(d.from).slice(0, 120)}” to “${str(d.to).slice(0, 120)}”`, item: target || null };
    case 'item.file.delete':
      return { what: `deleted the file “${str(d.filename).slice(0, 120)}” from an item`, item: target || null };
    default:
      return { what: `${row.action}${target ? ` — ${target}` : ''}`, item: null };
  }
}

export const when = (t: Date) => t.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

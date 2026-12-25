/**
 * An archive.org account, as someone typed it into the import field. Pure, and safe to load in
 * the browser (no server code). The items service checks the name again by the same rule
 * (apps/api/src/import/iaAccount.ts) before anything is asked of archive.org.
 */

/** The characters an archive.org account name (the part after `@`) is made of. */
const HANDLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * What someone typed → the account name without its `@`, or null when it is not an account.
 * Accepts `@name` and the profile link (`archive.org/details/@name`, with or without `https://`
 * and `www.`, with or without a tab or query after it). A name without `@` is an item.
 */
export function accountHandleFrom(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw || raw.length > 500) return null;
  const link = /^(?:https?:\/\/)?(?:www\.)?archive\.org\/details\/([^/?#\s]+)(?:[/?#]\S*)?$/i.exec(raw);
  let name = link ? link[1]! : raw;
  if (link) {
    try {
      name = decodeURIComponent(name);
    } catch {
      return null;
    }
  }
  if (!name.startsWith('@')) return null;
  name = name.slice(1);
  return HANDLE.test(name) ? name : null;
}

/** True when what was typed is meant as an account (it has an `@` where the name starts), valid or not. */
export function looksLikeAccount(input: string): boolean {
  const raw = input.trim();
  return raw.startsWith('@') || /archive\.org\/details\/(?:@|%40)/i.test(raw);
}

export interface AccountImportState {
  status: string;
  missing: number;
  cutShort: boolean;
}

const count = (n: number) => n.toLocaleString('en-US');

/** The state of an account import, as shown next to its name. */
export function accountJobLabel(a: AccountImportState): string {
  switch (a.status) {
    case 'queued':
      return 'waiting';
    case 'listing':
      return 'asking archive.org what was uploaded';
    case 'importing':
      return 'copying';
    case 'done':
      return 'finished';
    case 'incomplete':
      return a.missing > 0
        ? `finished, ${count(a.missing)} could not be fetched`
        : a.cutShort
          ? 'finished, but the list of uploads was not complete'
          : 'finished, not everything was fetched';
    case 'failed':
      return 'stopped with problems';
    case 'canceled':
      return 'stopped';
    default:
      return a.status;
  }
}

/** `2026-11-18T14:05:33.000Z` → `2026-11-18 14:05 UTC`; '' when there is none. */
export function whenUtc(iso: string | null | undefined): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso ?? '');
  return m ? `${m[1]} ${m[2]} UTC` : '';
}

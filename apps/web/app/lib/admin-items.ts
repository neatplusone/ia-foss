/**
 * Administration → Items: list the archive's items, and ask the items service to move some to
 * another account or put some into a collection. SERVER ONLY.
 *
 * Reading the list happens here, from the item records. The two changes do NOT: the items service
 * owns every write to an item and keeps the storage counted against each account right, so they
 * are sent to it with a short-lived signature made with the secret both sides share. Every caller
 * has ALREADY passed the same-origin check and `requireRole(ADMIN_ROLES)`; the service reads the
 * role of the person acting again.
 */
import { getPrisma, Prisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import { IdentifierSchema, INTERNAL_CALL_HEADER, internalCallBinding, signInternalCall } from '@ia-foss/core';
import { formatSize } from './format-size';
import { megabytesToBytes, type ItemFilter, type SortColumn } from './admin-items-filter';

export { PAGE_SIZES, readFilter } from './admin-items-filter';
export type { ItemFilter } from './admin-items-filter';

const ITEMS_BASE = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');

/** How many items one request may change (the items service has the same limit). */
export const MAX_BULK_ITEMS = 200;

export const KIND_LABEL: Record<string, string> = {
  texts: 'Texts',
  movies: 'Video',
  audio: 'Audio',
  image: 'Images',
  software: 'Software',
  data: 'Data',
  web: 'Web',
  collection: 'Collection',
  etree: 'Concerts',
};

export interface AccountChoice {
  id: string;
  name: string;
  email: string;
  handle: string | null;
  /** Items can be moved to this account: it can upload (a member or staff, email verified). */
  canReceive: boolean;
}

export interface AdminItemRow {
  identifier: string;
  title: string;
  kind: string;
  isCollection: boolean;
  bytes: number;
  /** Ready to show: "1.2 GB", or a dash for nothing. */
  size: string;
  /** YYYY-MM-DD */
  added: string;
  /** "", "Private", "Unlisted", "Unavailable" and/or "Draft" — only what differs from an ordinary item. */
  note: string;
  ownerId: string | null;
  ownerName: string;
  ownerEmail: string;
  collections: string[];
}

const CAN_UPLOAD = new Set(['owner', 'admin', 'moderator', 'uploader']);
const choice = (u: { id: string; name: string; email: string; username: string | null; role: string; emailVerified: boolean }): AccountChoice => ({
  id: u.id,
  name: u.name,
  email: u.email,
  handle: u.username,
  canReceive: u.emailVerified && CAN_UPLOAD.has(u.role),
});
const ACCOUNT_FIELDS = { id: true, name: true, email: true, username: true, role: true, emailVerified: true } as const;

/** `?uploader=` → the account meant: an id, an @address, or an email address. */
export async function resolveUploader(raw: string, prisma: PrismaClient = getPrisma()): Promise<AccountChoice | null> {
  const v = raw.trim().slice(0, 254);
  if (!v || v === 'none') return null;
  const handle = v.replace(/^@/, '').toLowerCase();
  const u = await prisma.user.findFirst({
    where: { OR: [{ id: v }, { username: handle }, { email: v.toLowerCase() }] },
    select: ACCOUNT_FIELDS,
  });
  return u ? choice(u) : null;
}

/** Accounts whose name, email or @address contains the text (for the pickers). */
export async function findAccounts(q: string, prisma: PrismaClient = getPrisma()): Promise<AccountChoice[]> {
  const needle = q.trim().slice(0, 100);
  const rows = await prisma.user.findMany({
    where: needle
      ? {
          OR: [
            { email: { contains: needle, mode: 'insensitive' } },
            { name: { contains: needle, mode: 'insensitive' } },
            { username: { contains: needle.replace(/^@/, ''), mode: 'insensitive' } },
          ],
        }
      : {},
    orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
    take: 20,
    select: ACCOUNT_FIELDS,
  });
  return rows.map(choice);
}

export interface CollectionChoice {
  identifier: string;
  title: string;
}

/** Collections that can be added to, whose title or name contains the text. */
export async function findCollections(q: string, prisma: PrismaClient = getPrisma()): Promise<CollectionChoice[]> {
  const needle = q.trim().slice(0, 100);
  const rows = await prisma.item.findMany({
    where: {
      mediatype: 'collection',
      state: 'active',
      darkenedAt: null,
      ...(needle
        ? {
            OR: [
              { identifier: { contains: needle, mode: 'insensitive' } },
              { metadata: { some: { key: 'title', value: { contains: needle, mode: 'insensitive' } } } },
            ],
          }
        : {}),
    },
    orderBy: { identifier: 'asc' },
    take: 30,
    select: {
      identifier: true,
      metadata: { where: { key: 'title' }, orderBy: { idx: 'asc' }, take: 1, select: { value: true } },
    },
  });
  return rows.map((r) => ({ identifier: r.identifier, title: r.metadata[0]?.value || r.identifier }));
}

/** One collection's title, for saying which collection the list is narrowed to. */
export async function collectionTitle(identifier: string, prisma: PrismaClient = getPrisma()): Promise<string | null> {
  const row = await prisma.item.findUnique({
    where: { identifier },
    select: { mediatype: true, metadata: { where: { key: 'title' }, orderBy: { idx: 'asc' }, take: 1, select: { value: true } } },
  });
  if (!row || row.mediatype !== 'collection') return null;
  return row.metadata[0]?.value || identifier;
}

/** Text typed by a person → a pattern that finds it anywhere, with nothing in it read as a wildcard. */
const containing = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * The conditions a filter stands for. Every value travels as a query parameter; the only text
 * put into the query itself is written out here.
 */
export function itemConditions(f: ItemFilter): Prisma.Sql[] {
  const c: Prisma.Sql[] = [];
  if (f.uploader === 'none') c.push(Prisma.sql`i."createdById" IS NULL`);
  else if (f.uploader) c.push(Prisma.sql`i."createdById" = ${f.uploader}`);
  if (f.kind.startsWith('-')) c.push(Prisma.sql`i."mediatype" <> ${f.kind.slice(1)}::"items"."MediaType"`);
  else if (f.kind) c.push(Prisma.sql`i."mediatype" = ${f.kind}::"items"."MediaType"`);
  if (f.visibility) c.push(Prisma.sql`i."visibility" = ${f.visibility}::"items"."Visibility"`);
  if (f.state === 'live') c.push(Prisma.sql`(i."state" = 'active' AND i."darkenedAt" IS NULL)`);
  else if (f.state === 'unavailable') c.push(Prisma.sql`(i."darkenedAt" IS NOT NULL OR i."state" = 'darked')`);
  else if (f.state === 'draft') c.push(Prisma.sql`i."state" = 'draft'`);
  if (f.collection) {
    c.push(Prisma.sql`EXISTS (SELECT 1 FROM "items"."metadata_field" m WHERE m."itemId" = i."id" AND m."key" = 'collection' AND m."value" = ${f.collection})`);
  }
  // Days are UTC, as the "Added" column shows them; both ends are included.
  if (f.from) c.push(Prisma.sql`i."createdAt" >= ${f.from}::date`);
  if (f.to) c.push(Prisma.sql`i."createdAt" < (${f.to}::date + 1)`);
  if (f.min !== null) c.push(Prisma.sql`i."itemSize" >= ${megabytesToBytes(f.min)}`);
  if (f.max !== null) c.push(Prisma.sql`i."itemSize" <= ${megabytesToBytes(f.max)}`);
  if (f.q) {
    const like = containing(f.q);
    c.push(Prisma.sql`(i."identifier" ILIKE ${like} OR EXISTS (SELECT 1 FROM "items"."metadata_field" t WHERE t."itemId" = i."id" AND t."key" = 'title' AND t."value" ILIKE ${like}))`);
  }
  return c;
}

/** What each heading orders by. The whole allow-list: a column not named here cannot be used. */
const ORDER_BY: Record<SortColumn, Prisma.Sql> = {
  title: Prisma.sql`lower(coalesce((SELECT t."value" FROM "items"."metadata_field" t WHERE t."itemId" = i."id" AND t."key" = 'title' ORDER BY t."idx" LIMIT 1), i."identifier"))`,
  uploader: Prisma.sql`lower(coalesce(nullif(u."name", ''), u."email"))`,
  kind: Prisma.sql`(CASE WHEN i."mediatype" = 'movies' THEN 'video' ELSE i."mediatype"::text END)`,
  size: Prisma.sql`i."itemSize"`,
  added: Prisma.sql`i."createdAt"`,
};

/** The query that picks one page of item ids, in order. Exported for the tests. */
export function itemPageQuery(f: ItemFilter, page: number = f.page): Prisma.Sql {
  const conditions = itemConditions(f);
  const where = conditions.length ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;
  const dir = f.dir === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  const order = ORDER_BY[f.sort] ?? ORDER_BY.added;
  // Items without an account come last either way.
  const join = f.sort === 'uploader' ? Prisma.sql`LEFT JOIN "auth"."user" u ON u."id" = i."createdById"` : Prisma.empty;
  return Prisma.sql`SELECT i."id" FROM "items"."item" i ${join} ${where} ORDER BY ${order} ${dir} NULLS LAST, i."id" ${dir} LIMIT ${f.per} OFFSET ${page * f.per}`;
}

/**
 * One page of items, filtered and ordered by the database. Never more than a page is read.
 * A page past the end shows the last page instead; `page` says which page the rows are.
 */
export async function listItems(
  f: ItemFilter,
  prisma: PrismaClient = getPrisma(),
): Promise<{ rows: AdminItemRow[]; total: number; page: number }> {
  const conditions = itemConditions(f);
  const where = conditions.length ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;
  const pick = (page: number) => prisma.$queryRaw<Array<{ id: string }>>(itemPageQuery(f, page));
  const [first, counted] = await Promise.all([
    pick(f.page),
    prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`SELECT count(*)::int AS n FROM "items"."item" i ${where}`),
  ]);
  const total = counted[0]?.n ?? 0;
  let page = f.page;
  let picked = first;
  if (picked.length === 0 && total > 0 && page > 0) {
    page = Math.floor((total - 1) / f.per);
    picked = await pick(page);
  }
  const ids = picked.map((r) => r.id);
  const found = ids.length
    ? await prisma.item.findMany({
        where: { id: { in: ids } },
        select: {
          id: true, identifier: true, mediatype: true, itemSize: true, createdAt: true, visibility: true,
          state: true, darkenedAt: true, createdById: true,
          createdBy: { select: { name: true, email: true } },
          metadata: { where: { key: { in: ['title', 'collection'] } }, orderBy: { idx: 'asc' }, select: { key: true, value: true } },
        },
      })
    : [];
  const byId = new Map(found.map((i) => [i.id, i]));
  const items = ids.map((id) => byId.get(id)).filter((i): i is (typeof found)[number] => Boolean(i));
  return {
    total,
    page,
    rows: items.map((i) => {
      const bytes = Number(i.itemSize);
      const notes = [
        i.visibility === 'private' ? 'Private' : i.visibility === 'unlisted' ? 'Unlisted' : '',
        i.darkenedAt || i.state === 'darked' ? 'Unavailable' : '',
        i.state === 'draft' ? 'Draft' : '',
      ].filter(Boolean);
      return {
        identifier: i.identifier,
        title: i.metadata.find((m) => m.key === 'title')?.value || i.identifier,
        kind: KIND_LABEL[i.mediatype] ?? i.mediatype,
        isCollection: i.mediatype === 'collection',
        bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : 0,
        size: bytes > 0 ? formatSize(bytes) : '–',
        added: i.createdAt.toISOString().slice(0, 10),
        note: notes.join(', '),
        ownerId: i.createdById,
        ownerName: i.createdBy?.name ?? '',
        ownerEmail: i.createdBy?.email ?? '',
        collections: i.metadata.filter((m) => m.key === 'collection').map((m) => m.value),
      };
    }),
  };
}

export interface Refusal {
  identifier: string;
  reason: string;
}

function refusals(v: unknown): Refusal[] {
  if (!Array.isArray(v)) return [];
  const out: Refusal[] = [];
  for (const r of v.slice(0, MAX_BULK_ITEMS)) {
    if (!r || typeof r !== 'object') continue;
    const { identifier, reason } = r as Record<string, unknown>;
    if (typeof identifier === 'string' && typeof reason === 'string') out.push({ identifier, reason: reason.slice(0, 400) });
  }
  return out;
}

/** What the browser sent → the chosen items, or a sentence saying what is wrong. */
export function checkSelection(raw: unknown): string | string[] {
  if (!Array.isArray(raw) || raw.length === 0) return 'Choose at least one item.';
  if (raw.length > MAX_BULK_ITEMS) return `Choose at most ${MAX_BULK_ITEMS} items at a time.`;
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== 'string' || !IdentifierSchema.safeParse(v).success) return 'One of the chosen items has no valid name.';
    out.push(v);
  }
  return [...new Set(out)];
}

type CallResult = { status: number; data: Record<string, unknown> };
const UNAVAILABLE = 'That could not be done just now. Please try again in a moment.';

/** One signed request to the items service. Never throws. */
export async function adminItemsCall(
  path: 'transfer' | 'collection' | 'delete' | 'rename-files',
  body: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env,
): Promise<CallResult> {
  const secret = env.IA_AUTH_SECRET;
  if (!secret || secret.length < 32) return { status: 503, data: { error: 'This is not set up on this archive.' } };
  const pathAndQuery = `/internal/admin-items/${path}`;
  try {
    const res = await fetchImpl(`${ITEMS_BASE}${pathAndQuery}`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        [INTERNAL_CALL_HEADER]: signInternalCall('admin-items', secret, Date.now(), internalCallBinding('POST', pathAndQuery, body)),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok) return { status: 200, data };
    // Sentences the service wrote for the person are passed on; anything else is not.
    const known = [400, 403, 404, 409, 451].includes(res.status) && typeof data.error === 'string';
    return known
      ? { status: res.status, data: { error: data.error, refused: refusals(data.refused) } }
      : { status: 502, data: { error: UNAVAILABLE } };
  } catch {
    return { status: 502, data: { error: UNAVAILABLE } };
  }
}

export type MoveAnswer =
  | { ok: true; moved: number; size: string; to: string }
  | { ok: false; error: string; refused: Refusal[] };

export async function moveItems(
  actorId: string,
  toUserId: string,
  items: Array<{ identifier: string; ownerId: string | null }>,
  call: typeof adminItemsCall = adminItemsCall,
): Promise<{ status: number; body: MoveAnswer }> {
  const { status, data } = await call('transfer', { actorId, toUserId, items });
  if (status !== 200) {
    return { status, body: { ok: false, error: String(data.error ?? UNAVAILABLE), refused: refusals(data.refused) } };
  }
  const to = (data.to ?? {}) as Record<string, unknown>;
  return {
    status: 200,
    body: {
      ok: true,
      moved: typeof data.moved === 'number' ? data.moved : 0,
      size: formatSize(typeof data.bytes === 'string' && /^\d{1,18}$/.test(data.bytes) ? Number(data.bytes) : 0),
      to: typeof to.email === 'string' ? to.email : '',
    },
  };
}

export type DeleteAnswer =
  | { ok: true; deleted: number; size: string }
  | { ok: false; error: string; refused: Refusal[] };

/** Delete items for good, as `actorId`. The items service decides whether they may. */
export async function deleteItems(
  actorId: string,
  identifiers: string[],
  call: typeof adminItemsCall = adminItemsCall,
): Promise<{ status: number; body: DeleteAnswer }> {
  const { status, data } = await call('delete', { actorId, identifiers });
  if (status !== 200) {
    return { status, body: { ok: false, error: String(data.error ?? UNAVAILABLE), refused: refusals(data.refused) } };
  }
  return {
    status: 200,
    body: {
      ok: true,
      deleted: typeof data.deleted === 'number' ? data.deleted : 0,
      size: formatSize(typeof data.bytes === 'string' && /^\d{1,18}$/.test(data.bytes) ? Number(data.bytes) : 0),
    },
  };
}

export type RenameAnswer = { ok: true; renamed: Array<{ from: string; to: string }> } | { ok: false; error: string };

/** Rename files of an item (a folder is part of the name), as `actorId`. The items service decides. */
export async function renameItemFiles(
  actorId: string,
  identifier: string,
  moves: Array<{ from: string; to: string }>,
  call: typeof adminItemsCall = adminItemsCall,
): Promise<{ status: number; body: RenameAnswer }> {
  const { status, data } = await call('rename-files', { actorId, identifier, moves });
  if (status !== 200) return { status, body: { ok: false, error: String(data.error ?? UNAVAILABLE) } };
  const renamed = (Array.isArray(data.renamed) ? data.renamed : []).flatMap((r) => {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    return typeof o.from === 'string' && typeof o.to === 'string' ? [{ from: o.from, to: o.to }] : [];
  });
  return { status: 200, body: { ok: true, renamed } };
}

export type CollectionAnswer =
  | { ok: true; changed: number; unchanged: number; refused: Refusal[]; title: string }
  | { ok: false; error: string };

export async function changeItemsCollection(
  actorId: string,
  collection: string,
  action: 'add' | 'remove',
  identifiers: string[],
  call: typeof adminItemsCall = adminItemsCall,
): Promise<{ status: number; body: CollectionAnswer }> {
  const { status, data } = await call('collection', { actorId, collection, action, identifiers });
  if (status !== 200) return { status, body: { ok: false, error: String(data.error ?? UNAVAILABLE) } };
  const c = (data.collection ?? {}) as Record<string, unknown>;
  return {
    status: 200,
    body: {
      ok: true,
      changed: typeof data.changed === 'number' ? data.changed : 0,
      unchanged: typeof data.unchanged === 'number' ? data.unchanged : 0,
      refused: refusals(data.refused),
      title: typeof c.title === 'string' && c.title ? c.title : collection,
    },
  };
}

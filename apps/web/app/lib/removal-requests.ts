/**
 * Requests from the public to stop showing saved web pages. SERVER ONLY (the checks are pure).
 *
 * A request never hides anything: it waits on the moderation page, where someone reads it and
 * either makes a rule (a separate, deliberate step) or declines it. Nothing in a request is
 * fetched, followed or shown to other visitors.
 *
 *   IA_REMOVAL_REQUESTS   on | off. Unset: on for a public archive, off for a self-hosted one
 *                         (where the people who could ask are the people running it).
 */
import { createHash, randomBytes } from 'node:crypto';
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';

type Env = Record<string, string | undefined>;

export function removalRequestsEnabled(env: Env = process.env): boolean {
  const v = (env.IA_REMOVAL_REQUESTS ?? '').trim().toLowerCase();
  if (v === 'on' || v === 'true' || v === '1') return true;
  if (v === 'off' || v === 'false' || v === '0') return false;
  return (env.IA_MODE ?? '').trim().toLowerCase() === 'public';
}

export const RELATIONS = [
  { key: 'owner', label: 'I own or run this site' },
  { key: 'about_me', label: 'The page shows personal information about me' },
  { key: 'other', label: 'Another reason' },
] as const;
export const EXTENTS = [
  { key: 'page', label: 'Only this address' },
  { key: 'site', label: 'The whole site' },
] as const;

/** Requests one visitor may send in 24 hours, and how many may wait unread in total. */
export const PER_VISITOR_PER_DAY = 3;
export const MAX_OPEN = 500;
/** Room kept beyond that for people signed in with a confirmed email address. */
export const MAX_OPEN_KNOWN = 2000;

export interface RemovalInput {
  address: string;
  extent: string;
  relation: string;
  reason: string;
  contact: string;
}

/** A sentence for the person when something is wrong, else the cleaned-up request. */
export function checkRemovalInput(raw: Record<string, unknown>): string | RemovalInput {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const address = text(raw.address);
  if (!address || address.length > 2000 || /\s/.test(address)) {
    return 'Enter the web address the request is about, e.g. example.com/page';
  }
  let host = '';
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `http://${address}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
    host = url.hostname;
  } catch {
    return 'Enter the web address the request is about, e.g. example.com/page';
  }
  if (!host.includes('.')) return 'Enter the web address the request is about, e.g. example.com/page';
  const extent = text(raw.extent) || 'page';
  if (!EXTENTS.some((e) => e.key === extent)) return 'Choose what the request covers.';
  const relation = text(raw.relation);
  if (!RELATIONS.some((r) => r.key === relation)) return 'Say how this concerns you.';
  const reason = text(raw.reason);
  if (reason.length < 10) return 'Please explain the request in a sentence or two.';
  if (reason.length > 2000) return 'The explanation is too long (2,000 characters at most).';
  const contact = text(raw.contact);
  if (contact && (contact.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact))) {
    return 'That email address does not look right. Leave it empty if you prefer not to give one.';
  }
  return { address, extent, relation, reason, contact };
}

/** Used when the archive has no secret configured: marks then reset at a restart. */
const fallbackSecret = randomBytes(32).toString('hex');

/** Where a request came from, as a fingerprint: enough to limit, useless to identify. */
export function visitorMark(visitorKey: string, secret: string = process.env.IA_AUTH_SECRET || fallbackSecret): string {
  return createHash('sha256').update(`removal\n${secret}\n${visitorKey}`).digest('hex').slice(0, 32);
}

export type SubmitResult = { ok: true } | { ok: false; error: string; status: number };

export async function submitRemovalRequest(
  input: RemovalInput,
  visitor: string,
  prisma: PrismaClient = getPrisma(),
  now: Date = new Date(),
  known = false,
): Promise<SubmitResult> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'web-removal-request'}, 0))`;
    const since = new Date(now.getTime() - 24 * 3_600_000);
    const mine = await tx.webRemovalRequest.count({ where: { visitor, createdAt: { gte: since } } });
    if (mine >= PER_VISITOR_PER_DAY) {
      return { ok: false, error: 'You have sent several requests today. Please try again tomorrow.', status: 429 };
    }
    if ((await tx.webRemovalRequest.count({ where: { status: 'open' } })) >= (known ? MAX_OPEN_KNOWN : MAX_OPEN)) {
      return { ok: false, error: 'Requests cannot be taken right now. Please try again in a few days.', status: 503 };
    }
    await tx.webRemovalRequest.create({
      data: {
        address: input.address,
        extent: input.extent,
        relation: input.relation,
        reason: input.reason,
        contact: input.contact || null,
        visitor,
      },
    });
    return { ok: true };
  });
}

export interface RemovalRow {
  id: string;
  address: string;
  extent: string;
  relation: string;
  reason: string;
  contact: string | null;
  created: string;
  status: string;
  note: string | null;
}

/** Decided requests (with the contact address in them) are deleted after this many days. */
export const KEEP_DECIDED_DAYS = 90;

export async function listRemovalRequests(
  prisma: PrismaClient = getPrisma(),
): Promise<{ open: RemovalRow[]; decided: RemovalRow[] }> {
  // Housekeeping rides along with a moderator looking at the list.
  await prisma.webRemovalRequest
    .deleteMany({
      where: { status: { not: 'open' }, decidedAt: { lt: new Date(Date.now() - KEEP_DECIDED_DAYS * 86_400_000) } },
    })
    .catch(() => undefined);
  const shape = (r: {
    id: string; address: string; extent: string; relation: string; reason: string;
    contact: string | null; createdAt: Date; status: string; note: string | null;
  }): RemovalRow => ({
    id: r.id, address: r.address, extent: r.extent, relation: r.relation, reason: r.reason,
    contact: r.contact, created: r.createdAt.toISOString(), status: r.status, note: r.note,
  });
  const [open, decided] = await Promise.all([
    prisma.webRemovalRequest.findMany({ where: { status: 'open' }, orderBy: { createdAt: 'asc' }, take: 200 }),
    prisma.webRemovalRequest.findMany({
      where: { status: { not: 'open' } }, orderBy: { decidedAt: 'desc' }, take: 30,
    }),
  ]);
  return { open: open.map(shape), decided: decided.map(shape) };
}

export async function decideRemovalRequest(
  id: string,
  decision: 'accepted' | 'declined',
  actorId: string,
  note: string,
  prisma: PrismaClient = getPrisma(),
): Promise<false | { address: string; contact: string | null }> {
  return prisma.$transaction(async (tx) => {
    const done = await tx.webRemovalRequest.updateMany({
      where: { id, status: 'open' },
      data: { status: decision, decidedBy: actorId, decidedAt: new Date(), note: note.slice(0, 500) || null },
    });
    if (done.count !== 1) return false;
    const row = await tx.webRemovalRequest.findUnique({ where: { id }, select: { address: true, contact: true } });
    await tx.auditLog.create({
      data: { actor: actorId, action: `web.removal.${decision}`, target: row?.address.slice(0, 300) ?? id, detail: { id } },
    });
    return { address: row?.address ?? '', contact: row?.contact ?? null };
  });
}

/** Decline everything that is waiting (after a flood). Returns how many. */
export async function declineAllOpen(actorId: string, prisma: PrismaClient = getPrisma()): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const done = await tx.webRemovalRequest.updateMany({
      where: { status: 'open' },
      data: { status: 'declined', decidedBy: actorId, decidedAt: new Date(), note: 'Declined together with all waiting requests.' },
    });
    if (done.count > 0) {
      await tx.auditLog.create({
        data: { actor: actorId, action: 'web.removal.declined_all', target: null, detail: { count: done.count } },
      });
    }
    return done.count;
  });
}

/** What the person who asked is told. Their own text is not repeated beyond the address. */
export function decisionMail(siteName: string, address: string, decision: 'accepted' | 'declined'): { subject: string; text: string } {
  const about = address.replace(/[\r\n]+/g, ' ').slice(0, 200);
  return {
    subject: `${siteName}: your removal request`,
    text:
      decision === 'accepted'
        ? `You asked ${siteName} to stop showing saved copies of:\n\n  ${about}\n\nYour request has been accepted.\n\nThis message was sent because this address was given with the request. Nothing else will be sent to it.\n`
        : `You asked ${siteName} to stop showing saved copies of:\n\n  ${about}\n\nYour request has been read and was not accepted.\n\nThis message was sent because this address was given with the request. Nothing else will be sent to it.\n`,
  };
}

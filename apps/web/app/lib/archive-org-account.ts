/**
 * A person's own archive.org upload keys, kept so this archive can send their items there.
 * SERVER ONLY. The secret is sealed with this archive's secret before it is stored and is never
 * shown again, logged, or sent anywhere but archive.org.
 */
import { getPrisma } from '@ia-foss/db';
import type { PrismaClient } from '@ia-foss/db';
import { INTERNAL_CALL_HEADER, internalCallBinding, sealSecret, signInternalCall } from '@ia-foss/core';
import { jsonResponse } from './same-origin';

const PURPOSE = 'archive-org-keys'; // must match apps/api/src/export/itemPushJobs.ts
const ITEMS_BASE = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');

/** Switch for the whole feature: IA_ARCHIVE_ORG_SEND=off hides it. On by default. */
export function sendingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return !['off', 'false', '0'].includes((env.IA_ARCHIVE_ORG_SEND ?? '').trim().toLowerCase());
}

export interface LinkedAccount {
  label: string | null;
  accessKeyEnd: string;
  since: string;
}

export async function linkedAccount(userId: string, prisma: PrismaClient = getPrisma()): Promise<LinkedAccount | null> {
  const row = await prisma.archiveOrgAccount.findUnique({ where: { userId } });
  if (!row) return null;
  return { label: row.label, accessKeyEnd: row.accessKey.slice(-4), since: row.createdAt.toISOString() };
}

export function checkKeyInput(raw: Record<string, unknown>): string | { access: string; secret: string } {
  const access = typeof raw.access === 'string' ? raw.access.trim() : '';
  const secret = typeof raw.secret === 'string' ? raw.secret.trim() : '';
  // archive.org's keys are short strings of letters and digits; anything else is a paste mistake.
  if (!/^[A-Za-z0-9]{8,64}$/.test(access)) return 'That access key does not look right. Copy it from archive.org/account/s3.php.';
  if (!/^[A-Za-z0-9]{8,64}$/.test(secret)) return 'That secret key does not look right. Copy it from archive.org/account/s3.php.';
  return { access, secret };
}

// Checking keys asks archive.org; one account may do that a few times, not endlessly.
const CHECKS = new Map<string, number[]>();
export function mayCheckKeys(userId: string, now = Date.now()): boolean {
  const recent = (CHECKS.get(userId) ?? []).filter((t) => now - t < 10 * 60_000);
  if (recent.length >= 5) {
    CHECKS.set(userId, recent);
    return false;
  }
  recent.push(now);
  CHECKS.set(userId, recent);
  if (CHECKS.size > 5000) for (const [k, v] of CHECKS) if (v.every((t) => now - t >= 10 * 60_000)) CHECKS.delete(k);
  return true;
}

/** Ask archive.org whose keys these are. 'refused' = it does not accept them; null = no answer. */
export async function whoHasKeys(access: string, secret: string): Promise<{ label: string } | 'refused' | null> {
  try {
    const res = await fetch('https://s3.us.archive.org/?check_auth=1', {
      headers: { authorization: `LOW ${access}:${secret}`, 'user-agent': 'ia-foss/0.1' },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401 || res.status === 403) return 'refused';
    if (!res.ok) return null;
    // a short answer is expected; do not read a long one
    if (Number(res.headers.get('content-length') ?? 0) > 20_000) return null;
    const text = (await res.text()).slice(0, 20_000);
    let j: Record<string, unknown> | null = null;
    try {
      j = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (!j || typeof j !== 'object') return null;
    if (j.error || j.authorized === false) return 'refused';
    const label = [j.screenname, j.username, j.itemname].find((v) => typeof v === 'string' && v) as string | undefined;
    return { label: (label ?? 'archive.org account').slice(0, 120) };
  } catch {
    return null;
  }
}

export async function saveKeys(
  userId: string,
  keys: { access: string; secret: string },
  label: string,
  prisma: PrismaClient = getPrisma(),
): Promise<void> {
  const secret = process.env.IA_AUTH_SECRET ?? '';
  const data = { accessKey: keys.access, secretSealed: sealSecret(keys.secret, secret, PURPOSE), label };
  await prisma.$transaction([
    prisma.archiveOrgAccount.upsert({ where: { userId }, create: { userId, ...data }, update: { ...data, createdAt: new Date() } }),
    prisma.auditLog.create({ data: { actor: userId, action: 'account.archive_org.link', target: userId, detail: {} } }),
  ]);
}

export async function forgetKeys(userId: string, prisma: PrismaClient = getPrisma()): Promise<void> {
  await prisma.$transaction([
    prisma.archiveOrgAccount.deleteMany({ where: { userId } }),
    // anything still waiting would fail without keys; stop it cleanly instead
    prisma.itemPushJob.updateMany({
      where: { requestedById: userId, status: 'queued' },
      data: { status: 'canceled', finishedAt: new Date(), note: 'Stopped: the archive.org keys were removed.' },
    }),
    prisma.auditLog.create({ data: { actor: userId, action: 'account.archive_org.unlink', target: userId, detail: {} } }),
  ]);
}

/** Call the items service's sending endpoints, signed for exactly this request. */
export async function pushCall(
  userId: string,
  path: string,
  init?: { method?: 'GET' | 'POST'; body?: Record<string, unknown>; query?: Record<string, string> },
): Promise<Response> {
  const secret = process.env.IA_AUTH_SECRET;
  if (!secret || secret.length < 32) return jsonResponse({ ok: false, error: 'Sending to archive.org is not set up on this archive.' }, 503);
  const method = init?.method ?? 'GET';
  const pathAndQuery =
    method === 'GET'
      ? `/internal/push-items/${path}?${new URLSearchParams({ userId, ...(init?.query ?? {}) })}`
      : `/internal/push-items/${path}`;
  const body = method === 'POST' ? { ...(init?.body ?? {}), userId } : undefined;
  try {
    const res = await fetch(`${ITEMS_BASE}${pathAndQuery}`, {
      method,
      cache: 'no-store',
      headers: {
        [INTERNAL_CALL_HEADER]: signInternalCall('push-items', secret, Date.now(), internalCallBinding(method, pathAndQuery, body)),
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const known = [400, 404, 409].includes(res.status) && typeof data.error === 'string';
      return jsonResponse({ ok: false, error: known ? data.error : 'Sending to archive.org is not available right now.' }, known ? res.status : 502);
    }
    return jsonResponse({ ok: true, ...data }, 200);
  } catch {
    return jsonResponse({ ok: false, error: 'Sending to archive.org is not available right now. Please try again in a moment.' }, 502);
  }
}

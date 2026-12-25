/**
 * Save Page Now jobs, as the web app sees them. SERVER ONLY.
 *
 * The WEB engine runs the saves (services/web/ia_foss_web/savejobs.py); this file is everything
 * the app's own routes need around it: which options this archive can offer to this person, the
 * links that let a visitor without an account come back to their own save, who may look at a save,
 * and what of a save is shown to a browser (never the account id or anything about mail).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mailConfigured } from './mail';

const WEB_BASE = process.env.IA_WEB_BASE_URL ?? 'http://127.0.0.1:8081';

/** What the engine can do for a save right now. */
export interface EngineOptions {
  outlinks: boolean;
  outlinksMax: number;
  screenshot: boolean;
  adBlocker: boolean;
  waczDays: number;
}

const NOTHING: EngineOptions = { outlinks: false, outlinksMax: 0, screenshot: false, adBlocker: false, waczDays: 0 };
let known: { at: number; value: EngineOptions } | null = null;

/** Asked of the engine at most every 15 seconds; an engine that does not answer offers nothing extra. */
export async function engineOptions(now = Date.now()): Promise<EngineOptions> {
  if (known && now - known.at < 15_000) return known.value;
  let value = NOTHING;
  try {
    const res = await fetch(`${WEB_BASE}/internal/save/options`, { cache: 'no-store', signal: AbortSignal.timeout(6000) });
    if (res.ok) {
      const d = (await res.json()) as Record<string, unknown>;
      value = {
        outlinks: d.outlinks === true,
        outlinksMax: typeof d.outlinks_max === 'number' ? d.outlinks_max : 0,
        screenshot: d.screenshot === true,
        adBlocker: d.ad_blocker === true,
        waczDays: typeof d.wacz_days === 'number' ? d.wacz_days : 0,
      };
    }
  } catch {
    /* not answering: offer the plain save only */
  }
  known = { at: now, value };
  return value;
}

/** Which boxes the panel shows to this person. */
export interface SaveChoices {
  outlinks: boolean;
  outlinksMax: number;
  screenshot: boolean;
  adBlocker: boolean;
  /** "Save also in my web archive": people with an account. */
  keep: boolean;
  /** The two email options: mail is set up here AND this account's own address is confirmed. */
  mail: boolean;
  /** For someone not signed in: the options this archive would offer them if they were. */
  withAccount: string[];
}

export function choicesFor(engine: EngineOptions, who: { signedIn: boolean; emailVerified: boolean }): SaveChoices {
  // As on archive.org, someone who is not signed in gets a plain save (with "Save error pages");
  // everything that costs more, or belongs to an account, needs one.
  const mail = mailConfigured();
  return {
    outlinks: who.signedIn && engine.outlinks,
    outlinksMax: engine.outlinksMax,
    screenshot: who.signedIn && engine.screenshot,
    adBlocker: who.signedIn && engine.screenshot && engine.adBlocker,
    keep: who.signedIn,
    mail: who.signedIn && who.emailVerified && mail,
    withAccount: who.signedIn
      ? []
      : [
          ...(engine.outlinks ? ['Save outlinks'] : []),
          ...(engine.screenshot ? ['Save screenshot'] : []),
          'Save also in my web archive',
          ...(mail ? ['Email me the results', 'Email me a WACZ file with the results'] : []),
        ],
  };
}

// ---- signed links -------------------------------------------------------------------------------

/** For signing when the archive has no usable secret: links then stop working at a restart. */
const fallbackSecret = randomBytes(32).toString('hex');

function secret(): string {
  const s = process.env.IA_AUTH_SECRET;
  return s && s.length >= 32 ? s : fallbackSecret;
}

export type SaveScope = 'save-job' | 'save-wacz';

function sign(scope: SaveScope, jobId: string, exp: number): string {
  return createHmac('sha256', secret()).update(`${scope}\n${jobId}\n${exp}`).digest('base64url');
}

/**
 * A link token for ONE save and ONE purpose (`scope`), good until `exp` (seconds since 1970).
 * A token for looking at a save cannot download it, and the other way round.
 */
export function signSaveToken(scope: SaveScope, jobId: string, ttlSeconds: number, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + Math.max(1, Math.floor(ttlSeconds));
  return `${exp}.${sign(scope, jobId, exp)}`;
}

export function verifySaveToken(scope: SaveScope, jobId: string, token: string | null | undefined, now = Date.now()): boolean {
  if (!token || token.length > 200) return false;
  const [expRaw, mac, ...rest] = token.split('.');
  if (!expRaw || !mac || rest.length || !/^\d{1,12}$/.test(expRaw)) return false;
  const exp = Number(expRaw);
  if (exp * 1000 < now) return false;
  const want = Buffer.from(sign(scope, jobId, exp));
  const got = Buffer.from(mac);
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * A fingerprint of a mail address that only this archive can make. The engine keeps it with a
 * save that asked for mail, so that the mail goes out only if the account still has the SAME
 * confirmed address when the save finishes. The address itself never leaves the accounts table.
 */
export function mailFingerprint(email: string): string {
  // Same secret as the signed links: without a configured one, a per-process random secret, so a
  // restart only means a pending save's mail is not sent, never a fingerprint anyone can recompute.
  return createHmac('sha256', secret())
    .update(`save-mail\n${email.trim().toLowerCase()}`)
    .digest('hex');
}

// ---- a save, as the engine reports it -------------------------------------------------------------

export interface EnginePage {
  url: string;
  state: 'waiting' | 'saved' | 'skipped';
  reason?: string | null;
  timestamp?: string;
  status?: number;
  final_url?: string;
  resources?: number;
  failed?: number;
  bytes?: number;
  notes?: string[];
  title?: string;
  screenshot?: boolean;
}

export interface EngineJob {
  id: string;
  actor: string | null;
  url: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  created: string;
  updated: string;
  finished: string | null;
  options: Record<string, boolean>;
  pages: EnginePage[];
  counts: { total: number; saved: number; skipped: number; waiting: number };
  error: string | null;
  notes: string[];
  waiting_until: string | null;
  mail: { state: string; note: string | null } | null;
  mail_to: string | null;
  wacz_until: string | null;
  lease?: string;
}

export const JOB_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** An account was deleted: its "My web archive" list goes with it (the captures stay). */
export async function forgetSavedPages(userId: string): Promise<void> {
  const res = await fetch(`${WEB_BASE}/internal/save/mine?actor=${encodeURIComponent(userId)}`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`the saved-pages list could not be cleared (${res.status})`);
}

export async function engineJob(id: string): Promise<EngineJob | null> {
  if (!JOB_ID.test(id)) return null;
  try {
    const res = await fetch(`${WEB_BASE}/internal/save/jobs/${id}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    return ((await res.json()) as { job: EngineJob }).job;
  } catch {
    return null;
  }
}

/**
 * May this caller see (and stop, and download) this save? The account that made it, always. A
 * visitor without an account: only with the link token they were given when they made it.
 * `actor` is the caller's own name as `/api/save` computes it; a signed-in person is never let in
 * by a token alone, so a link passed on does not open someone's save to another account.
 */
export function mayOpen(
  job: Pick<EngineJob, 'id' | 'actor'>,
  caller: { userId: string | null },
  scope: SaveScope,
  token: string | null | undefined,
): boolean {
  const ownedByAccount = !!job.actor && !job.actor.startsWith('visitor:');
  if (ownedByAccount) return caller.userId !== null && caller.userId === job.actor;
  return verifySaveToken(scope, job.id, token);
}

export interface JobView {
  id: string;
  url: string;
  status: EngineJob['status'];
  created: string;
  finished: string | null;
  options: Record<string, boolean>;
  pages: EnginePage[];
  counts: EngineJob['counts'];
  error: string | null;
  notes: string[];
  waitingUntil: string | null;
  mail: { state: string; note: string | null } | null;
  /** Where to download the packaged copy, and until when; null when there is none. */
  wacz: { href: string; until: string } | null;
}

/** What a browser is shown of a save: nothing about who made it or where mail goes. */
export function jobView(job: EngineJob, waczToken?: string | null): JobView {
  const wacz = job.wacz_until
    ? {
        href: `/api/save/${job.id}/wacz${waczToken ? `?t=${encodeURIComponent(waczToken)}` : ''}`,
        until: job.wacz_until,
      }
    : null;
  return {
    id: job.id,
    url: job.url,
    status: job.status,
    created: job.created,
    finished: job.finished,
    options: job.options,
    pages: job.pages,
    counts: job.counts,
    error: job.error,
    notes: job.notes ?? [],
    waitingUntil: job.waiting_until,
    mail: job.mail,
    wacz,
  };
}

// ---- "My web archive" ------------------------------------------------------------------------------

/** One entry of a person's own list of pages they saved. */
export interface SavedEntry {
  id: string;
  url: string;
  timestamp: string;
  title: string | null;
  saved: string;
  screenshot: boolean;
}

/**
 * A page of `userId`'s own list, newest first; `before` is the `next` of the page before. The
 * caller passes the SIGNED-IN account's id and nothing else: the list is private to its owner.
 * `null` when the web archive is not answering.
 */
export async function savedPages(
  userId: string,
  before?: string | null,
  limit = 50,
): Promise<{ pages: SavedEntry[]; next: string | null } | null> {
  const q = new URLSearchParams({ actor: userId, limit: String(limit) });
  if (before && JOB_ID.test(before)) q.set('before', before);
  try {
    const res = await fetch(`${WEB_BASE}/internal/save/mine?${q}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const d = (await res.json()) as { pages?: SavedEntry[]; next?: string | null };
    return { pages: Array.isArray(d.pages) ? d.pages : [], next: typeof d.next === 'string' ? d.next : null };
  } catch {
    return null;
  }
}

/** Guests come back to their save with tokens; these are how long each is good for. */
export const GUEST_TOKEN_SECONDS = 24 * 60 * 60;

export { WEB_BASE as SAVE_ENGINE_BASE };

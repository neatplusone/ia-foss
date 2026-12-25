/**
 * Save Page Now — `POST /api/save`, SAME-ORIGIN, SERVER-SIDE ONLY.
 *
 * Body `{ url, saveErrors?, outlinks?, screenshot?, disableAdBlocker?, keep?, mail?, mailWacz? }`.
 * Queues a save in the WEB engine and answers with the job; the panel then asks `/api/save/{id}`
 * how it is going. Who may save at all is the archive's own choice (`IA_SAVE_ACCESS`,
 * lib/save-limit.ts): anyone by default, or members only, or staff only. Because a save makes this
 * server request an address the caller chose, everyone but staff is paced and has a daily
 * allowance — a visitor without an account by their address — and the engine confines every
 * outbound request to public addresses and bounds its size and time.
 *
 * The extra options never widen any of that. Each is passed on only if this archive offers it to
 * this caller (lib/save-jobs.ts `choicesFor`): what a browser sends is a wish, not a permission.
 * The pace and the allowance are handed to the engine, which applies them to EVERY page it
 * fetches for the save: a page that the saved page links to costs the same as a click.
 */
import { getPrisma } from '@ia-foss/db';
import { saveRule, visitorKey } from '../../lib/save-limit';
import { currentVisitor } from '../../lib/items-fetch';
import { isSameOrigin, jsonResponse } from '../../lib/same-origin';
import { getPrincipal } from '../../lib/roles';
import {
  GUEST_TOKEN_SECONDS,
  SAVE_ENGINE_BASE,
  choicesFor,
  engineOptions,
  jobView,
  mailFingerprint,
  signSaveToken,
  type EngineJob,
} from '../../lib/save-jobs';
import { startSaveMailer } from '../../lib/save-mailer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Per-account pace: at most SAVES_PER_WINDOW saves in WINDOW_MS (kept in this process's memory,
 *  so it is per app instance). Moderators and admins are not limited. The engine holds every page
 *  it fetches to the same numbers, from its own record, whichever app instance asked. */
const SAVES_PER_WINDOW = 10;
const WINDOW_MS = 10 * 60_000;
const recent = new Map<string, number[]>();

function overPace(userId: string, now = Date.now()): boolean {
  const times = (recent.get(userId) ?? []).filter((t) => now - t < WINDOW_MS);
  if (times.length >= SAVES_PER_WINDOW) {
    recent.set(userId, times);
    return true;
  }
  times.push(now);
  recent.set(userId, times);
  if (recent.size > 5000) for (const [k, v] of recent) if (!v.some((t) => now - t < WINDOW_MS)) recent.delete(k);
  return false;
}

const PASSED_ON = [400, 403, 409, 413, 429, 451, 502, 503, 504, 507];

/** One page, saved while the request waits: what the web archive offered before it had a queue. */
async function saveDirectly(url: string, actor: string, saveErrors: boolean, dailyLimit: number): Promise<Response> {
  const res = await fetch(`${SAVE_ENGINE_BASE}/internal/save`, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, save_errors: saveErrors, actor, ...(dailyLimit > 0 ? { daily_limit: dailyLimit } : {}) }),
    signal: AbortSignal.timeout(120_000),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    const error = typeof data.error === 'string' ? data.error : 'The page could not be saved.';
    return jsonResponse({ ok: false, error }, PASSED_ON.includes(res.status) ? res.status : 502);
  }
  const now = new Date().toISOString();
  const page = { ...data, url: typeof data.url === 'string' ? data.url : url, state: 'saved' as const };
  return jsonResponse(
    {
      ok: true,
      job: {
        id: 'direct',
        url,
        status: 'done',
        created: now,
        finished: now,
        options: {},
        pages: [page],
        counts: { total: 1, saved: 1, skipped: 0, waiting: 0 },
        error: null,
        notes: [],
        waitingUntil: null,
        mail: null,
        wacz: null,
      },
    },
    200,
  );
}

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  startSaveMailer();
  const principal = await getPrincipal();
  const rule = saveRule(principal?.role ?? null);
  if (!rule.allowed) return jsonResponse({ ok: false, error: rule.reason }, 403);
  // Who this is, for the pace, the allowance and the record: the account, or for a visitor
  // without one, the address they come from.
  const actor = principal ? principal.userId : visitorKey(await currentVisitor());
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  const url = typeof body.url === 'string' ? body.url.trim() : '';
  if (!url || url.length > 2000) {
    return jsonResponse({ ok: false, error: 'Enter a web address, e.g. https://example.com/' }, 400);
  }
  if (rule.paced && overPace(actor)) {
    return jsonResponse(
      { ok: false, error: 'You have saved many pages in the last few minutes. Try again shortly.' },
      429,
    );
  }

  // The account's own address, read here and now: mail only ever goes there, and only if it is
  // confirmed. Nothing a browser sends can name another address.
  const account = principal
    ? await getPrisma().user.findUnique({
        where: { id: principal.userId },
        select: { email: true, emailVerified: true },
      })
    : null;
  const offered = choicesFor(await engineOptions(), {
    signedIn: principal !== null,
    emailVerified: account?.emailVerified === true,
  });
  const mail = offered.mail && body.mail === true;
  const mailWacz = offered.mail && body.mailWacz === true;

  try {
    const res = await fetch(`${SAVE_ENGINE_BASE}/internal/save/jobs`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      // `actor` is recorded with the request, so staff can see who saved what.
      body: JSON.stringify({
        url,
        actor,
        save_errors: body.saveErrors !== false,
        outlinks: offered.outlinks && body.outlinks === true,
        screenshot: offered.screenshot && body.screenshot === true,
        block_ads: !(offered.adBlocker && body.disableAdBlocker === true),
        keep: offered.keep && body.keep === true,
        mail,
        mail_wacz: mailWacz,
        ...((mail || mailWacz) && account ? { mail_to: mailFingerprint(account.email) } : {}),
        ...(rule.dailyLimit > 0 ? { daily_limit: rule.dailyLimit } : {}),
        ...(rule.paced ? { pace: { count: SAVES_PER_WINDOW, seconds: WINDOW_MS / 1000 } } : {}),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    // A web archive that has not been updated yet does not know about queued saves: save the one
    // page the way it does (no extra options), so saving keeps working while the two are updated.
    if (res.status === 404 || res.status === 405) return await saveDirectly(url, actor, body.saveErrors !== false, rule.dailyLimit);
    const data = (await res.json()) as { job?: EngineJob; error?: unknown };
    if (!res.ok || !data.job) {
      const error = typeof data.error === 'string' ? data.error : 'The page could not be saved.';
      return jsonResponse({ ok: false, error }, PASSED_ON.includes(res.status) ? res.status : 502);
    }
    // A visitor without an account has nothing to sign in with: these two links are how they
    // (and only they) come back to this save. An account needs none; it is checked by sign-in.
    const guest = principal === null;
    return jsonResponse(
      {
        ok: true,
        job: jobView(data.job, guest ? signSaveToken('save-wacz', data.job.id, GUEST_TOKEN_SECONDS) : null),
        ...(guest ? { token: signSaveToken('save-job', data.job.id, GUEST_TOKEN_SECONDS) } : {}),
      },
      201,
    );
  } catch {
    return jsonResponse({ ok: false, error: 'The web archive is not answering right now. Please try again in a moment.' }, 502);
  }
}

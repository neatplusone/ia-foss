/**
 * One save: `GET /api/save/{id}` says how it is going, `DELETE` stops it.
 *
 * Only the person who made it gets an answer: the account that made it (checked by sign-in), or,
 * for a visitor without an account, whoever holds the link token handed out when it was made
 * (`?t=`). Everyone else gets the same "not found" as for a save that does not exist.
 */
import { getSession } from '../../../lib/session';
import { isSameOrigin } from '../../../lib/same-origin';
import {
  GUEST_TOKEN_SECONDS,
  SAVE_ENGINE_BASE,
  engineJob,
  jobView,
  mayOpen,
  signSaveToken,
  type EngineJob,
} from '../../../lib/save-jobs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function answer(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

const NOT_FOUND = { ok: false, error: 'This save was not found.' };

async function opened(req: Request, id: string): Promise<{ job: EngineJob; guest: boolean } | null> {
  const session = await getSession().catch(() => null);
  const job = await engineJob(id);
  const token = new URL(req.url).searchParams.get('t');
  if (!job || !mayOpen(job, { userId: session?.user?.id ?? null }, 'save-job', token)) return null;
  return { job, guest: !job.actor || job.actor.startsWith('visitor:') };
}

function view(job: EngineJob, guest: boolean) {
  return jobView(job, guest ? signSaveToken('save-wacz', job.id, GUEST_TOKEN_SECONDS) : null);
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const found = await opened(req, (await ctx.params).id);
  if (!found) return answer(NOT_FOUND, 404);
  return answer({ ok: true, job: view(found.job, found.guest) }, 200);
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  if (!isSameOrigin(req)) return answer({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  const found = await opened(req, (await ctx.params).id);
  if (!found) return answer(NOT_FOUND, 404);
  try {
    const res = await fetch(`${SAVE_ENGINE_BASE}/internal/save/jobs/${found.job.id}/cancel`, {
      method: 'POST',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json()) as { job?: EngineJob };
    if (!res.ok || !data.job) return answer({ ok: false, error: 'The save could not be stopped.' }, 502);
    return answer({ ok: true, job: view(data.job, found.guest) }, 200);
  } catch {
    return answer({ ok: false, error: 'The web archive is not answering right now. Please try again in a moment.' }, 502);
  }
}

/** Server-side calls to the WEB engine's INTERNAL backfill endpoints. SERVER ONLY. Every caller
 *  must have passed the same-origin check and `requireRole(IMPORT_ROLES)` first — the engine
 *  itself does not authenticate (it is not reachable from the public edge). */
import { jsonResponse } from './same-origin';

const WEB_BASE = process.env.IA_WEB_BASE_URL ?? 'http://127.0.0.1:8081';

/** Forward to the engine and relay its JSON answer under `{ ok, … }`. */
export async function engineBackfill(
  path: string,
  init?: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number },
): Promise<Response> {
  try {
    const res = await fetch(`${WEB_BASE}/internal/backfill/${path}`, {
      method: init?.method ?? 'GET',
      cache: 'no-store',
      headers: init?.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init?.timeoutMs ?? 20_000),
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const error = typeof data.error === 'string' ? data.error : 'The request failed.';
      const status = [400, 404, 409, 429].includes(res.status) ? res.status : 502;
      return jsonResponse({ ok: false, error }, status);
    }
    return jsonResponse({ ok: true, ...data }, 200);
  } catch {
    return jsonResponse({ ok: false, error: 'The web archive is not answering right now. Please try again in a moment.' }, 502);
  }
}

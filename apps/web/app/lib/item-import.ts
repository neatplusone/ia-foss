/**
 * Importing archive.org items — the web app's side. SERVER ONLY.
 *
 * The items service does the copying; it accepts these calls only with a short-lived signature
 * made with the secret both sides share. Every caller here has ALREADY passed the same-origin
 * check and `requireImporter()` — this module adds who is asking and whether they are staff.
 */
import { INTERNAL_CALL_HEADER, internalCallBinding, isAdminRole, signInternalCall } from '@ia-foss/core';
import { jsonResponse } from './same-origin';
import type { Principal } from './roles';

const ITEMS_BASE = (process.env.IA_API_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');

/**
 * What someone typed → an archive.org item name, or null. Accepts the bare name and the usual
 * links (archive.org/details/NAME, /download/NAME/…, /metadata/NAME).
 */
export function itemNameFrom(input: string): string | null {
  const raw = input.trim();
  if (!raw || raw.length > 500) return null;
  const link = /^(?:https?:\/\/)?(?:www\.)?archive\.org\/(?:details|download|metadata|embed|compress)\/([^/?#\s]+)/i.exec(raw);
  let name = link ? link[1]! : raw;
  try {
    name = decodeURIComponent(name);
  } catch {
    return null;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) ? name : null;
}

export async function itemImportCall(
  principal: Principal,
  path: string,
  init?: { method?: 'GET' | 'POST'; body?: Record<string, unknown>; timeoutMs?: number },
): Promise<Response> {
  const secret = process.env.IA_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    return jsonResponse({ ok: false, error: 'Importing items is not set up on this archive.' }, 503);
  }
  const staff = isAdminRole(principal.role);
  const method = init?.method ?? 'GET';
  const pathAndQuery =
    method === 'GET'
      ? `/internal/import-items/${path}?${new URLSearchParams({ userId: principal.userId, ...(staff ? { all: '1' } : {}) })}`
      : `/internal/import-items/${path}`;
  const body = method === 'POST' ? { ...(init?.body ?? {}), userId: principal.userId, staff } : undefined;
  try {
    const res = await fetch(`${ITEMS_BASE}${pathAndQuery}`, {
      method,
      cache: 'no-store',
      headers: {
        // signed for exactly this request: who is asking and what for cannot be swapped
        [INTERNAL_CALL_HEADER]: signInternalCall(
          'import-items', secret, Date.now(), internalCallBinding(method, pathAndQuery, body),
        ),
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(init?.timeoutMs ?? 30_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const known = [400, 404, 409].includes(res.status) && typeof data.error === 'string';
      return jsonResponse(
        { ok: false, error: known ? data.error : 'Importing items is not available right now.' },
        known ? res.status : 502,
      );
    }
    return jsonResponse({ ok: true, ...data, me: principal.userId }, 200);
  } catch {
    return jsonResponse({ ok: false, error: 'Importing items is not available right now. Please try again in a moment.' }, 502);
  }
}

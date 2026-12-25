/**
 * Move items to another account — `POST /api/admin/items/transfer`, SAME-ORIGIN, owners and
 * administrators only. Body: `{ toUserId, items: [{ identifier, ownerId }] }`, where `ownerId` is
 * the account each item belonged to when the page was loaded (null for none).
 * Answers `{ ok, moved, size, to }`, or `{ ok: false, error, refused: [{ identifier, reason }] }`:
 * a move is all or nothing, so on a refusal nothing was moved.
 */
import { isSameOrigin, jsonResponse } from '../../../../lib/same-origin';
import { ADMIN_ROLES, requireRole } from '../../../../lib/roles';
import { checkSelection, moveItems } from '../../../../lib/admin-items';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!isSameOrigin(req)) {
    return jsonResponse({ ok: false, error: 'Cross-origin request blocked.' }, 403);
  }
  const principal = await requireRole(ADMIN_ROLES);
  if (!principal) {
    return jsonResponse({ ok: false, error: 'Only administrators and owners can move items to another account.' }, 403);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = (await req.json()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: 'Expected a JSON body.' }, 400);
  }
  if (typeof body.toUserId !== 'string' || !body.toUserId || body.toUserId.length > 64) {
    return jsonResponse({ ok: false, error: 'Choose the account to move the items to.' }, 400);
  }
  const raw = Array.isArray(body.items) ? (body.items as unknown[]) : [];
  const owners = new Map<string, string | null>();
  for (const r of raw) {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    if (typeof o.identifier !== 'string') continue;
    owners.set(o.identifier, typeof o.ownerId === 'string' && o.ownerId && o.ownerId.length <= 64 ? o.ownerId : null);
  }
  const chosen = checkSelection(raw.map((r) => (r && typeof r === 'object' ? (r as Record<string, unknown>).identifier : null)));
  if (typeof chosen === 'string') return jsonResponse({ ok: false, error: chosen }, 400);
  const result = await moveItems(
    principal.userId,
    body.toUserId,
    chosen.map((identifier) => ({ identifier, ownerId: owners.get(identifier) ?? null })),
  );
  return jsonResponse(result.body, result.status);
}

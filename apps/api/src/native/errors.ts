import type { FastifyReply } from 'fastify';

/**
 * Native IA-API error serialization (CONTRACT §1, §7; matrix §7).
 *
 * On the IA-compat native JSON surface (`/metadata`, tasks, scrape, advancedsearch,
 * xauthn, check_*), IA's own errors are a JSON body with a **bare `error` string**
 * (usually alongside `success:false`) — NOT the IA-FOSS `{error:{code,message}}` envelope
 * that `server.ts`'s default handler emits for our *own* native APIs. The client reads a
 * bare `error`/`success` (catalog.py:176, search.py:178/287, config.py:59-71,
 * api.py:645-646, account.py:130-131), so the compat surface must speak IA's bare form.
 */

export interface BareError {
  success: false;
  error: string;
}

export function bareJsonError(message: string): BareError {
  return { success: false, error: message };
}

/** Send a native IA-compat error: bare `error` field + the given HTTP status. */
export function sendBareError(reply: FastifyReply, httpStatus: number, message: string): FastifyReply {
  return reply.status(httpStatus).send(bareJsonError(message));
}

/**
 * Short, non-leaking legal notice for a DARKENED item (moderation 451). Carries a bare `error`
 * string (so the `ia` client, which reads a bare `error`, degrades cleanly) plus a machine-readable
 * `reason` the web layer keys on to render its "removed for legal reasons" tombstone. Deliberately
 * discloses NO item metadata/files — only that the item is legally unavailable.
 */
export const LEGAL_UNAVAILABLE_MESSAGE =
  'This item is no longer available. It has been removed for legal reasons (HTTP 451).';

/**
 * Send `451 Unavailable For Legal Reasons` on a native JSON surface (/metadata, /download,
 * /compress) for a darkened item. The item EXISTS (so not 404) but is legally unavailable (so not
 * 403); a clean tombstone, never the item's content.
 */
export function sendLegalUnavailable(reply: FastifyReply): FastifyReply {
  return reply.status(451).send({
    success: false,
    error: LEGAL_UNAVAILABLE_MESSAGE,
    reason: 'removed_for_legal_reasons',
  });
}

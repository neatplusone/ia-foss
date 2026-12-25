import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppDeps } from '../deps.js';
import { parseLowAuthorization, type VerifiedKeypair } from '../ias3/auth.js';
import { sendBareError } from './errors.js';

/**
 * Resolve the FULL verified principal (userId + role) on a NATIVE read route — `/download`,
 * `GET /metadata`, `/compress` (matrix §3.1/§4). Authentication is OPTIONAL on these surfaces (the
 * `ia` client attaches `LOW` only when it has keys); the resolved principal feeds `canReadItem`
 * (slice e), so owner/role-scoped private reads and unlisted-by-link reads work without a boolean
 * "any valid key" shortcut.
 *
 * Behaviour (matches the pre-slice-e download/metadata handlers exactly, now returning the real
 * principal instead of a bare boolean):
 *   - No `Authorization` header → anonymous: `{ principal: null }`.
 *   - A header that does NOT parse as `LOW {access}:{secret}` → treated as anonymous (parity with
 *     the old handlers, which only rejected a PARSED-but-invalid credential).
 *   - A parsed credential that fails verification (unknown/bad-secret/revoked) → the native bare
 *     `error` 403 is SENT on `reply` and `{ authSent: true }` is returned; the caller must return
 *     immediately without serving.
 *   - A valid credential → `{ principal }` with the verified keypair (userId + role).
 *
 * Email-verified gating is NOT applied to reads (parity with ias3 `optionalVerifiedAuth`, which
 * gates only writes via `requireVerifiedAuth`): a read is never blocked on an unverified email.
 */
export type NativeAuthResult =
  | { authSent: true; principal?: undefined }
  | { authSent?: false; principal: VerifiedKeypair | null };

export async function resolveOptionalNativeAuth(
  req: FastifyRequest,
  reply: FastifyReply,
  deps: AppDeps,
): Promise<NativeAuthResult> {
  const header = req.headers['authorization'];
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return { principal: null };

  const creds = parseLowAuthorization(raw);
  // A malformed Authorization header reads anonymously (the old handlers ignored an unparseable
  // header and only rejected a well-formed-but-invalid credential).
  if (!creds) return { principal: null };

  const result = await deps.keypairVerifier.verify(creds.accessKey, creds.secretKey);
  if (!result.ok) {
    sendBareError(reply, 403, 'authentication failed');
    return { authSent: true };
  }
  return { principal: result.keypair };
}

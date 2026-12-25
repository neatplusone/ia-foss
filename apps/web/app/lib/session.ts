/**
 * Server-side session + policy helpers (Phase 6, slice b).
 *
 * SERVER ONLY. `getSession()` reads the Better-Auth session for a server component / route
 * handler from the request cookies. The feature helpers expose the registration policy the UI
 * and the auth server gate on.
 *
 * Registration policy mirrors @ia-foss/core `defaultFeatures(mode)`: `IA_MODE=public` opens
 * self-registration, `self-host` (the default) keeps it closed. We read IA_MODE directly rather
 * than importing the full core config loader, which requires the complete engine env
 * (DATABASE_URL, REDIS_URL, S3_*, …) the web shell does not have.
 *
 * Imports note: the heavy `auth` instance (Prisma + Better-Auth) and `next/headers` are pulled in
 * LAZILY inside `getSession()` only. The top level carries a type-only import, so `auth.ts` can
 * import the policy helpers below without a circular value import, and these pure helpers stay
 * importable (e.g. from tests) without constructing the Prisma client.
 */
import type { Auth } from './auth';

export interface AppFeatures {
  /** Open self-registration. true in public mode, false in self-host. */
  openRegistration: boolean;
}

function resolveMode(env: Record<string, string | undefined>): 'self-host' | 'public' {
  return env.IA_MODE === 'public' ? 'public' : 'self-host';
}

/** Feature flags the web shell needs. `env` is injectable for tests; defaults to process.env. */
export function getFeatures(env: Record<string, string | undefined> = process.env): AppFeatures {
  return { openRegistration: resolveMode(env) === 'public' };
}

/** Whether open signup is allowed on this instance (public mode). */
export function isOpenRegistration(env: Record<string, string | undefined> = process.env): boolean {
  return getFeatures(env).openRegistration;
}

export type AppSession = Awaited<ReturnType<Auth['api']['getSession']>>;

/**
 * The current session for a server component / route handler, or null when signed out.
 * Returns `{ user, session }` on success. Reads the request's cookies via `next/headers`.
 */
export async function getSession(): Promise<AppSession> {
  const [{ auth }, { headers }] = await Promise.all([import('./auth'), import('next/headers')]);
  // Next 15+'s `headers()` is async and returns a ReadonlyHeaders; Better-Auth only reads from it
  // (the cookie header), so the cast to the mutable Headers type its API expects is safe at runtime.
  const requestHeaders = (await headers()) as unknown as Headers;
  return auth.api.getSession({ headers: requestHeaders });
}

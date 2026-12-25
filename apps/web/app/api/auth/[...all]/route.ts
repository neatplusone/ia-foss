/**
 * Better-Auth catch-all route handler (Phase 6, slice b). Mounts the whole auth API under
 * /api/auth/* ON THE APP ORIGIN — sign-up, sign-in, sign-out, email verification, get-session,
 * and (dormant until its migration lands) the JWT/JWKS endpoints. Keeping the handler in the Next
 * app is what pins the session cookie to APP_ORIGIN so it never reaches the ias3/replay/download
 * origins (CONTRACT §5).
 *
 * Node runtime (Prisma + nodemailer need it) and never cached.
 */
import { toNextJsHandler } from 'better-auth/next-js';
import { auth } from '../../../lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const { GET, POST } = toNextJsHandler(auth);

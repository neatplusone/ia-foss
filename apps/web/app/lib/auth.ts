/**
 * Server-side Better-Auth instance (Phase 6, slice b — session subsystem).
 *
 * SERVER ONLY. This module constructs the Prisma-backed Better-Auth server and the
 * email+password provider. It must never be imported into a client component — it pulls
 * in the Prisma client, nodemailer, and the auth secret. Client code uses `auth-client.ts`.
 *
 * Why Better-Auth runs HERE (the Next app), not in the Fastify ITEMS engine: the session
 * cookie must live host-only on APP_ORIGIN and must never be sent to the ias3 / replay /
 * download origins (CONTRACT §5, D29). Mounting the auth handler in the Next app-router
 * (`app/api/auth/[...all]/route.ts`) keeps the cookie entirely within APP_ORIGIN. Better-Auth's
 * default cookie is already host-only (no `Domain=` attribute — `crossSubDomainCookies` is left
 * DISABLED on purpose), `HttpOnly`, `SameSite=Lax`, and `Secure` whenever `baseURL` is https.
 * That default is exactly the CONTRACT §5 isolation posture, so we do not widen it.
 *
 * The models (`auth.user/session/account/verification`) already exist and are migrated
 * (`packages/db/prisma/schema.prisma`); their field names are the ones the Better-Auth Prisma
 * adapter expects, so no schema change is needed for core auth.
 */
import { authCookieOptions } from './auth-cookies';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { nextCookies } from 'better-auth/next-js';
import { jwt } from 'better-auth/plugins/jwt';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import nodemailer from 'nodemailer';
import { getPrisma } from '@ia-foss/db';
import { isOpenRegistration } from './session';
import { provisionVerifiedUser } from './keypair';
import { normalizeUsername, validateUsername } from './username';
import { isRetiredHandle } from './handle-change';
import { ensureHandle } from './auto-handle';
import { prepareAccountDeletion, wasRecentlyDeleted } from './account-delete';
import { forgetSavedPages } from './save-jobs';

/**
 * Issue (idempotently) the user's ias3 keypair + promote `viewer → uploader` once their email is
 * verified (slice c1). Wrapped so a provisioning hiccup never blocks the auth flow itself — the
 * session-create safety net below (and the /account page) re-attempt, and the issuance path is
 * idempotent (addendum §SESSION-05). Never logs the secret.
 */
async function provisionKeypairSafely(userId: string, origin: string): Promise<void> {
  try {
    await provisionVerifiedUser(userId);
  } catch (err) {
    console.error(`[auth] keypair provisioning failed (${origin}) for user ${userId}:`, err);
  }
}

const APP_BASE_URL = process.env.IA_BASE_URL ?? 'http://localhost:3000';


/**
 * Build an SMTP transport from env (bring-your-own-SMTP per the addendum — never a
 * third-party mail API). Dev uses Mailpit (`SMTP_HOST=localhost`, `SMTP_PORT=1025`).
 * Returns null when no SMTP host is configured so the caller can degrade gracefully.
 *
 * Env:
 *   SMTP_HOST      SMTP server host (Mailpit: localhost)
 *   SMTP_PORT      SMTP server port (Mailpit: 1025; default 1025)
 *   SMTP_SECURE    "true" to use TLS on connect (default false; Mailpit is plaintext)
 *   SMTP_USER      optional auth username
 *   SMTP_PASS      optional auth password
 *   SMTP_FROM      From header (default "IA-FOSS <no-reply@localhost>")
 */
function makeMailTransport() {
  const host = process.env.SMTP_HOST;
  if (!host) return null;
  const port = Number(process.env.SMTP_PORT ?? '1025');
  const secure = (process.env.SMTP_SECURE ?? '').toLowerCase() === 'true';
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  return nodemailer.createTransport({
    host,
    port,
    secure,
    ...(user && pass ? { auth: { user, pass } } : {}),
  });
}

const MAIL_FROM = process.env.SMTP_FROM || 'IA-FOSS <no-reply@localhost>';

/**
 * One password link per address every two minutes, whoever asks and from wherever: the limit on
 * requests counts per visitor, which alone would let someone fill another person's mailbox by
 * asking from many places. Kept in this process; a restart forgets it, which only allows one
 * more message.
 */
const RESET_MAIL_EVERY_MS = 2 * 60 * 1000;
const resetMailSent = new Map<string, number>();
export function resetMailAllowed(email: string, now: number = Date.now()): boolean {
  const key = email.trim().toLowerCase();
  const last = resetMailSent.get(key);
  if (last !== undefined && now - last < RESET_MAIL_EVERY_MS) return false;
  if (resetMailSent.size > 10_000) {
    for (const [k, t] of resetMailSent) if (now - t >= RESET_MAIL_EVERY_MS) resetMailSent.delete(k);
  }
  resetMailSent.set(key, now);
  return true;
}

export const auth = betterAuth({
  appName: 'IA-FOSS',
  // The auth secret also protects (later) the keypair-encryption KEK (slice c). It is the one
  // secret to guard. Read from the existing IA_AUTH_SECRET (Better-Auth otherwise only looks at
  // BETTER_AUTH_SECRET/AUTH_SECRET, which we do not set). Operators set it per .env.example.
  secret: process.env.IA_AUTH_SECRET,
  baseURL: APP_BASE_URL,
  // State-changing requests are validated against this allow-list (anti-CSRF). The app origin
  // only; replay/download origins are deliberately excluded (they must never hold a session).
  trustedOrigins: [APP_BASE_URL],
  database: prismaAdapter(getPrisma(), { provider: 'postgresql' }),

  emailAndPassword: {
    enabled: true,
    // Registration policy seam (slice f owns quotas/rate-limits). Open registration is on in
    // `IA_MODE=public` and off in `self-host`; when off, the sign-up endpoint itself refuses,
    // matching the UI gate in app/signup/page.tsx. Evaluated at server boot from IA_MODE.
    disableSignUp: !isOpenRegistration(),
    minPasswordLength: 8,
    // NOTE: email-verification is SENT on sign-up (below), but we deliberately do NOT block
    // sign-in on an unverified address here (that would break the demo/end-to-end session flow).
    // Instead, slice f gates the PRIVILEGED actions on `user.emailVerified`, where it actually
    // matters: keypair issuance fires only on the emailVerified false→true event
    // (afterEmailVerification, below), the browser-upload proxy rejects an unverified session up
    // front (app/api/upload/route.ts), and apps/api independently rejects an unverified keypair on
    // the ias3 write path. Keeping `requireEmailVerification: false` lets an unverified user still
    // sign in and browse; only the write paths are closed until they verify.
    requireEmailVerification: false,

    // "Forgot password": a link by mail, good for one hour and for one use. Asking never says
    // whether an address has an account (the library answers the same either way, and the mail
    // is sent without being waited for, so the answer takes the same time). A new password
    // signs every device out. An archive that sends no mail offers no link at all: its
    // administrators make a new password on the Users screen instead (lib/user-admin.ts).
    resetPasswordTokenExpiresIn: 60 * 60,
    revokeSessionsOnPasswordReset: true,
    async sendResetPassword({ user, url }) {
      if (!resetMailAllowed(user.email)) return;
      const transport = makeMailTransport();
      if (!transport) {
        // The link is as good as the password: it is never written to the log.
        console.warn('[auth] a password link was asked for, but outgoing mail is not set up');
        return;
      }
      void transport
        .sendMail({
          from: MAIL_FROM,
          to: user.email,
          subject: 'Choose a new password',
          text:
            `Someone asked for a new password for your account.\n\n` +
            `Choose one here (the link works once, for one hour):\n\n${url}\n\n` +
            `If this was not you, ignore this message. Your password stays as it is.`,
        })
        .catch((err: unknown) => {
          console.error('[auth] the password link could not be sent:', err instanceof Error ? err.name : 'error');
        });
    },
    async onPasswordReset({ user }) {
      // Every link asked for is its own code, and using one uses up only that one. Drop the
      // others, so a link from an earlier request (in a mailbox someone else can read, say)
      // cannot change the password again afterwards.
      try {
        await getPrisma().verification.deleteMany({
          where: { identifier: { startsWith: 'reset-password:' }, value: user.id },
        });
      } catch (err) {
        console.error('[auth] older password links were not removed:', err instanceof Error ? err.name : 'error');
      }
      try {
        await getPrisma().auditLog.create({
          data: { actor: user.id, action: 'account.password-reset', target: user.id, detail: { by: 'link' } },
        });
      } catch (err) {
        console.error('[auth] password change by link was not recorded:', err instanceof Error ? err.name : 'error');
      }
    },
  },

  emailVerification: {
    // Email a verification link on every sign-up. In dev it lands in Mailpit (:8025).
    sendOnSignUp: true,
    // After the link is clicked, start a session so the user is logged in (acceptance #1).
    autoSignInAfterVerification: true,
    // PRIMARY issuance trigger (slice c1): fires exactly on the emailVerified false→true event,
    // BEFORE the auto-sign-in below. Issues the user's ias3 keypair + promotes viewer → uploader
    // (idempotent, addendum §SESSION-05). The verification request itself never fails on an
    // issuance error — the session-create net re-attempts.
    async afterEmailVerification(user) {
      await provisionKeypairSafely(user.id, 'afterEmailVerification');
    },
    async sendVerificationEmail({ user, url }) {
      const transport = makeMailTransport();
      if (!transport) {
        // No SMTP configured: do not silently drop the verification. Surface the link in the
        // server log so a misconfigured instance is debuggable rather than broken-silent.
        console.warn(
          `[auth] SMTP not configured (set SMTP_HOST); verification link for ${user.email}: ${url}`,
        );
        return;
      }
      await transport.sendMail({
        from: MAIL_FROM,
        to: user.email,
        subject: 'Verify your email address',
        text: `Confirm this email address for your account:\n\n${url}\n\nIf you did not ask for this, ignore this message.`,
        html:
          `<p>Confirm this email address for your account.</p>` +
          `<p><a href="${url}">Verify your email</a></p>` +
          `<p>If you did not ask for this, you can ignore this message.</p>`,
      });
    },
  },

  user: {
    // The schema carries an extra `role` enum column (admin|moderator|uploader|viewer, default
    // viewer) that Better-Auth does not manage. Declaring it (input:false) surfaces it on the
    // session user for later authz slices without letting a signup set its own role.
    //
    // `username` is the OPTIONAL public @handle (auth.user.username, @unique). input:true lets the
    // signup form supply it; the create hook below normalizes + validates + checks uniqueness.
    additionalFields: {
      role: { type: 'string', required: false, input: false },
      username: { type: 'string', required: false, input: true },
    },
    // Changing the sign-in address takes two confirmations: first a link sent to the CURRENT
    // address (so someone who only got hold of an open session cannot quietly move the account),
    // then the usual verification link sent to the NEW one. Nothing changes until both are opened.
    // Deleting your own account, the way archive.org does it: the account, its sign-ins, keys,
    // favorites, reviews and lists go; what the person UPLOADED STAYS in the archive (it simply
    // has no account behind it any more). The current password is required. See account-delete.ts.
    deleteUser: {
      enabled: true,
      async beforeDelete(user) {
        const refusal = await prepareAccountDeletion(user.id);
        if (refusal) throw new APIError('BAD_REQUEST', { message: refusal });
      },
      async afterDelete(user) {
        // The person's list of saved pages lives with the web archive, not with the account.
        await forgetSavedPages(user.id).catch((err) =>
          console.error('[account] saved-pages list not cleared for a deleted account', err),
        );
      },
    },
    changeEmail: {
      enabled: true,
      async sendChangeEmailConfirmation({ user, newEmail, url }) {
        const transport = makeMailTransport();
        if (!transport) {
          console.warn(
            `[auth] SMTP not configured (set SMTP_HOST); email-change confirmation link for ${user.email}: ${url}`,
          );
          return;
        }
        await transport.sendMail({
          from: MAIL_FROM,
          to: user.email,
          subject: 'Confirm the change of your email address',
          text:
            `Someone signed in to your account asked to change its email address to ${newEmail}.\n\n` +
            `If that was you, confirm it here:\n\n${url}\n\n` +
            `If it was not you, do not open the link, and change your password.`,
        });
      },
    },
  },

  databaseHooks: {
    user: {
      create: {
        // Normalize + validate the optional @handle before the row is written, and reject a taken
        // one with a clean 4xx (defense-in-depth beyond the client form and the DB @unique). An
        // absent username passes through untouched (the handle stays unset — it is optional).
        async before(incoming) {
          // A new account never starts with a picture: sign-up could otherwise store any text of
          // any length in that field. Pictures only come in through /api/profile/picture.
          const user = { ...incoming, image: null };
          // An address whose account was deleted a moment ago cannot be registered again straight
          // away: mail links sent to the old account (to confirm or change its address) are still
          // valid for a while and must never act on a different person's new account.
          if (await wasRecentlyDeleted(String((incoming as { email?: unknown }).email ?? ''))) {
            throw new APIError('UNPROCESSABLE_ENTITY', {
              message:
                'An account with this email address was deleted recently. Please try again tomorrow.',
            });
          }
          const raw = (user as { username?: unknown }).username;
          if (raw == null || raw === '') return { data: user };
          const username = normalizeUsername(String(raw));
          const invalid = validateUsername(username);
          if (invalid) throw new APIError('BAD_REQUEST', { message: invalid });
          const taken = await getPrisma().user.findUnique({
            where: { username },
            select: { id: true },
          });
          // A name someone used before stays theirs (their old links lead to them).
          if (taken || (await isRetiredHandle(username))) {
            throw new APIError('UNPROCESSABLE_ENTITY', {
              message: 'That username is already taken.',
            });
          }
          return { data: { ...user, username } };
        },
      },
      update: {
        // The public @handle is the permanent address of a profile. The generic "update my user"
        // endpoint must never set or change it: that would skip the format rules and let a person
        // hop between names, freeing an old address for someone else to take over. The one way to
        // claim a handle after sign-up is the checked, set-once path in /api/profile.
        async before(user) {
          if ((user as Record<string, unknown>).username !== undefined) {
            throw new APIError('BAD_REQUEST', {
              message: 'The address of your page cannot be changed here.',
            });
          }
          // Likewise the picture: the only way in is /api/profile/picture, which checks what the
          // bytes really are and how large they are. Here it could be any text of any length.
          if ((user as Record<string, unknown>).image !== undefined) {
            throw new APIError('BAD_REQUEST', {
              message: 'Your picture cannot be changed here.',
            });
          }
          return { data: user };
        },
      },
    },
    session: {
      create: {
        // SAFETY NET for issuance (slice c1): covers accounts that became verified without the
        // afterEmailVerification hook running in this process — e.g. an operator-seeded,
        // already-verified account, or a user verified before this slice shipped. Fires on every
        // sign-in (including the auto-sign-in that follows verification), but `provisionVerifiedUser`
        // fast-paths to a single indexed read when an active key already exists and does nothing
        // for an unverified user, so the steady-state cost is negligible.
        async after(session) {
          await provisionKeypairSafely(session.userId, 'session.create');
          // Every account has a profile address from its first sign-in on: its uploads page and the
          // "Uploaded by" link on its items need one. Chosen from the name; changeable in settings.
          try {
            await ensureHandle(session.userId);
          } catch {
            /* signing in must never fail over this; the pages that need it choose one too */
          }
        },
      },
    },
  },

  advanced: {
    // Distinct cookie prefix for this app. We intentionally do NOT enable crossSubDomainCookies:
    // the session cookie stays host-only on APP_ORIGIN (CONTRACT §5). Secure/SameSite/HttpOnly
    // keep Better-Auth's safe defaults (Secure auto-on under https baseURL).
    ...authCookieOptions(APP_BASE_URL, process.env.IA_ORIGIN_ISOLATION),
    // Which visitor a sign-in attempt comes from (for the throttle below and the session list).
    // Prefer the address our own proxy reports: it overwrites that header on every request, so
    // it cannot be made up. `x-forwarded-for` alone can be, once a CDN sits in front, and a
    // made-up one per attempt would slip past the throttle. It stays as the fallback for
    // development, where there is no proxy.
    ipAddress: { ipAddressHeaders: ['x-ia-client-ip', 'x-forwarded-for'] },
  },

  rateLimit: {
    // Throttle the auth endpoints (sign-up / sign-in / verification / password) against
    // credential-stuffing + signup abuse (slice f, review minor B). The Fastify limiter covers only
    // the ITEMS engine (apps/api), NOT these Next-hosted /api/auth routes, so they need Better-Auth's
    // own limiter. It is ON by default in production and OFF in development; we enable it EXPLICITLY
    // in public mode so a public instance is throttled even when NODE_ENV is not 'production'. In
    // self-host (`undefined`) Better-Auth's default stands (on in prod, off in dev). Better-Auth
    // keeps stricter built-in per-path rules (e.g. sign-in) on top of the window/max here. In-process
    // store per instance (a shared store for multi-instance is a later concern, like the API limiter).
    enabled: process.env.IA_MODE === 'public' ? true : undefined,
    window: 60,
    max: 100,
    // Asking for a password link, and trying one: a handful per visitor is all anyone needs.
    customRules: {
      '/request-password-reset': { window: 300, max: 5 },
      '/reset-password': { window: 300, max: 10 },
      '/reset-password/*': { window: 300, max: 20 },
    },
  },

  hooks: {
    // Only an account whose CURRENT address is confirmed may ask to change it. Without this, an
    // account sitting on an address it never proved it owns could collect a change link, let the
    // address go, and use the link later against whoever registers that address next.
    before: createAuthMiddleware(async (ctx) => {
      // Deleting an account ALWAYS needs its password, checked here on the server. Without this a
      // recently signed-in session alone would do, so anyone at an unlocked screen could delete
      // the account with one request; the form's own password field protects nothing by itself.
      if (ctx.path === '/delete-user') {
        const password = (ctx.body as { password?: unknown } | undefined)?.password;
        if (typeof password !== 'string' || password.length === 0) {
          throw new APIError('BAD_REQUEST', { message: 'Enter your password to delete your account.' });
        }
        return;
      }
      if (ctx.path !== '/change-email') return;
      const session = await getSessionFromCtx(ctx);
      if (!session?.user?.emailVerified) {
        throw new APIError('FORBIDDEN', {
          message: 'Confirm your current email address before changing it.',
        });
      }
    }),
  },

  plugins: [
    // JWT/JWKS seam (addendum §SESSION-02): lets the Next server later attach a session JWT to
    // its server-side engine fetches, and lets the Python WEB engine validate sessions offline.
    //
    // GATED OFF BY DEFAULT. The plugin needs the `Jwks` table (packages/db, migration
    // 20261112150000_add_jwks), and Better-Auth validates the FULL plugin schema on first request —
    // so enabling it on a database without that table makes EVERY auth endpoint fail with
    // SCHEMA_MISMATCH (verified). Once the migration is applied, set
    // `IA_ENABLE_SESSION_JWT=true` to activate the /api/auth/token + /api/auth/jwks endpoints and
    // the `set-auth-jwt` header that SESSION-02 consumes. The wiring is here; only the flag flips.
    ...(process.env.IA_ENABLE_SESSION_JWT === 'true' ? [jwt()] : []),
    // MUST be last: syncs Better-Auth's Set-Cookie onto Next.js responses in server actions /
    // route handlers.
    nextCookies(),
  ],
});

export type Auth = typeof auth;

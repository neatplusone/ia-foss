'use client';
/**
 * Browser-side Better-Auth client (Phase 6, slice b).
 *
 * Client components (login/signup forms, the header, the logout page) use this to talk to the
 * same-origin auth route handler at /api/auth/*. It carries NO secret — all it does is drive the
 * cookie-based session on APP_ORIGIN. `baseURL` is left to the default (the current origin) so the
 * requests stay same-origin; an explicit NEXT_PUBLIC_IA_BASE_URL overrides it if the app is served
 * from a non-default base.
 */
import { createAuthClient } from 'better-auth/react';
import { inferAdditionalFields } from 'better-auth/client/plugins';
// Type-only import — erased at build time, so the server-only auth module (Prisma, nodemailer,
// the auth secret) never enters the client bundle. It only teaches the client the shape of the
// server's `user.additionalFields` (e.g. the optional `username`) so `signUp.email` accepts it.
import type { Auth } from './auth';

export const authClient = createAuthClient({
  baseURL: process.env.NEXT_PUBLIC_IA_BASE_URL || undefined,
  plugins: [inferAdditionalFields<Auth>()],
});

export const { signIn, signUp, signOut, useSession } = authClient;

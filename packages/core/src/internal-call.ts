/**
 * Proof that a request to the items service comes from this archive's own web app, for the few
 * endpoints that act on someone's behalf (the web app has already checked who they are and what
 * they may do). A short-lived signature made with the secret both sides share (`IA_AUTH_SECRET`),
 * bound to one purpose so it cannot be replayed against another endpoint.
 *
 * It also covers exactly WHAT is asked (`binding`: method, address and body), so a signature
 * seen for one request cannot be reused to ask for something else.
 *
 * Header value: `${exp}.${base64url(HMAC-SHA256(secret, "internal\n" + purpose + "\n" + exp + "\n" + binding))}`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const INTERNAL_CALL_HEADER = 'x-ia-internal';
const TTL_SECONDS = 60;

function mac(purpose: string, exp: number, secret: string, binding: string): string {
  return createHmac('sha256', secret).update(`internal\n${purpose}\n${exp}\n${binding}`).digest('base64url');
}

/** What a request asks, as one string: both sides build it the same way. */
export function internalCallBinding(method: string, pathAndQuery: string, body: unknown): string {
  return `${method.toUpperCase()}\n${pathAndQuery}\n${body === undefined ? '' : JSON.stringify(body)}`;
}

export function signInternalCall(
  purpose: string,
  secret: string,
  nowMs: number = Date.now(),
  binding = '',
): string {
  const exp = Math.floor(nowMs / 1000) + TTL_SECONDS;
  return `${exp}.${mac(purpose, exp, secret, binding)}`;
}

export function verifyInternalCall(
  header: string | undefined | null,
  purpose: string,
  secret: string,
  nowMs: number = Date.now(),
  binding = '',
): boolean {
  if (!header || !secret) return false;
  const dot = header.indexOf('.');
  if (dot <= 0) return false;
  const exp = Number(header.slice(0, dot));
  const now = Math.floor(nowMs / 1000);
  // not expired, and not dated further ahead than a signature can legitimately be
  if (!Number.isInteger(exp) || exp < now || exp > now + TTL_SECONDS + 5) return false;
  const given = Buffer.from(header.slice(dot + 1));
  const want = Buffer.from(mac(purpose, exp, secret, binding));
  return given.length === want.length && timingSafeEqual(given, want);
}

'use server';
/**
 * /account/settings server actions (slice c1). Both re-read the Better-Auth session SERVER-SIDE and
 * operate ONLY on the authenticated user's own keypair — no keypair id or user id is ever taken from
 * the client, so one user can never reveal or regenerate another's credential.
 */
import { getSession } from '../../lib/session';
import { decryptSecret, getActiveKeypair, regenerateKeypair } from '../../lib/keypair';

export interface RevealResult {
  ok: boolean;
  accessKey?: string;
  secret?: string;
  scopes?: string[];
  label?: string;
  createdAt?: string;
  error?: string;
}

/**
 * Decrypt and return the owner's CURRENT active keypair — access key, secret, and metadata — to be
 * shown once in the UI. Reads the live row (one query) so a key regenerated elsewhere since the page
 * loaded reveals its current access key + metadata, never a stale access key beside the fresh secret.
 */
export async function revealSecretAction(): Promise<RevealResult> {
  const session = await getSession();
  if (!session?.user) return { ok: false, error: 'You are not signed in.' };
  const keypair = await getActiveKeypair(session.user.id);
  if (!keypair) return { ok: false, error: 'No active keypair found. Reload the page.' };
  return {
    ok: true,
    accessKey: keypair.accessKey,
    secret: decryptSecret(keypair.secretEnc),
    scopes: keypair.scopes,
    label: keypair.label ?? 'ias3 key',
    createdAt: keypair.createdAt.toISOString(),
  };
}

export interface RegenerateResult {
  ok: boolean;
  accessKey?: string;
  secret?: string;
  scopes?: string[];
  label?: string;
  createdAt?: string;
  error?: string;
}

/** Revoke the owner's current key and mint a fresh one; returns the new secret to show once. */
export async function regenerateKeypairAction(): Promise<RegenerateResult> {
  const session = await getSession();
  if (!session?.user) return { ok: false, error: 'You are not signed in.' };
  const issued = await regenerateKeypair(session.user.id);
  if (!issued || !issued.secret) {
    return { ok: false, error: 'Verify your email address before managing a keypair.' };
  }
  return {
    ok: true,
    accessKey: issued.keypair.accessKey,
    secret: issued.secret,
    scopes: issued.keypair.scopes,
    label: issued.keypair.label ?? 'ias3 key',
    createdAt: issued.keypair.createdAt.toISOString(),
  };
}

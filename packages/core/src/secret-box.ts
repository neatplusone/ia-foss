/**
 * Keeping someone else's secret in the database (a person's archive.org upload secret) so that it
 * is useless to anyone who reads the database without this archive's own secret.
 *
 * AES-256-GCM; the key is derived from the archive's secret and a `purpose`, so a value sealed
 * for one purpose cannot be opened as another. Format: `v1.<iv>.<tag>.<ciphertext>` (base64url).
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

function keyFor(secret: string, purpose: string): Buffer {
  if (!secret || secret.length < 32) throw new Error('the archive secret is missing or too short');
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), `secret-box\n${purpose}`, 32));
}

export function sealSecret(plain: string, secret: string, purpose: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(secret, purpose), iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

/** The secret, or null when the value is damaged or was sealed with another secret or purpose. */
export function openSecret(sealed: string, secret: string, purpose: string): string | null {
  const [v, iv, tag, body] = sealed.split('.');
  if (v !== 'v1' || !iv || !tag || body === undefined) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', keyFor(secret, purpose), Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

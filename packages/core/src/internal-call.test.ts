import { describe, expect, it } from 'vitest';
import { internalCallBinding, signInternalCall, verifyInternalCall } from './internal-call.js';

const secret = 's'.repeat(40);
const t0 = 1_800_000_000_000;

describe('a call from the web app to the items service', () => {
  it('is accepted with the right secret and purpose, for a minute', () => {
    const h = signInternalCall('import-items', secret, t0);
    expect(verifyInternalCall(h, 'import-items', secret, t0)).toBe(true);
    expect(verifyInternalCall(h, 'import-items', secret, t0 + 59_000)).toBe(true);
    expect(verifyInternalCall(h, 'import-items', secret, t0 + 61_000)).toBe(false);
  });
  it('is refused for another purpose, another secret, or when altered or missing', () => {
    const h = signInternalCall('import-items', secret, t0);
    expect(verifyInternalCall(h, 'something-else', secret, t0)).toBe(false);
    expect(verifyInternalCall(h, 'import-items', 'x'.repeat(40), t0)).toBe(false);
    expect(verifyInternalCall(h.slice(0, -2) + 'AA', 'import-items', secret, t0)).toBe(false);
    for (const bad of [undefined, null, '', 'abc', '.abc', '99999999999.abc']) {
      expect(verifyInternalCall(bad, 'import-items', secret, t0)).toBe(false);
    }
  });
  it('refuses a signature dated far in the future', () => {
    const far = signInternalCall('import-items', secret, t0 + 3_600_000);
    expect(verifyInternalCall(far, 'import-items', secret, t0)).toBe(false);
  });
  it('covers what is asked: the same signature does not work for another request', () => {
    const asked = internalCallBinding('post', '/internal/import-items/jobs', { identifier: 'a', userId: 'u1', staff: false });
    const h = signInternalCall('import-items', secret, t0, asked);
    expect(verifyInternalCall(h, 'import-items', secret, t0, asked)).toBe(true);
    for (const other of [
      internalCallBinding('POST', '/internal/import-items/jobs', { identifier: 'a', userId: 'u1', staff: true }),
      internalCallBinding('POST', '/internal/import-items/jobs', { identifier: 'a', userId: 'u2', staff: false }),
      internalCallBinding('GET', '/internal/import-items/jobs?userId=u1&all=1', undefined),
      '',
    ]) {
      expect(verifyInternalCall(h, 'import-items', secret, t0, other)).toBe(false);
    }
  });
});

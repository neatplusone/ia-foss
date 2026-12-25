import { describe, expect, it } from 'vitest';
import { getFeatures, isOpenRegistration } from './session';

/** Registration-policy shim (slice b): open signup is honored only in IA_MODE=public; self-host
 *  (and any unset/unknown value) keeps it closed. These pure helpers drive both the signup UI gate
 *  (app/signup/page.tsx) and the Better-Auth `disableSignUp` flag (app/lib/auth.ts). */
describe('registration policy', () => {
  it('opens registration in public mode', () => {
    expect(getFeatures({ IA_MODE: 'public' })).toEqual({ openRegistration: true });
    expect(isOpenRegistration({ IA_MODE: 'public' })).toBe(true);
  });

  it('closes registration in self-host mode', () => {
    expect(getFeatures({ IA_MODE: 'self-host' })).toEqual({ openRegistration: false });
    expect(isOpenRegistration({ IA_MODE: 'self-host' })).toBe(false);
  });

  it('defaults to closed when IA_MODE is unset or unknown', () => {
    expect(isOpenRegistration({})).toBe(false);
    expect(isOpenRegistration({ IA_MODE: '' })).toBe(false);
    expect(isOpenRegistration({ IA_MODE: 'Public' })).toBe(false); // case-sensitive, like core
    expect(isOpenRegistration({ IA_MODE: 'whatever' })).toBe(false);
  });
});

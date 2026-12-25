import { describe, expect, it } from 'vitest';
import { hasRole, MODERATION_ROLES } from './roles';

/** Pure predicate — the gate's core, unit-testable without a session/DB. */
describe('hasRole', () => {
  it('admits a role in the allowed set', () => {
    expect(hasRole('moderator', MODERATION_ROLES)).toBe(true);
    expect(hasRole('admin', MODERATION_ROLES)).toBe(true);
  });

  it('rejects an under-privileged or unknown role', () => {
    expect(hasRole('uploader', MODERATION_ROLES)).toBe(false);
    expect(hasRole('viewer', MODERATION_ROLES)).toBe(false);
    expect(hasRole('nonsense', MODERATION_ROLES)).toBe(false);
  });

  it('rejects a null/undefined role (signed-out / missing)', () => {
    expect(hasRole(null, MODERATION_ROLES)).toBe(false);
    expect(hasRole(undefined, MODERATION_ROLES)).toBe(false);
  });
});

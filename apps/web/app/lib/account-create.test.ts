import { describe, expect, it } from 'vitest';
import { checkNewAccount, makePassword } from './account-create';

describe('an administrator making an account', () => {
  it('needs a real-looking email address and tidies the rest', () => {
    expect(checkNewAccount({ email: ' Ann@Example.ORG ', name: '  Ann  ' })).toEqual({ email: 'ann@example.org', name: 'Ann', role: 'uploader' });
    expect(checkNewAccount({ email: 'bo@example.org' })).toMatchObject({ name: 'bo' });
    for (const bad of [{}, { email: 'nope' }, { email: 5 }, { email: `${'a'.repeat(260)}@x.org` }]) {
      expect(typeof checkNewAccount(bad)).toBe('string');
    }
  });
  it('can only make a member or a moderator, whatever is asked for', () => {
    expect(checkNewAccount({ email: 'a@b.org', role: 'moderator' })).toMatchObject({ role: 'moderator' });
    for (const role of ['owner', 'admin', 'viewer', '', 7, null]) {
      expect(checkNewAccount({ email: 'a@b.org', role })).toMatchObject({ role: 'uploader' });
    }
  });
  it('makes a long password that is easy to read out', () => {
    const p = makePassword();
    expect(p).toMatch(/^[a-zA-Z2-9]{5}(-[a-zA-Z2-9]{5}){3}$/);
    expect(p).not.toMatch(/[0O1lI]/);
    expect(makePassword()).not.toBe(p);
  });
});

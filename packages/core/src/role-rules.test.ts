import { describe, expect, it } from 'vitest';
import { accountChangeProblem, isAdminRole, isStaffRole, roleChangeProblem } from './role-rules.js';

const owner = { id: 'o1', role: 'owner' };
const owner2 = { id: 'o2', role: 'owner' };
const admin = { id: 'a1', role: 'admin' };
const admin2 = { id: 'a2', role: 'admin' };
const mod = { id: 'm1', role: 'moderator' };
const member = { id: 'u1', role: 'uploader' };

describe('who may change whose role', () => {
  it('counts an owner as staff and as an administrator', () => {
    expect(isStaffRole('owner') && isAdminRole('owner') && isStaffRole('moderator')).toBe(true);
    expect(isAdminRole('moderator') || isStaffRole('uploader') || isStaffRole(null)).toBe(false);
  });
  it('an owner can make and unmake administrators and owners', () => {
    expect(roleChangeProblem(owner, member, 'admin', 1)).toBeNull();
    expect(roleChangeProblem(owner, admin, 'owner', 1)).toBeNull();
    expect(roleChangeProblem(owner, admin, 'uploader', 1)).toBeNull();
    expect(roleChangeProblem(owner, owner2, 'admin', 2)).toBeNull();
  });
  it('an administrator cannot touch administrators or owners, nor make one', () => {
    // the case asked for: a new administrator cannot remove the one who appointed them
    expect(roleChangeProblem(admin, owner, 'uploader', 2)).toMatch(/Only an owner/);
    expect(roleChangeProblem(admin, admin2, 'uploader', 1)).toMatch(/Only an owner/);
    expect(roleChangeProblem(admin, member, 'admin', 1)).toMatch(/Only an owner/);
    expect(roleChangeProblem(admin, member, 'owner', 1)).toMatch(/Only an owner/);
    expect(accountChangeProblem(admin, owner)).toMatch(/Only an owner/);
  });
  it('an administrator can set moderator and member on ordinary accounts', () => {
    expect(roleChangeProblem(admin, member, 'moderator', 1)).toBeNull();
    expect(roleChangeProblem(admin, mod, 'uploader', 1)).toBeNull();
  });
  it('nobody changes their own role, and others manage nothing', () => {
    expect(roleChangeProblem(owner, owner, 'admin', 2)).toMatch(/your own role/);
    expect(roleChangeProblem(mod, member, 'moderator', 1)).toMatch(/Only administrators/);
    expect(roleChangeProblem(member, member, 'owner', 1)).toMatch(/Only administrators/);
  });
  it('the last owner stays, and unknown roles are refused', () => {
    expect(roleChangeProblem(owner2, owner, 'admin', 1)).toMatch(/only owner/);
    expect(roleChangeProblem(owner, member, 'viewer', 1)).toMatch(/from the list/);
    expect(roleChangeProblem(owner, member, 'root', 1)).toMatch(/from the list/);
  });
});

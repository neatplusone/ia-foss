/**
 * Who may save web pages, and how many. Set by whoever runs the archive:
 *   IA_SAVE_ACCESS            anyone (default) | members | staff
 *   IA_SAVE_DAILY_LIMIT       pages a member may save in 24 hours (0 = no limit)
 *   IA_SAVE_DAILY_LIMIT_GUEST pages one visitor without an account may save in 24 hours
 * Unset, the limits are 200 (members) and 50 (visitors) on an archive open to the public and
 * unlimited on a private one. Moderators and administrators are never limited.
 */
export type SaveAccess = 'anyone' | 'members' | 'staff';
type Env = Record<string, string | undefined>;

const isPublic = (env: Env) => (env.IA_MODE ?? '').trim().toLowerCase() === 'public';

function limit(raw: string | undefined, fallback: number): number {
  const v = (raw ?? '').trim();
  return /^\d+$/.test(v) ? Number(v) : fallback;
}

export function saveAccess(env: Env = process.env): SaveAccess {
  const v = (env.IA_SAVE_ACCESS ?? '').trim().toLowerCase();
  return v === 'members' || v === 'staff' ? v : 'anyone';
}

/** Pages one ordinary member may save in 24 hours (0 = no limit). */
export function saveDailyLimit(env: Env = process.env): number {
  return limit(env.IA_SAVE_DAILY_LIMIT, isPublic(env) ? 200 : 0);
}

/** Pages one visitor without an account may save in 24 hours (0 = no limit). */
export function saveGuestDailyLimit(env: Env = process.env): number {
  return limit(env.IA_SAVE_DAILY_LIMIT_GUEST, isPublic(env) ? 50 : 0);
}

/**
 * The name a visitor without an account is counted and recorded under. One person usually has a
 * whole IPv6 network (a /64) to themselves and can pick a new address in it at will, so those
 * count as one; an IPv4 address counts as itself.
 */
export function visitorKey(address: string | undefined): string {
  const a = (address ?? '').trim().toLowerCase().replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1');
  if (!a) return 'visitor:unknown';
  if (!a.includes(':')) return `visitor:${a}`;
  const [head = '', tail = ''] = a.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = a.includes('::')
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left;
  return `visitor:${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

export type SaveRule =
  | { allowed: false; reason: string }
  /** `dailyLimit` 0 = none; `paced` = also held to a few saves per ten minutes. */
  | { allowed: true; dailyLimit: number; paced: boolean };

/**
 * The rule for one request. `role` is the signed-in account's role, or null for a visitor
 * without an account.
 */
export function saveRule(role: string | null, env: Env = process.env): SaveRule {
  if (role === 'owner' || role === 'admin' || role === 'moderator') {
    return { allowed: true, dailyLimit: 0, paced: false };
  }
  const access = saveAccess(env);
  if (access === 'staff') {
    return { allowed: false, reason: 'Saving pages is limited to the people who run this archive.' };
  }
  if (role === 'uploader') return { allowed: true, dailyLimit: saveDailyLimit(env), paced: true };
  if (access === 'anyone') return { allowed: true, dailyLimit: saveGuestDailyLimit(env), paced: true };
  return {
    allowed: false,
    reason: role
      ? 'Your account cannot save pages here.'
      : 'Sign in to save pages in this archive.',
  };
}

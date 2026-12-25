import type { StaffAccess } from '../lib/staff-access';

/**
 * Shown to a moderator or administrator on someone else's private item: says the files are not
 * opened yet, and offers to open them. A plain link (no prefetch) — following it is the recorded act.
 */
export function StaffAccessNotice({ access, href }: { access: StaffAccess; href: string }) {
  if (!access.offer) return null;
  return access.granted ? (
    <p className="notice" role="status">
      You are opening this private item as staff. This has been recorded. The file links on this
      page work for five minutes; reload the page to renew them.
    </p>
  ) : (
    <p className="notice">
      This item is private and belongs to someone else. You can see it because you help run this
      archive, but its files are not opened for you yet.{' '}
      <a href={href}>Open the files as staff</a> — this is recorded with your name and the time.
    </p>
  );
}

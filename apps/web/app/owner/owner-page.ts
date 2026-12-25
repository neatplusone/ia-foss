/**
 * Shared loader for the item pages Edit / Manage / History — SERVER ONLY.
 *
 * Resolves the session, then the item ONLY if the session user may change it: they created it, or
 * they are an owner, administrator or moderator (`getEditableItem`). Anyone else — signed out, a
 * different member, or a mistyped identifier — gets the same 404, so these URLs never confirm that
 * a private item exists.
 *
 * Staff opening these pages for someone else's PRIVATE item see its details and file names, so that
 * is written to the audit log (who, which item, when), as opening its files is.
 */
import { notFound } from 'next/navigation';
import { getPrisma } from '@ia-foss/db';
import { getSession } from '../lib/session';
import { getEditableItem, STAFF_OPEN_ACTION, type EditableItem } from '../lib/owner-manage';

export async function requireOwnedItem(
  rawIdentifier: string,
): Promise<{ userId: string; identifier: string; owned: EditableItem }> {
  const identifier = decodeURIComponent(rawIdentifier);
  const session = await getSession();
  const userId = session?.user?.id;
  const owned = await getEditableItem(userId, identifier);
  if (!userId || !owned) notFound();
  if (!owned.own && owned.visibility === 'private') {
    await getPrisma().auditLog.create({
      data: { actor: userId, action: STAFF_OPEN_ACTION, target: identifier, detail: {} },
    });
  }
  return { userId, identifier, owned };
}

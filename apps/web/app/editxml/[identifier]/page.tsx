import { fetchItemForViewer } from '../../lib/api';
import {
  COMMON_KEYS,
  READONLY_BOTTOM_KEYS,
  READONLY_TOP_KEYS,
  isEditableKey,
  toValues,
} from '../../lib/item-edit';
import { OwnerShell } from '../../owner/OwnerShell';
import { requireOwnedItem } from '../../owner/owner-page';
import { MetadataEditor } from './MetadataEditor';

export const dynamic = 'force-dynamic';

/**
 * Owner metadata editor, at archive.org's URL for it (`/editxml/{identifier}`; `/edit/{identifier}`
 * is the chooser that leads here or to the file manager). Lists every editable field the item carries — the
 * common ones first, then the rest in stored order — and saves through `/api/items/metadata`, which
 * sends an ias3 JSON-Patch to the ITEMS engine with the owner's own keypair.
 */
export default async function EditItemPage({
  params,
}: {
  params: Promise<{ identifier: string }>;
}) {
  const { userId, identifier, owned } = await requireOwnedItem((await params).identifier);
  const item = await fetchItemForViewer(identifier, userId);
  const all = toValues(item.metadata);
  const title = all.title?.[0] || identifier;

  const fields: { key: string; values: string[] }[] = COMMON_KEYS.map((key) => ({
    key,
    values: all[key] ?? [],
  }));
  for (const [key, values] of Object.entries(all)) {
    if (!COMMON_KEYS.includes(key) && isEditableKey(key)) fields.push({ key, values });
  }

  // System fields are shown greyed for reference (as archive.org's editor does) but never submitted.
  const withFixed: Record<string, string[]> = {
    ...all,
    identifier: [identifier],
    mediatype: [owned.mediatype],
  };
  const system = (keys: readonly string[]) =>
    keys
      .filter((key) => (withFixed[key]?.length ?? 0) > 0)
      .map((key) => ({ key, value: withFixed[key]!.join('; ') }));

  return (
    <OwnerShell identifier={identifier} title={title} active="edit" staff={!owned.own}>
      {owned.darkened || !item.found ? (
        <p className="notice">
          This item is currently unavailable, so its metadata cannot be edited.
        </p>
      ) : (
        <MetadataEditor
          identifier={identifier}
          initial={fields}
          readonlyTop={system(READONLY_TOP_KEYS)}
          readonlyBottom={system(READONLY_BOTTOM_KEYS)}
          {...(owned.mediatype !== 'collection' ? { mediatype: owned.mediatype } : {})}
        />
      )}
    </OwnerShell>
  );
}

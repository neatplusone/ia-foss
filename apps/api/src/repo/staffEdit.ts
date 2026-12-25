import { lockedNamesOf } from '../native/lockedFiles.js';
import type { MetadataMap } from '@ia-foss/core';
import { StaffUnlockError, type AuditEntry, type Editor, type StoredItem } from './types.js';

/**
 * The rules for staff changing someone else's item, shared by both repositories and applied under
 * the item-row lock to the item as it is at that moment (when it was checked in the routes only,
 * they could be raced or skipped).
 */

/** Whether the item, as it is now, belongs to the editor. An item with no owner is nobody's. */
export function editsOwnItem(item: { createdById?: string | null }, editor: Editor): boolean {
  return item.createdById != null && editor.userId != null && item.createdById === editor.userId;
}

/** The metadata after a write that replaces the keys it names (an empty list removes a key). */
export function mergedMetadata(current: MetadataMap, provided: MetadataMap): MetadataMap {
  const out: MetadataMap = { ...current };
  for (const [key, values] of Object.entries(provided)) {
    if (values.length === 0) delete out[key];
    else out[key] = values;
  }
  return out;
}

/**
 * Refuse (StaffUnlockError) a change that leaves a file of this item, or a copy made from one,
 * no longer locked; otherwise return the record of the change, or undefined when nothing changes.
 */
export function staffEditRecord(
  current: StoredItem,
  provided: MetadataMap,
  editor: Editor,
  visibility?: string,
): AuditEntry | undefined {
  // The media type lives beside the metadata, and the identifier is never written: compare like
  // with like, so a record says what really changed.
  const { identifier: _id, ...given } = provided;
  const now: MetadataMap = { ...current.metadata, mediatype: [current.mediatype] };
  const next = mergedMetadata(now, given);
  const before = lockedNamesOf(current);
  if (before.size > 0) {
    const after = lockedNamesOf({ ...current, metadata: next });
    for (const name of before) {
      if (current.files.has(name) && !after.has(name)) throw new StaffUnlockError();
    }
  }
  const clip = (vs: readonly string[]) => vs.slice(0, 20).map((v) => (v.length > 300 ? `${v.slice(0, 300)}…` : v));
  const changes: { key: string; from: string[]; to: string[] }[] = [];
  for (const key of new Set([...Object.keys(now), ...Object.keys(next)])) {
    const from = now[key] ?? [];
    const to = next[key] ?? [];
    if (from.length === to.length && from.every((v, i) => v === to[i])) continue;
    changes.push({ key, from: clip(from), to: clip(to) });
  }
  const visibilityChange = visibility != null && visibility !== current.visibility ? { from: current.visibility, to: visibility } : null;
  if (changes.length === 0 && !visibilityChange) return undefined;
  return {
    actor: editor.userId ?? `key:${editor.accessKey}`,
    action: 'item.metadata.edit',
    detail: { changes, staff: true, ...(visibilityChange ? { visibility: visibilityChange } : {}) },
  };
}

/** The record of staff changing the own metadata of files in someone else's item. */
export function staffFileMetaRecord(filenames: readonly string[], editor: Editor): AuditEntry {
  return {
    actor: editor.userId ?? `key:${editor.accessKey}`,
    action: 'item.file.metadata.edit',
    detail: {
      filenames: [...new Set(filenames)].slice(0, 50).map((f) => f.slice(0, 1024)),
      ...(new Set(filenames).size > 50 ? { files: new Set(filenames).size } : {}),
      staff: true,
    },
  };
}

/** The record of staff deleting a file from someone else's item. */
export function staffDeleteRecord(filename: string, editor: Editor): AuditEntry {
  return {
    actor: editor.userId ?? `key:${editor.accessKey}`,
    action: 'item.file.delete',
    detail: { filename: filename.slice(0, 1024), staff: true },
  };
}

/**
 * The record of staff adding or replacing a file in someone else's item. History finds the revision
 * by its id, which a later rename does not change; name and number are for reading.
 */
export function staffUploadRecord(
  filename: string,
  revision: number,
  revisionId: string,
  editor: Editor,
): AuditEntry {
  return {
    actor: editor.userId ?? `key:${editor.accessKey}`,
    action: 'item.file.upload',
    detail: { filename: filename.slice(0, 1024), revision, revisionId, staff: true },
  };
}

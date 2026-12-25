import { describe, it, expect } from 'vitest';
import {
  fieldsToMap,
  mapToFields,
  Item,
  FileRevision,
  type MetadataField,
} from './domain.js';

describe('metadata multivalue round-trip', () => {
  it('groups repeated keys preserving idx order', () => {
    const fields: MetadataField[] = [
      { key: 'subject', value: 'b', idx: 1 },
      { key: 'title', value: 'Hello', idx: 0 },
      { key: 'subject', value: 'a', idx: 0 },
    ];
    expect(fieldsToMap(fields)).toEqual({ subject: ['a', 'b'], title: ['Hello'] });
  });

  it('mapToFields → fieldsToMap is identity for the value ordering', () => {
    const map = { collection: ['opensource', 'texts'], creator: ['Ada'] };
    const round = fieldsToMap(mapToFields(map));
    expect(round).toEqual(map);
  });

  it('mapToFields assigns sequential idx per key', () => {
    const fields = mapToFields({ subject: ['x', 'y', 'z'] });
    expect(fields.map((f) => f.idx)).toEqual([0, 1, 2]);
  });
});

describe('schema guards', () => {
  it('rejects an identifier that is too short', () => {
    const r = Item.safeParse({
      id: 'abc',
      identifier: 'ab',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect(r.success).toBe(false);
  });

  it('requires a 64-char hex sha256 content address', () => {
    const base = {
      id: 'r1',
      itemId: 'i1',
      fileId: 'f1',
      size: 10n,
      createdAt: new Date(),
      checksums: { sha256: 'xyz', md5: 'a'.repeat(32), sha1: 'b'.repeat(40) },
    };
    expect(FileRevision.safeParse(base).success).toBe(false);
    base.checksums.sha256 = 'c'.repeat(64);
    expect(FileRevision.safeParse(base).success).toBe(true);
  });
});

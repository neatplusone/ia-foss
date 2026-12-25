import { describe, expect, it } from 'vitest';
import { describeAudit, when } from './audit-view';

describe('the activity record as sentences', () => {
  it('describes role changes with the words the Users screen uses', () => {
    expect(
      describeAudit({ action: 'account.role', target: 'u1', detail: { email: 'bob@x', from: 'uploader', to: 'admin', source: 'ui' } }),
    ).toEqual({ what: 'changed bob@x from member to administrator', item: null });
    expect(
      describeAudit({ action: 'account.role', target: 'u1', detail: { email: 'a@x', from: 'owner', to: 'admin', source: 'cli' } }).what,
    ).toMatch(/owner to administrator \(with the command-line tool\)/);
  });
  it('describes an account confirmed by an administrator', () => {
    expect(describeAudit({ action: 'account.confirm', target: 'u9', detail: { email: 'new@x', by: 'boss@x', source: 'ui' } })).toEqual({
      what: 'confirmed the account new@x without a mailed link',
      item: null,
    });
    expect(describeAudit({ action: 'account.confirm', target: 'u9', detail: null }).what).toBe(
      'confirmed the account without a mailed link',
    );
  });
  it('describes the import permission both ways', () => {
    expect(describeAudit({ action: 'account.may_import', target: 'u', detail: { email: 'c@x', to: true } }).what).toBe(
      'allowed c@x to import from archive.org',
    );
    expect(describeAudit({ action: 'account.may_import', target: 'u', detail: { email: 'c@x', to: false } }).what).toMatch(/no longer allows c@x/);
  });
  it('links what is about an item to that item', () => {
    expect(describeAudit({ action: 'staff.private_files.open', target: 'kept-private', detail: {} })).toEqual({
      what: 'opened the files of a private item as staff',
      item: 'kept-private',
    });
    expect(describeAudit({ action: 'item.import', target: 'old-book', detail: {} })).toEqual({
      what: 'started importing an item from archive.org',
      item: 'old-book',
    });
    expect(describeAudit({ action: 'item.file.delete', target: 'it', detail: { filename: 'a.pdf' } })).toEqual({
      what: 'deleted the file “a.pdf” from an item',
      item: 'it',
    });
    const edit = describeAudit({
      action: 'item.metadata.edit',
      target: 'it',
      detail: { changes: ['title', 'creator', 'date', 'subject', 'language', 'notes'].map((key) => ({ key })) },
    });
    expect(edit.what).toBe('edited the description of an item (title, creator, date, subject, and 2 more)');
  });
  it('still shows a record it does not know, and survives odd detail', () => {
    expect(describeAudit({ action: 'something.new', target: 'x', detail: null }).what).toBe('something.new — x');
    expect(describeAudit({ action: 'account.role', target: null, detail: 'garbage' }).what).toMatch(/an account/);
  });
  it('writes times in 24-hour UTC', () => {
    expect(when(new Date('2026-11-17T15:04:59Z'))).toBe('2026-11-17 15:04 UTC');
  });
});

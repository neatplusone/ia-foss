import { describe, expect, it } from 'vitest';
import {
  buildPatch,
  cleanHtmlValues,
  isEditableKey,
  isHttpUrl,
  licenseLabel,
  normalizeSubmission,
  toValues,
} from './item-edit';

describe('toValues', () => {
  it('normalises scalars and arrays to arrays', () => {
    expect(toValues({ title: 'A', subject: ['x', 'y'] })).toEqual({ title: ['A'], subject: ['x', 'y'] });
    expect(toValues(undefined)).toEqual({});
  });
});

describe('isEditableKey', () => {
  it('rejects protected and malformed keys', () => {
    expect(isEditableKey('title')).toBe(true);
    expect(isEditableKey('external-identifier')).toBe(true);
    // The access keys are changed only by their own switches (Manage / Edit files), never as text.
    for (const k of [
      'access-restricted-item',
      'locked-file',
      'identifier',
      'mediatype',
      'uploader',
      'addeddate',
      'Title',
      '9lives',
      'a b',
      '',
    ]) {
      expect(isEditableKey(k)).toBe(false);
    }
  });
});

describe('normalizeSubmission', () => {
  it('trims values and drops empties', () => {
    const r = normalizeSubmission({ title: ['  Hello  '], subject: ['a', ' ', 'b'], date: [''] });
    expect(r).toEqual({ ok: true, values: { title: ['Hello'], subject: ['a', 'b'], date: [] } });
  });
  it('rejects protected keys, bad names and bad shapes', () => {
    expect(normalizeSubmission({ identifier: ['x'] }).ok).toBe(false);
    expect(normalizeSubmission({ uploader: ['someone else'] }).ok).toBe(false);
    expect(normalizeSubmission({ 'Bad Key': ['x'] }).ok).toBe(false);
    expect(normalizeSubmission({ title: 'not-a-list' }).ok).toBe(false);
    expect(normalizeSubmission({ title: [1] }).ok).toBe(false);
    expect(normalizeSubmission(['title']).ok).toBe(false);
    expect(normalizeSubmission(null).ok).toBe(false);
  });
  it('enforces size caps', () => {
    expect(normalizeSubmission({ title: ['x'.repeat(20_001)] }).ok).toBe(false);
    expect(normalizeSubmission({ subject: Array.from({ length: 201 }, (_, i) => `s${i}`) }).ok).toBe(false);
  });
});

describe('buildPatch', () => {
  const current = { title: ['Old'], subject: ['a', 'b'], creator: ['Me'], addeddate: ['2026-01-01'] };
  it('emits ops only for changed keys', () => {
    const { ops, changes } = buildPatch(current, {
      title: ['New'],
      subject: ['a', 'b'],
      creator: [],
      language: ['eng'],
      date: [],
    });
    expect(ops).toEqual([
      { op: 'add', path: '/title', value: 'New' },
      { op: 'remove', path: '/creator' },
      { op: 'add', path: '/language', value: 'eng' },
    ]);
    expect(changes.map((c) => c.key)).toEqual(['title', 'creator', 'language']);
  });
  it('treats reordering as a change and sends several values as an array', () => {
    expect(buildPatch(current, { subject: ['b', 'a'] }).ops).toEqual([
      { op: 'add', path: '/subject', value: ['b', 'a'] },
    ]);
  });
  it('never emits an op for a protected key or an unchanged submission', () => {
    expect(buildPatch(current, { addeddate: ['1999-01-01'] }).ops).toEqual([]);
    expect(buildPatch(current, { title: ['Old'] }).ops).toEqual([]);
  });
});

describe('licenseLabel', () => {
  it('names listed licences regardless of scheme, www or trailing slash', () => {
    expect(licenseLabel('https://creativecommons.org/publicdomain/zero/1.0/')).toMatch(/^CC0 1\.0/);
    expect(licenseLabel('http://www.creativecommons.org/licenses/by-sa/4.0')).toMatch(/CC BY-SA/);
    expect(licenseLabel('https://creativecommons.org/licenses/by/4.0/deed.en')).toMatch(/CC BY\)/);
  });
  it('derives a name for other Creative Commons versions', () => {
    expect(licenseLabel('http://creativecommons.org/licenses/by-nc-sa/3.0/us/')).toBe(
      'Creative Commons BY-NC-SA 3.0 (US)',
    );
  });
  it('returns null for anything else', () => {
    expect(licenseLabel('https://example.org/my-licence')).toBeNull();
    expect(licenseLabel('https://creativecommons.org/licenses/evil/4.0/')).toBeNull();
  });
  it('only treats http(s) as linkable', () => {
    expect(isHttpUrl('https://example.org/x')).toBe(true);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('not a url')).toBe(false);
  });
});

describe('cleanHtmlValues (the save path)', () => {
  it('rewrites a submitted description to the tags the item page shows', () => {
    const next = cleanHtmlValues(
      { description: ['old'] },
      {
        title: ['<b>kept as typed</b>'],
        description: [
          '<script>alert(1)</script><p onclick="x()">Hi <span style="font-weight:bold">there</span></p>' +
            '<img src=x onerror=alert(2)><a href="javascript:alert(3)">bad</a> <a href="https://example.org/" target="_blank">ok</a>',
        ],
      },
    );
    expect(next.description).toEqual(['<p>Hi <b>there</b></p>bad <a href="https://example.org/">ok</a>']);
    expect(next.title).toEqual(['<b>kept as typed</b>']); // only HTML fields are touched
  });
  it('leaves a stored value alone, so an untouched description is not rewritten', () => {
    const stored = 'Line one<br>line two<br><font color="red">imported</font>';
    const current = { description: [stored] };
    expect(cleanHtmlValues(current, { description: [stored] }).description).toEqual([stored]);
    expect(buildPatch(current, cleanHtmlValues(current, { description: [stored], title: ['New'] })).ops).toEqual([
      { op: 'add', path: '/title', value: 'New' },
    ]);
    // …but the same markup with anything changed is cleaned
    expect(cleanHtmlValues(current, { description: [`${stored}!`] }).description).toEqual(['Line one<br />line two<br />imported!']);
  });
  it('keeps plain text as typed and drops a description that shows nothing', () => {
    expect(cleanHtmlValues({}, { description: ['one\ntwo & three'] }).description).toEqual(['one\ntwo & three']);
    expect(cleanHtmlValues({}, { description: ['<div><br></div>', '<script>x</script>'] }).description).toEqual([]);
    expect(buildPatch({ description: ['x'] }, cleanHtmlValues({ description: ['x'] }, { description: ['<p></p>'] })).ops).toEqual([
      { op: 'remove', path: '/description' },
    ]);
  });
});

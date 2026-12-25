import { describe, expect, it } from 'vitest';
import { parsePreset } from './upload-preset';

/**
 * URL-query presetting (slice d) — the archive.org 2013 beta-uploader deep-link. Repeated params
 * and comma-lists both yield multivalued fields; unknown enums fall back to safe defaults.
 */

describe('parsePreset', () => {
  it('reads single-valued fields from a URLSearchParams', () => {
    const p = parsePreset(
      new URLSearchParams(
        'title=Grand+Title&creator=Ada&date=2026-11-12&description=Hi&language=eng&identifier=grand-title',
      ),
    );
    expect(p.title).toBe('Grand Title');
    expect(p.creator).toBe('Ada');
    expect(p.date).toBe('2026-11-12');
    expect(p.description).toBe('Hi');
    expect(p.language).toBe('eng');
    expect(p.identifier).toBe('grand-title');
  });

  it('keeps a known mediatype and drops an unknown one', () => {
    expect(parsePreset(new URLSearchParams('mediatype=texts')).mediatype).toBe('texts');
    expect(parsePreset(new URLSearchParams('mediatype=bogus')).mediatype).toBe('');
  });

  it('validates visibility, defaulting unknown to public', () => {
    expect(parsePreset(new URLSearchParams('visibility=private')).visibility).toBe('private');
    expect(parsePreset(new URLSearchParams('visibility=unlisted')).visibility).toBe('unlisted');
    expect(parsePreset(new URLSearchParams('visibility=secret')).visibility).toBe('public');
    expect(parsePreset(new URLSearchParams('')).visibility).toBe('public');
  });

  it('collects repeated subject params (and the keywords alias), de-duplicated', () => {
    const p = parsePreset(new URLSearchParams('subject=a&subject=b&keywords=c'));
    expect(p.subjects).toEqual(['a', 'b', 'c']);
  });

  it('splits comma-separated subject/collection values', () => {
    const p = parsePreset(new URLSearchParams('subject=a,b,c&collection=one,two'));
    expect(p.subjects).toEqual(['a', 'b', 'c']);
    expect(p.collections).toEqual(['one', 'two']);
  });

  it('accepts the Next searchParams object shape (arrays for repeated keys)', () => {
    const p = parsePreset({
      title: 'From Object',
      subject: ['x', 'y'],
      collection: 'solo',
      mediatype: 'image',
    });
    expect(p.title).toBe('From Object');
    expect(p.subjects).toEqual(['x', 'y']);
    expect(p.collections).toEqual(['solo']);
    expect(p.mediatype).toBe('image');
  });

  it('accepts the license alias for licenseurl', () => {
    expect(parsePreset(new URLSearchParams('license=https://x/y')).licenseurl).toBe('https://x/y');
    expect(parsePreset(new URLSearchParams('licenseurl=https://a/b')).licenseurl).toBe(
      'https://a/b',
    );
  });

  it('returns empty defaults for an empty query', () => {
    const p = parsePreset({});
    expect(p.title).toBe('');
    expect(p.subjects).toEqual([]);
    expect(p.collections).toEqual([]);
    expect(p.visibility).toBe('public');
  });
});

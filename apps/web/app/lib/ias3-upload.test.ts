import { describe, expect, it } from 'vitest';
import {
  buildMetadataMap,
  deriveIdentifier,
  encodeMetaValue,
  isReservedIdentifier,
  isValidIdentifier,
  lowAuthHeader,
  metaHeaderName,
  metadataToIas3Headers,
  needsQuote,
  pythonQuote,
  sanitizeFilename,
  slugify,
  STORAGE_DOWN,
  storageDown,
} from './ias3-upload';

/**
 * Unit coverage for the browser-upload → ias3 wire mapping (slice d). The contract matched here is
 * apps/api's decoder (`apps/api/src/ias3/headers.ts`, regex `/^x-archive-(meta|filemeta)(\d{2,})-`)
 * and the `internetarchive` 5.12.1 client's `_add_metadata_headers` / `needs_quote`. No DB, no env.
 */

describe('metadata value encoding (needs_quote + uri(quote(...)))', () => {
  it('leaves plain ASCII-without-whitespace values verbatim', () => {
    expect(needsQuote('texts')).toBe(false);
    expect(encodeMetaValue('texts')).toBe('texts');
    expect(encodeMetaValue('https://creativecommons.org/licenses/by/4.0/')).toBe(
      'https://creativecommons.org/licenses/by/4.0/',
    );
  });

  it('wraps whitespace values in uri(...) with %20 for the space', () => {
    expect(needsQuote('My Item')).toBe(true);
    expect(encodeMetaValue('My Item')).toBe('uri(My%20Item)');
  });

  it('wraps non-ASCII values and percent-encodes the UTF-8 bytes', () => {
    // é = U+00E9 → UTF-8 C3 A9
    expect(needsQuote('café')).toBe(true);
    expect(encodeMetaValue('café')).toBe('uri(caf%C3%A9)');
  });

  it('matches urllib.parse.quote(safe=/): slashes stay, other punctuation escapes only when quoted', () => {
    // No whitespace / non-ASCII ⇒ not quoted at all, even with special chars.
    expect(encodeMetaValue('a/b?c&d')).toBe('a/b?c&d');
    // With whitespace it IS quoted: `/` stays, space → %20, `?`/`&` escape.
    expect(pythonQuote('a /b?c')).toBe('a%20/b%3Fc');
  });

  it('round-trips through apps/api decodeMetaValue semantics (decodeURIComponent of inner)', () => {
    const encoded = encodeMetaValue('naïve title / draft');
    const inner = /^uri\((.*)\)$/s.exec(encoded)![1];
    expect(decodeURIComponent(inner)).toBe('naïve title / draft');
  });
});

describe('metadata header names (x-archive-meta{NN}-{key})', () => {
  it('zero-pads the index to 2 digits', () => {
    expect(metaHeaderName('subject', 0)).toBe('x-archive-meta00-subject');
    expect(metaHeaderName('subject', 1)).toBe('x-archive-meta01-subject');
    expect(metaHeaderName('subject', 11)).toBe('x-archive-meta11-subject');
  });

  it('doubles underscores in the key to -- (ia client replace("_","--"))', () => {
    expect(metaHeaderName('scanner_note', 0)).toBe('x-archive-meta00-scanner--note');
  });
});

describe('metadataToIas3Headers', () => {
  it('numbers repeated subject/collection values per-key from 00', () => {
    const headers = metadataToIas3Headers({
      subject: ['history', 'maps', 'europe'],
      collection: ['opensource', 'maps_coll'],
    });
    expect(headers['x-archive-meta00-subject']).toBe('history');
    expect(headers['x-archive-meta01-subject']).toBe('maps');
    expect(headers['x-archive-meta02-subject']).toBe('europe');
    expect(headers['x-archive-meta00-collection']).toBe('opensource');
    expect(headers['x-archive-meta01-collection']).toBe('maps_coll');
  });

  it('uri()-encodes values that need quoting and leaves plain ones alone', () => {
    const headers = metadataToIas3Headers({
      title: ['A Grand Title'],
      creator: ['José Martí'],
      licenseurl: ['https://creativecommons.org/publicdomain/zero/1.0/'],
    });
    expect(headers['x-archive-meta00-title']).toBe('uri(A%20Grand%20Title)');
    expect(headers['x-archive-meta00-creator']).toBe('uri(Jos%C3%A9%20Mart%C3%AD)');
    expect(headers['x-archive-meta00-licenseurl']).toBe(
      'https://creativecommons.org/publicdomain/zero/1.0/',
    );
  });

  it('skips empty values', () => {
    const headers = metadataToIas3Headers({ subject: ['', 'kept', ''] });
    // Empty values are skipped, but the index reflects authored position (map is pre-trimmed in
    // buildMetadataMap; here we assert the raw mapping does not emit empty headers).
    expect(headers['x-archive-meta00-subject']).toBeUndefined();
    expect(headers['x-archive-meta01-subject']).toBe('kept');
  });
});

describe('buildMetadataMap', () => {
  it('trims, drops empties, and preserves repeated order', () => {
    const map = buildMetadataMap({
      title: '  Hello  ',
      description: '',
      creator: 'Ada',
      subject: ['  a ', '', 'b'],
      collection: ['c1', '  '],
      mediatype: 'texts',
    });
    expect(map).toEqual({
      title: ['Hello'],
      mediatype: ['texts'],
      creator: ['Ada'],
      subject: ['a', 'b'],
      collection: ['c1'],
    });
  });

  it('end-to-end: buildMetadataMap → headers numbers trimmed repeated subjects correctly', () => {
    const headers = metadataToIas3Headers(
      buildMetadataMap({ title: 'T', subject: ['one', '', 'two', 'three'] }),
    );
    expect(headers['x-archive-meta00-title']).toBe('T');
    expect(headers['x-archive-meta00-subject']).toBe('one');
    expect(headers['x-archive-meta01-subject']).toBe('two');
    expect(headers['x-archive-meta02-subject']).toBe('three');
  });
});

describe('identifier validation + derivation', () => {
  it('accepts valid IA identifiers and rejects invalid ones', () => {
    expect(isValidIdentifier('my-item_1.0')).toBe(true);
    expect(isValidIdentifier('@user-item')).toBe(true);
    expect(isValidIdentifier('ab')).toBe(false); // too short
    expect(isValidIdentifier('-leading')).toBe(false); // may not start with -
    expect(isValidIdentifier('_leading')).toBe(false);
    expect(isValidIdentifier('.leading')).toBe(false);
    expect(isValidIdentifier('has space')).toBe(false);
    expect(isValidIdentifier('a'.repeat(101))).toBe(false); // too long
  });

  it('flags reserved identifiers', () => {
    expect(isReservedIdentifier('search')).toBe(true);
    expect(isReservedIdentifier('DETAILS')).toBe(true);
    expect(isReservedIdentifier('my-item')).toBe(false);
  });

  it('slugifies titles into valid identifiers (diacritics stripped, non-alnum → -)', () => {
    expect(slugify('Café Society: A History!')).toBe('cafe-society-a-history');
    expect(isValidIdentifier(slugify('Café Society: A History!'))).toBe(true);
    expect(slugify('  ...  ')).toBe('');
  });

  it('uses an explicit identifier when valid', () => {
    expect(deriveIdentifier('My-Item_1', 'ignored title')).toEqual({ identifier: 'My-Item_1' });
  });

  it('rejects an explicit invalid identifier with a readable error', () => {
    const r = deriveIdentifier('_bad', 'Some Title');
    expect(r.identifier).toBeUndefined();
    expect(r.error).toMatch(/Invalid identifier/);
  });

  it('derives from the title when no explicit identifier is given', () => {
    expect(deriveIdentifier('', 'The Great Gatsby')).toEqual({ identifier: 'the-great-gatsby' });
    expect(deriveIdentifier(undefined, 'The Great Gatsby')).toEqual({
      identifier: 'the-great-gatsby',
    });
  });

  it('errors when neither an identifier nor a usable title is given', () => {
    const r = deriveIdentifier('', '   !!!  ');
    expect(r.identifier).toBeUndefined();
    expect(r.error).toMatch(/Could not derive/);
  });
});

describe('ias3 auth + filename helpers', () => {
  it('builds the LOW auth header', () => {
    expect(lowAuthHeader('AK123', 'SECRET456')).toBe('LOW AK123:SECRET456');
  });

  it('reduces a filename to a safe single segment (no traversal)', () => {
    expect(sanitizeFilename('photo.jpg')).toBe('photo.jpg');
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('sub/dir/file.txt')).toBe('file.txt');
    expect(sanitizeFilename('..')).toBe('file');
    expect(sanitizeFilename('')).toBe('file');
  });
});

describe('storageDown', () => {
  it('is the items service saying its storage is down, not that uploads come too fast', () => {
    const r = (status: number, headers: Record<string, string> = {}) => new Response('', { status, headers });
    expect(storageDown(r(503, { 'x-ia-storage': 'unavailable' }))).toBe(true);
    expect(storageDown(r(503))).toBe(false); // SlowDown: the rate limit
    expect(storageDown(r(500, { 'x-ia-storage': 'unavailable' }))).toBe(false);
    expect(STORAGE_DOWN).toContain('storage is unavailable');
  });
});

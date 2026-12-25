import { describe, expect, it } from 'vitest';
import {
  containsEmailAddress,
  emailLocalPart,
  findEmailAddresses,
  isEmailAddress,
  scrubMetadataEmails,
} from './pii.js';
import type { MetadataMap } from './domain.js';

describe('isEmailAddress', () => {
  it('matches a bare email (the archive.org uploader stamp shape)', () => {
    expect(isEmailAddress('user@example.com')).toBe(true);
    expect(isEmailAddress('jane.doe+tag@sub.example.co.uk')).toBe(true);
    expect(isEmailAddress('a_b-c%d@example.org')).toBe(true);
  });

  it('tolerates surrounding whitespace but requires the WHOLE value to be the email', () => {
    expect(isEmailAddress('  user@example.com  ')).toBe(true);
    expect(isEmailAddress('contact: user@example.com')).toBe(false);
    expect(isEmailAddress('user@example.com and more')).toBe(false);
  });

  it('rejects non-emails and near-misses (no TLD, no @, trailing dot)', () => {
    expect(isEmailAddress('Jane Doe')).toBe(false);
    expect(isEmailAddress('not-an-email')).toBe(false);
    expect(isEmailAddress('user@localhost')).toBe(false);
    expect(isEmailAddress('user@example.')).toBe(false);
    expect(isEmailAddress('@example.com')).toBe(false);
    expect(isEmailAddress('')).toBe(false);
    expect(isEmailAddress('https://example.com/a@b')).toBe(false);
  });
});

describe('containsEmailAddress / findEmailAddresses', () => {
  it('detects an email embedded in free text or IA curation brackets', () => {
    expect(containsEmailAddress('Questions? write me at jane@example.com today')).toBe(true);
    expect(containsEmailAddress('[curator]redacted@example.com[/curator][date]2014[/date]')).toBe(
      true,
    );
    expect(containsEmailAddress('a public domain audiobook')).toBe(false);
  });

  it('returns every email found, in order', () => {
    expect(findEmailAddresses('to a@x.com, cc b@y.org')).toEqual(['a@x.com', 'b@y.org']);
    expect(findEmailAddresses('no address here')).toEqual([]);
  });

  it('is not stateful across calls (no shared regex lastIndex bug)', () => {
    expect(containsEmailAddress('x@y.com')).toBe(true);
    expect(containsEmailAddress('x@y.com')).toBe(true);
  });
});

describe('emailLocalPart', () => {
  it('returns the handle before @ for an exact email', () => {
    expect(emailLocalPart('jdoe@example.com')).toBe('jdoe');
    expect(emailLocalPart('  jdoe@example.com ')).toBe('jdoe');
  });
  it('returns undefined for a non-email', () => {
    expect(emailLocalPart('Jane Doe')).toBeUndefined();
    expect(emailLocalPart('contact jdoe@example.com now')).toBeUndefined();
  });
});

describe('scrubMetadataEmails', () => {
  it('drops a value that is exactly an email (default mode), reporting the key', () => {
    const map: MetadataMap = {
      uploader: ['user@example.com'],
      title: ['In Chancery'],
    };
    const { metadata, redactedKeys } = scrubMetadataEmails(map);
    expect(metadata).not.toHaveProperty('uploader'); // key gone once its only value is dropped
    expect(metadata.title).toEqual(['In Chancery']);
    expect(redactedKeys).toEqual(['uploader']);
  });

  it('preserves non-email values and free text that merely CONTAINS an email', () => {
    const map: MetadataMap = {
      creator: ['Jane Doe'],
      description: ['Contact the librarian at help@example.org for access.'],
      subject: ['history', 'law'],
    };
    const { metadata, redactedKeys } = scrubMetadataEmails(map);
    expect(metadata).toEqual(map); // nothing changed — only EXACT-email values are scrubbed by default
    expect(redactedKeys).toEqual([]);
  });

  it('scrubs only the email entries of a multivalued field, keeping the rest', () => {
    const map: MetadataMap = {
      contributor: ['Jane Doe', 'jdoe@example.com', 'John Roe'],
    };
    const { metadata, redactedKeys } = scrubMetadataEmails(map);
    expect(metadata.contributor).toEqual(['Jane Doe', 'John Roe']);
    expect(redactedKeys).toEqual(['contributor']);
  });

  it('localpart mode keeps the handle instead of dropping', () => {
    const map: MetadataMap = { uploader: ['jdoe@example.com'] };
    const { metadata } = scrubMetadataEmails(map, { mode: 'localpart' });
    expect(metadata.uploader).toEqual(['jdoe']);
  });

  it('does not mutate the input map', () => {
    const map: MetadataMap = { uploader: ['user@example.com'] };
    scrubMetadataEmails(map);
    expect(map.uploader).toEqual(['user@example.com']);
  });
});

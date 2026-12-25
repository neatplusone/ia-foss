import { describe, expect, it } from 'vitest';
import {
  COMMUNITY_COLLECTIONS,
  communityCollectionFor,
  identifierProblem,
  imageProblem,
  suggestIdentifier,
  validateCollection,
} from './collection-create';

describe('suggestIdentifier', () => {
  it('turns a title into a lowercase hyphenated identifier', () => {
    expect(suggestIdentifier('Old Radio Shows!')).toBe('old-radio-shows');
    expect(suggestIdentifier('  Café  Zürich — 1920s ')).toBe('cafe-zurich-1920s');
    expect(suggestIdentifier('!!!')).toBe('');
  });

  it('never exceeds 100 characters or ends in a hyphen', () => {
    const id = suggestIdentifier(`${'a'.repeat(99)} b c`);
    expect(id.length).toBeLessThanOrEqual(100);
    expect(id.endsWith('-')).toBe(false);
  });
});

describe('identifierProblem', () => {
  it('accepts ordinary identifiers', () => {
    expect(identifierProblem('old-radio-shows')).toBeNull();
    expect(identifierProblem('My_Shelf.2')).toBeNull();
  });

  it('rejects too short, badly started, spaced and site names', () => {
    expect(identifierProblem('ab')).toMatch(/3 to 100/);
    expect(identifierProblem('-shelf')).toMatch(/3 to 100/);
    expect(identifierProblem('my shelf')).toMatch(/3 to 100/);
    expect(identifierProblem('@someone')).toMatch(/3 to 100/);
    expect(identifierProblem('Search')).toMatch(/site uses itself/);
  });
});

describe('validateCollection', () => {
  it('requires a title', () => {
    expect(validateCollection({ title: '  ' })).toEqual({
      ok: false,
      error: 'Give your collection a title.',
    });
  });

  it('suggests the identifier from the title when none is given', () => {
    expect(validateCollection({ title: 'Old Radio Shows', description: ' Hi ' })).toEqual({
      ok: true,
      value: { title: 'Old Radio Shows', identifier: 'old-radio-shows', description: 'Hi' },
    });
  });

  it('keeps an explicit identifier and validates it', () => {
    const ok = validateCollection({ title: 'Shows', identifier: ' Radio_1 ' });
    expect(ok.ok && ok.value.identifier).toBe('Radio_1');
    expect(validateCollection({ title: 'Shows', identifier: 'a b' }).ok).toBe(false);
  });

  it('asks for an identifier when the title gives none', () => {
    expect(validateCollection({ title: '日本' })).toEqual({
      ok: false,
      error: 'Enter an identifier for your collection.',
    });
  });

  it('keeps only the formatting a collection page shows in the description', () => {
    const checked = validateCollection({
      title: 'Shows',
      description: '<div onclick="x()">About <font size="4">this</font></div><script>alert(1)</script><iframe src="x"></iframe>',
    });
    expect(checked.ok && checked.value.description).toBe('<div>About <big>this</big></div>');
    const plain = validateCollection({ title: 'Shows', description: 'one\ntwo & three' });
    expect(plain.ok && plain.value.description).toBe('one\ntwo & three');
  });

  it('rejects an over-long title or description', () => {
    expect(validateCollection({ title: 'x'.repeat(201) }).ok).toBe(false);
    expect(validateCollection({ title: 'Shows', description: 'x'.repeat(20_001) }).ok).toBe(false);
  });
});

describe('imageProblem', () => {
  it('accepts pictures and rejects other files, empty files and huge ones', () => {
    expect(imageProblem({ name: 'cover.PNG', size: 10 })).toBeNull();
    expect(imageProblem({ name: 'cover.svg', size: 10 })).toMatch(/JPEG, PNG, GIF or WebP/);
    expect(imageProblem({ name: 'notes.txt', size: 10 })).toMatch(/JPEG, PNG, GIF or WebP/);
    expect(imageProblem({ name: 'cover.jpg', size: 0 })).toMatch(/empty/);
    expect(imageProblem({ name: 'cover.jpg', size: 11 * 1024 * 1024 })).toMatch(/too large/);
  });
});

describe('community collections', () => {
  it('has one for every upload type', () => {
    expect(communityCollectionFor('texts').identifier).toBe('opensource');
    expect(communityCollectionFor('audio').title).toBe('Community Audio');
    expect(communityCollectionFor('movies').identifier).toBe('opensource_movies');
    expect(communityCollectionFor('image').identifier).toBe('opensource_image');
    expect(communityCollectionFor('software').identifier).toBe('open_source_software');
    expect(communityCollectionFor('data').identifier).toBe('opensource_media');
    expect(communityCollectionFor('web').identifier).toBe('opensource_media');
    expect(COMMUNITY_COLLECTIONS).toHaveLength(6);
  });
});

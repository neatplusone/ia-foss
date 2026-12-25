import { describe, expect, it } from 'vitest';
import { canFilterBy, clauseFor, hasClause, splitClauses, toggleClause } from './query-clauses';

describe('query clauses', () => {
  it('writes clauses the way archive.org does', () => {
    expect(clauseFor('subject', 'Science fiction')).toBe('subject:"Science fiction"');
    expect(canFilterBy('say "hi"')).toBe(false); // not offered: it could not be matched back
    expect(clauseFor('year', '1865')).toBe('year:1865');
    expect(clauseFor('collection', 'demo-library')).toBe('collection:demo-library');
  });

  it('adds a clause to free text and to an empty search, and removes it again', () => {
    expect(toggleClause('', 'subject', 'Maps')).toBe('subject:"Maps"');
    const added = toggleClause('alice', 'creator', 'Lewis Carroll');
    expect(added).toBe('alice AND creator:"Lewis Carroll"');
    expect(hasClause(added, 'creator', 'lewis carroll')).toBe(true);
    expect(toggleClause(added, 'creator', 'Lewis Carroll')).toBe('alice');
    expect(toggleClause('subject:"Maps"', 'subject', 'Maps')).toBe('');
  });

  it('removes a filter however it was typed, and treats collection ids exactly', () => {
    expect(toggleClause('(subject:"Maps" AND year:1999)', 'subject', 'maps')).toBe('year:1999');
    expect(toggleClause('subject:Maps', 'subject', 'Maps')).toBe('');
    expect(toggleClause('creator:(lewis carroll) AND alice', 'creator', 'Lewis Carroll')).toBe('alice');
    expect(hasClause('collection:Demo', 'collection', 'demo')).toBe(false);
    expect(hasClause('collection:demo', 'collection', 'demo')).toBe(true);
    expect(toggleClause('a' + ' '.repeat(20000) + 'b', 'year', '1999')).toContain('year:1999');
  });

  it('does not split inside quotes; opens a parenthesised list', () => {
    expect(splitClauses('subject:"Salt AND Pepper" AND year:1999')).toEqual(['subject:"Salt AND Pepper"', 'year:1999']);
    expect(splitClauses('(a AND b) AND year:1999')).toEqual(['a', 'b', 'year:1999']);
    expect(hasClause('subject:"Salt AND Pepper"', 'subject', 'Pepper')).toBe(false);
  });
});

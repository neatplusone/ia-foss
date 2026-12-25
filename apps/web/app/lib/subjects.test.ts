import { describe, expect, it } from 'vitest';
import { subjectParts } from './subjects';

describe('subjectParts', () => {
  it('splits a value holding several topics, as archive.org does', () => {
    expect(subjectParts(['BBC Click; tech show;'])).toEqual(['BBC Click', 'tech show']);
  });
  it('keeps plain values, drops blanks and repeats, keeps the order', () => {
    expect(subjectParts(['maps', ' ; ', 'street view; maps', 'Lithuania'])).toEqual(['maps', 'street view', 'Lithuania']);
  });
  it('trims only the spaces the items service trims', () => {
    expect(subjectParts(['BBC Click;\u00a0tech show;'])).toEqual(['BBC Click', '\u00a0tech show']);
  });
  it('leaves commas alone', () => {
    expect(subjectParts(['history, Europe'])).toEqual(['history, Europe']);
  });
});

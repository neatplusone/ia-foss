import { describe, expect, it } from 'vitest';
import { collectionName } from './collection-name';

describe('the name shown for a collection without a page here', () => {
  it('names the collections uploads usually land in', () => {
    expect(collectionName('opensource_audio')).toBe('Community Audio');
    expect(collectionName('cdrom_contributions')).toBe('CD-ROM User Contributions');
    expect(collectionName(' Community ')).toBe('Community Collections');
  });
  it('shows anything else as written', () => {
    expect(collectionName('my-own-collection')).toBe('my-own-collection');
    expect(collectionName('')).toBe('');
    expect(collectionName('constructor')).toBe('constructor');
  });
});

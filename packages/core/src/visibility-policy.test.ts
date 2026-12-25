import { describe, expect, it } from 'vitest';
import { allowedVisibilities, defaultVisibility, isVisibilityAllowed } from './visibility-policy.js';

describe('which visibilities an archive allows', () => {
  it('allows all three, public first, when nothing is set', () => {
    expect(allowedVisibilities({})).toEqual(['public', 'unlisted', 'private']);
    expect(defaultVisibility({})).toBe('public');
  });
  it('keeps the listed ones in the order written; the first is the default', () => {
    const env = { IA_ITEM_VISIBILITY: ' Private , public,private ' };
    expect(allowedVisibilities(env)).toEqual(['private', 'public']);
    expect(defaultVisibility(env)).toBe('private');
    expect(isVisibilityAllowed('unlisted', env)).toBe(false);
    expect(isVisibilityAllowed('public', env)).toBe(true);
  });
  it('can force a single one', () => {
    expect(allowedVisibilities({ IA_ITEM_VISIBILITY: 'public' })).toEqual(['public']);
  });
  it('ignores misspellings, and a setting with nothing usable restricts nothing', () => {
    expect(allowedVisibilities({ IA_ITEM_VISIBILITY: 'public,secret' })).toEqual(['public']);
    expect(allowedVisibilities({ IA_ITEM_VISIBILITY: 'everything' })).toHaveLength(3);
  });
});

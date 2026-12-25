import { describe, expect, it } from 'vitest';
import { webFileMode } from './web-file-mode';

describe('where files added on the import page go', () => {
  it('straight to the Wayback unless the operator chose items', () => {
    expect(webFileMode({})).toBe('wayback');
    expect(webFileMode({ IA_WEB_FILE_IMPORT: 'wayback' })).toBe('wayback');
    expect(webFileMode({ IA_WEB_FILE_IMPORT: ' Item ' })).toBe('item');
    expect(webFileMode({ IA_WEB_FILE_IMPORT: 'nonsense' })).toBe('wayback');
  });
});

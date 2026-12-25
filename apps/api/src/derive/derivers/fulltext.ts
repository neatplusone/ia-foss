import type { Deriver, DeriveContext, DeriveInput, DerivedOutput } from '@ia-foss/core';
import { FULLTEXT_FILENAME } from '../names.js';

export { FULLTEXT_FILENAME };

/**
 * Full-text deriver (archive.org parity: `__ia_fulltext.txt`). For a TEXTS item whose ORIGINAL is a
 * `.txt` / `text/plain` file, it emits a normalized UTF-8 copy as the item's searchable full text.
 *
 * MVP scope (CONTRACT §8): ONLY plain text. PDF/DjVu/image OCR → text is explicitly out of scope and
 * skipped (`appliesTo` returns false for non-text sources), so this deriver never shells out to an
 * OCR/extractor. Pure Buffer transform — no native deps — so it is trivially unit-testable.
 */

function extOf(name: string): string {
  const base = name.split('/').pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

function isPlainText(input: DeriveInput): boolean {
  if (extOf(input.filename) === 'txt') return true;
  const fmt = (input.format ?? '').toLowerCase();
  return fmt === 'text' || fmt === 'text/plain' || fmt.includes('text/plain');
}

export const fulltextDeriver: Deriver = {
  module: 'fulltext',
  moduleVersion: '1.0.0',

  appliesTo(input: DeriveInput): boolean {
    if (input.mediatype !== 'texts') return false;
    if (input.filename === FULLTEXT_FILENAME) return false;
    return isPlainText(input);
  },

  async run(input: DeriveInput, ctx: DeriveContext): Promise<DerivedOutput[]> {
    const original = await ctx.readOriginal();
    // Normalize: decode as UTF-8, strip a leading BOM, and collapse CRLF/CR to LF so the stored
    // full text is canonical regardless of the source's line endings / byte-order mark.
    let text = original.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    text = text.replace(/\r\n?/g, '\n');
    const bytes = Buffer.from(text, 'utf8');
    ctx.log?.('fulltext derived', { identifier: input.identifier, bytes: bytes.length });
    return [{ filename: FULLTEXT_FILENAME, bytes, format: 'Text' }];
  },
};

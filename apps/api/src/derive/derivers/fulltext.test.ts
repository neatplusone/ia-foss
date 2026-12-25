import { describe, expect, it } from 'vitest';
import type { DeriveContext, DeriveInput } from '@ia-foss/core';
import { FULLTEXT_FILENAME, fulltextDeriver } from './fulltext.js';

/** Full-text deriver unit tests: `appliesTo` gating (plain text only) + UTF-8/newline normalization. */

const baseInput = (over: Partial<DeriveInput>): DeriveInput => ({
  identifier: 'book',
  filename: 'book.txt',
  mediatype: 'texts',
  sha256: 'b'.repeat(64),
  size: 10n,
  ...over,
});

function ctxFor(bytes: Buffer): DeriveContext {
  return { readOriginal: async () => bytes };
}

describe('fulltextDeriver.appliesTo', () => {
  it('applies to a .txt original in a texts item', () => {
    expect(fulltextDeriver.appliesTo(baseInput({ filename: 'book.txt' }))).toBe(true);
  });

  it('applies to a text/plain original even without a .txt extension', () => {
    expect(
      fulltextDeriver.appliesTo(baseInput({ filename: 'README', format: 'text/plain' })),
    ).toBe(true);
    expect(fulltextDeriver.appliesTo(baseInput({ filename: 'README', format: 'Text' }))).toBe(true);
  });

  it('does not apply to non-texts mediatypes, PDFs (out of scope), or the fulltext itself', () => {
    expect(fulltextDeriver.appliesTo(baseInput({ mediatype: 'image' }))).toBe(false);
    expect(fulltextDeriver.appliesTo(baseInput({ filename: 'book.pdf', format: 'PDF' }))).toBe(
      false,
    );
    expect(fulltextDeriver.appliesTo(baseInput({ filename: FULLTEXT_FILENAME }))).toBe(false);
  });
});

describe('fulltextDeriver.run', () => {
  it('copies text, stripping a BOM and normalizing CRLF/CR to LF', async () => {
    const original = Buffer.from('﻿line one\r\nline two\rline three\n', 'utf8');
    const outputs = await fulltextDeriver.run(baseInput({}), ctxFor(original));

    expect(outputs).toHaveLength(1);
    const out = outputs[0]!;
    expect(out.filename).toBe(FULLTEXT_FILENAME);
    expect(out.format).toBe('Text');
    expect(out.bytes.toString('utf8')).toBe('line one\nline two\nline three\n');
    // BOM removed.
    expect(out.bytes[0]).not.toBe(0xef);
  });

  it('preserves non-ASCII UTF-8 content', async () => {
    const original = Buffer.from('héllo — 世界\n', 'utf8');
    const outputs = await fulltextDeriver.run(baseInput({}), ctxFor(original));
    expect(outputs[0]!.bytes.toString('utf8')).toBe('héllo — 世界\n');
  });
});

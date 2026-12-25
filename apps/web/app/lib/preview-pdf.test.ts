import { describe, expect, it } from 'vitest';
import { pickPdf, pickPdfText, pickPreview, readerDownloads } from './preview';

const book = [
  { name: 'book_text.pdf', format: 'Additional Text PDF', source: 'derivative', size: '1017011' },
  { name: 'book.pdf', format: 'Image Container PDF', source: 'original', size: '6541368' },
  { name: 'cover.jpg', format: 'JPEG', source: 'original' },
];

describe('which PDF the reader shows', () => {
  it('shows the uploaded PDF, not the squeezed searchable copy made from it', () => {
    expect(pickPdf(book)?.name).toBe('book.pdf');
    expect(pickPreview('texts', book)).toEqual({ kind: 'pdf', file: book[1] });
  });

  it('takes the words from the searchable copy of the same book', () => {
    expect(pickPdfText(book, book[1]!)?.name).toBe('book_text.pdf');
    expect(pickPdfText([{ name: 'other_text.pdf' }, { name: 'book.pdf' }], { name: 'book.pdf' })).toBeNull();
  });

  it('falls back to the copy when it is all there is, with no second file', () => {
    const only = [{ name: 'book_text.pdf', source: 'derivative' }];
    expect(pickPdf(only)?.name).toBe('book_text.pdf');
    expect(pickPdfText(only, only[0]!)).toBeNull();
  });

  it('keeps file order among uploaded PDFs and copes with no PDF', () => {
    expect(pickPdf([{ name: 'b.pdf' }, { name: 'a.pdf' }])?.name).toBe('b.pdf');
    expect(pickPdf([{ name: 'a.txt' }])).toBeNull();
    expect(pickPdf(undefined)).toBeNull();
  });

  it('offers the book in its forms, not every file of the item', () => {
    const files = [...book, { name: '__ia_thumb.jpg' }, { name: 'png/1.png' }, { name: 'book.epub' }];
    expect(readerDownloads(files, book[1]!).map((d) => [d.label, d.file.name])).toEqual([
      ['PDF', 'book.pdf'],
      ['PDF with text', 'book_text.pdf'],
      ['EPUB', 'book.epub'],
    ]);
    expect(readerDownloads([{ name: 'a.pdf' }], { name: 'a.pdf' }).map((d) => d.label)).toEqual(['PDF']);
  });
});

import { describe, expect, it } from 'vitest';
import { pageTitle, previewText } from './page-title';

describe('page titles', () => {
  it('joins the parts archive.org-style and ends with the site name', () => {
    expect(pageTitle('Alice', 'Lewis Carroll')).toBe('Alice : Lewis Carroll — IA FOSS');
    expect(pageTitle('  Spaced \n title ', undefined, '')).toBe('Spaced title — IA FOSS');
    expect(pageTitle()).toBe('IA FOSS');
    expect(pageTitle('x'.repeat(300)).length).toBeLessThan(140);
  });

  it('turns a description with markup into short plain text', () => {
    expect(previewText('<p>Hello <b>world</b> &amp; more</p>')).toBe('Hello world & more');
    expect(previewText('<script>alert(1)</script>')).toBe('alert(1)');
    expect(previewText('   ')).toBeUndefined();
    expect(previewText('a'.repeat(500))!.length).toBe(200);
  });
});

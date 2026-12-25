import { describe, expect, it } from 'vitest';
import { isWebFile, newItemFor, nextSlug, stemOf, webFileLine } from './web-file';

describe('captures made elsewhere', () => {
  it('takes .warc, .warc.gz and .wacz only', () => {
    expect(['a.warc', 'a.WARC.GZ', 'b.wacz'].every(isWebFile)).toBe(true);
    expect(['a.gz', 'a.zip', 'a.wacz.partial', 'warc'].some(isWebFile)).toBe(false);
  });
  it('names the new item after the first file', () => {
    expect(stemOf('swarmtraces-2026-11-28.wacz')).toBe('swarmtraces-2026-11-28');
    expect(stemOf('crawl.warc.gz')).toBe('crawl');
    expect(newItemFor(['Swarm Traces 2026.wacz', 'x.warc'])).toEqual({ title: 'Swarm Traces 2026', slug: 'swarm-traces-2026' });
    expect(newItemFor(['a.warc']).slug.length).toBeGreaterThanOrEqual(3);
  });
  it('tries name-2, name-3… then a random ending, within 100 characters', () => {
    expect(nextSlug('site', 1)).toBe('site-2');
    expect(nextSlug('x'.repeat(100), 2)).toHaveLength(100);
    expect(nextSlug('site', 7)).toMatch(/^site-[a-z0-9]+$/);
  });
  it('says how the file is getting on', () => {
    expect(webFileLine({ state: 'published', pages: 12, note: null }, 0)).toEqual({ text: '12 pages added to the Wayback', done: true, failed: false });
    expect(webFileLine({ state: 'published', pages: 1, note: null }, 0).text).toBe('1 page added to the Wayback');
    expect(webFileLine({ state: 'failed', pages: null, note: 'no web pages were found in this file' }, 0)).toMatchObject({ done: true, failed: true });
    expect(webFileLine({ state: 'indexing', pages: null, note: null }, 0).done).toBe(false);
    expect(webFileLine({ state: null, pages: null, note: null }, 10_000).done).toBe(false);
    expect(webFileLine({ state: null, pages: null, note: null }, 120_000)).toMatchObject({ done: true, failed: true });
  });
});

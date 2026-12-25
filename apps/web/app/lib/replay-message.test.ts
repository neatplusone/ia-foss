import { describe, expect, it } from 'vitest';
import {
  replayLocationFrom,
  replayPath,
  replayTabTitle,
  replayTitleAddress,
  replayTitleFrom,
} from './replay-message';

describe('what an archived page may tell the bar', () => {
  const ok = { wb_type: 'load', ts: '20061118024734', url: 'http://www.example.com/a.php?x=1#top' };
  it('takes an address and a capture time, and drops the fragment', () => {
    const at = replayLocationFrom(ok);
    expect(at).toEqual({ timestamp: '20061118024734', url: 'http://www.example.com/a.php?x=1' });
    expect(replayPath(at!)).toBe('/web/20061118024734/http://www.example.com/a.php?x=1');
  });
  it('drops everything else', () => {
    for (const bad of [
      null, 'load', { ...ok, wb_type: 'cookie' }, { ...ok, ts: '2006' }, { ...ok, ts: 20061118024734 },
      { ...ok, url: 'javascript:alert(1)' }, { ...ok, url: '/admin' }, { ...ok, url: '//evil.example/x' },
      { ...ok, url: 'http://user:pw@example.com/' }, { ...ok, url: `http://example.com/${'a'.repeat(2100)}` },
      { ...ok, url: 'data:text/html,x' },
    ]) {
      expect(replayLocationFrom(bad)).toBeNull();
    }
  });
});

describe('the name of the browser tab over an archived page', () => {
  const rest = 'Wayback Machine — Some Archive';
  it('takes the page\u2019s own title only as cleaned, short text', () => {
    expect(replayTitleFrom({ wb_type: 'load', title: '  StormWatch.example \n News\t' })).toBe('StormWatch.example News');
    expect(replayTitleFrom({ title: 'a\u0000b\u202ec\u2066d\u0085e' })).toBe('a b c d e');
    expect(replayTitleFrom({ title: 'x'.repeat(5000) })).toHaveLength(200);
    expect(replayTitleFrom({ title: `${' '.repeat(900)}late` })).toBe('');
    // Markup stays the text it is; it is only ever given to document.title.
    expect(replayTitleFrom({ title: '<img src=x onerror=alert(1)>' })).toBe('<img src=x onerror=alert(1)>');
    for (const bad of [null, 'title', {}, { title: 7 }, { title: ['a'] }, { title: { toString: () => 'x' } }, { title: '' }, { title: ' \n ' }]) {
      expect(replayTitleFrom(bad)).toBe('');
    }
  });
  it('names an address without its scheme or closing slash, query kept', () => {
    expect(replayTitleAddress('http://www.example.com/')).toBe('www.example.com');
    expect(replayTitleAddress('https:/www.example.com/a/')).toBe('www.example.com/a');
    expect(replayTitleAddress('www.example.com/a.php?x=1&y=2')).toBe('www.example.com/a.php?x=1&y=2');
    expect(replayTitleAddress('http://example.com/my%20page')).toBe('example.com/my page');
    expect(replayTitleAddress('http://example.com/100%')).toBe('example.com/100%');
    expect(replayTitleAddress(`http://example.com/${'a'.repeat(300)}`)).toHaveLength(118);
  });
  it('has one form with a title and without one', () => {
    expect(replayTabTitle('StormWatch.example', 'http://www.stormwatch.example/', rest)).toBe(`StormWatch.example : ${rest}`);
    expect(replayTabTitle('', 'http://www.stormwatch.example/index.php?a=1', rest)).toBe(
      `www.stormwatch.example/index.php?a=1 : ${rest}`,
    );
  });
});

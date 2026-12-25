import { describe, expect, it } from 'vitest';
import { classifyWaybackQuery, mergeSiteHits, searchWords, MAX_WORDS } from './wayback-query';

const kind = (text: string) => classifyWaybackQuery(text).kind;
const words = (text: string) => {
  const q = classifyWaybackQuery(text);
  return q.kind === 'keywords' ? q.words : null;
};

describe('address or search', () => {
  it('keeps real addresses going to the capture lookup', () => {
    for (const address of [
      'example.com',
      'example.com/',
      'example.com/a/b.html?x=1',
      'example.com/my file.html',
      'example.com/*',
      'example.com*',
      'www.example.com:8080/x',
      'http://example.com/',
      'https:/example.com/page', // the router collapses `//`
      'http://intranet',
      'http:/intranet/wiki/Main Page',
      'localhost:3000',
      'intranet/wiki',
      'intranet/',
      'storm*',
      'storm/*',
      'bücher.example',
      'xn--bcher-kva.example',
      '例え.jp/ページ',
      '192.168.0.1',
      '192.168.0.1:8080/admin',
      '[2001:db8::1]',
      '[::1]:8080/x',
      'example.com.',
      'v1.0',
    ]) {
      expect(kind(address), address).toBe('address');
    }
  });

  it('takes a single word as a search, as before', () => {
    expect(words('channel42')).toEqual(['channel42']);
    expect(words('Storm')).toEqual(['storm']);
    expect(words('my-site')).toEqual(['my-site']);
  });

  it('takes several words as a search for every word', () => {
    expect(words('storm games')).toEqual(['storm', 'games']);
    expect(words('  Storm   GAMES  ')).toEqual(['storm', 'games']);
    expect(words('storm\tgames')).toEqual(['storm', 'games']);
    expect(words('storm games storm')).toEqual(['storm', 'games']);
  });

  it('takes anything with a space in the host part as a search, dots or not', () => {
    expect(words('storm.region games')).toEqual(['storm', 'region', 'games']);
    expect(words('what is example.com')).toEqual(['what', 'is', 'example', 'com']);
    expect(words('rock/pop music')).toEqual(['rock', 'pop', 'music']);
    expect(words('storm games/demo')).toEqual(['storm', 'games', 'demo']);
    expect(words('http://storm games')).toEqual(['storm', 'games']);
  });

  it('takes a dotless word that cannot be a host as a search', () => {
    expect(words('foo_bar')).toEqual(['foo', 'bar']);
    expect(words('hello!')).toEqual(['hello']);
    // Nothing the search can take: still a search, with no words.
    expect(words('a')).toEqual([]);
    expect(words('bücher')).toEqual([]);
    expect(words('bücher regal')).toEqual(['regal']);
    expect(words('!!!')).toEqual([]);
  });

  it('leaves out words the search cannot take, and asks about a few at most', () => {
    expect(searchWords('a storm -x- of games')).toEqual(['storm', 'of', 'games']);
    expect(searchWords('--storm-- games')).toEqual(['storm', 'games']);
    expect(searchWords(`ok ${'z'.repeat(64)}`)).toEqual(['ok']);
    expect(searchWords('one two three four five six seven')).toHaveLength(MAX_WORDS);
    // What reaches the search is always its own alphabet.
    for (const w of searchWords('50%_off \\ %25 `rm` <b>bold</b> a%b_c')) expect(w).toMatch(/^[a-z0-9][a-z0-9-]{1,62}$/);
  });
});

describe('one list from one list per word', () => {
  const hit = (host: string, captures: number) => ({ host, captures });
  it('puts sites matching every word first', () => {
    const storm = [hit('stormwatch.example', 1334), hit('bittorrent.stormwatch.example', 55)];
    const games = [hit('games.example', 9000), hit('stormgames.example', 3)];
    const stormAgain = [...storm, hit('stormgames.example', 3)];
    expect(mergeSiteHits([stormAgain, games]).map((h) => h.host)).toEqual([
      'stormgames.example',
      'stormwatch.example',
      'bittorrent.stormwatch.example',
      'games.example',
    ]);
  });
  it('lists a site once, and is the list itself for one word', () => {
    const one = [hit('b.example', 1), hit('a.example', 5)];
    expect(mergeSiteHits([one])).toEqual(one);
    expect(mergeSiteHits([[hit('a.example', 5), hit('a.example', 5)]])).toHaveLength(1);
    expect(mergeSiteHits([])).toEqual([]);
  });
});

describe('the matched parts of a host name', () => {
  it('marks every searched word', async () => {
    const { hostParts } = await import('./wayback-query');
    expect(hostParts('storm-games.example', ['storm', 'games'])).toEqual([
      { text: 'storm', hit: true },
      { text: '-', hit: false },
      { text: 'games', hit: true },
      { text: '.example', hit: false },
    ]);
  });
  it('joins overlapping matches and leaves a name without one whole', async () => {
    const { hostParts } = await import('./wayback-query');
    expect(hostParts('StormWatch.example', ['storm', 'stormwatch'])).toEqual([
      { text: 'StormWatch', hit: true },
      { text: '.example', hit: false },
    ]);
    expect(hostParts('example.com', ['storm'])).toEqual([{ text: 'example.com', hit: false }]);
    expect(hostParts('', ['storm'])).toEqual([]);
  });
});

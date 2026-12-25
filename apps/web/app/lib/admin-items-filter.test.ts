import { describe, expect, it } from 'vitest';
import { Prisma } from '@ia-foss/db';
import {
  activeFilters, filterParams, itemsHref, megabytesToBytes, readDay, readFilter, readMegabytes, sortLinks,
} from './admin-items-filter';
import { itemConditions, itemPageQuery } from './admin-items';

const PLAIN = {
  uploader: '', q: '', kind: '', collection: '', from: '', to: '', visibility: '', state: '',
  min: null, max: null, sort: 'added', dir: 'desc', page: 0, per: 50,
};

describe('reading the address of the items list', () => {
  it('shows everything, newest first, when nothing is asked for', () => {
    expect(readFilter({}, '')).toEqual({ filter: PLAIN, ignored: [] });
  });

  it('takes every filter, together', () => {
    const { filter, ignored } = readFilter(
      {
        q: '  maps ', kind: 'movies', collection: 'the-shelf', from: '2026-01-01', to: '2026-03-31', vis: 'private',
        state: 'unavailable', min: '0.5', max: '2048', sort: 'size', dir: 'asc', page: '3', per: '200',
      },
      'u1',
    );
    expect(ignored).toEqual([]);
    expect(filter).toEqual({
      uploader: 'u1', q: 'maps', kind: 'movies', collection: 'the-shelf', from: '2026-01-01', to: '2026-03-31',
      visibility: 'private', state: 'unavailable', min: 0.5, max: 2048, sort: 'size', dir: 'asc', page: 3, per: 200,
    });
    expect(activeFilters(filter)).toBe(10);
  });

  it('leaves out what it does not know, and says so', () => {
    const { filter, ignored } = readFilter(
      {
        kind: 'movies; DROP TABLE item', collection: '../etc', from: '2026-02-30', to: 'tomorrow', vis: 'secret',
        state: 'darked', min: '-1', max: '1e9', sort: 'i."id"; --', dir: 'sideways', page: '-4', per: '100000',
      },
      'none',
    );
    expect(filter).toEqual({ ...PLAIN, uploader: 'none' });
    expect(ignored).toEqual([
      'the order', 'the kind', 'the collection', 'the “added from” day', 'the “added to” day', 'who can see it',
      'the state', 'the smallest size', 'the largest size',
    ]);
  });

  it('takes the first of a part given twice, and starts each column in its usual direction', () => {
    expect(readFilter({ kind: ['audio', 'texts'], sort: 'title' }, '').filter).toMatchObject({ kind: 'audio', sort: 'title', dir: 'asc' });
    expect(readFilter({ sort: 'size' }, '').filter.dir).toBe('desc');
  });

  it('knows real days and sizes', () => {
    expect(readDay('2024-02-29')).toBe('2024-02-29');
    for (const bad of ['2026-02-29', '2026-13-01', '2026-00-10', '26-01-01', '2026-1-1', '2026-01-01T00:00', '0000-01-01']) expect(readDay(bad)).toBe('');
    expect(readMegabytes('250')).toBe(250);
    expect(readMegabytes('0.5')).toBe(0.5);
    for (const bad of ['', '-1', '1e3', '1.2345', 'abc', '99999999999']) expect(readMegabytes(bad)).toBeNull();
    expect(megabytesToBytes(0.5)).toBe(524288n);
    expect(megabytesToBytes(2048)).toBe(2147483648n);
  });
});

describe('writing the address', () => {
  const f = readFilter({ kind: 'audio', uploader: 'x', from: '2026-01-01', sort: 'size', dir: 'asc', per: '200', page: '2' }, 'u1').filter;

  it('carries every filter, the order and the page size from page to page', () => {
    expect(filterParams(f)).toEqual({ kind: 'audio', uploader: 'u1', from: '2026-01-01', sort: 'size', dir: 'asc', per: '200', page: '2' });
    expect(itemsHref(f, { page: '3' })).toBe('/admin/items?kind=audio&uploader=u1&from=2026-01-01&sort=size&dir=asc&per=200&page=3');
    expect(itemsHref(f, { page: null, kind: null })).toBe('/admin/items?uploader=u1&from=2026-01-01&sort=size&dir=asc&per=200');
    expect(itemsHref(readFilter({}, '').filter)).toBe('/admin/items');
  });

  it('reads back what it wrote', () => {
    const again = readFilter(Object.fromEntries(new URLSearchParams(itemsHref(f).split('?')[1])), 'u1').filter;
    expect(again).toEqual(f);
  });

  it('turns the order round on the column in use, and goes back to page one', () => {
    const links = sortLinks(f);
    expect(links.size).toEqual({ href: '/admin/items?kind=audio&uploader=u1&from=2026-01-01&sort=size&dir=desc&per=200', order: 'ascending' });
    expect(links.title).toEqual({ href: '/admin/items?kind=audio&uploader=u1&from=2026-01-01&sort=title&dir=asc&per=200', order: 'none' });
    // Newest first is the ordinary order, so its address says nothing about it.
    expect(links.added).toEqual({ href: '/admin/items?kind=audio&uploader=u1&from=2026-01-01&per=200', order: 'none' });
    const plain = sortLinks(readFilter({}, '').filter);
    expect(plain.added).toEqual({ href: '/admin/items?sort=added&dir=asc', order: 'descending' });
  });
});

describe('the query', () => {
  it('sends what people typed as values, never as part of the query', () => {
    const nasty = `%_\\'; DROP TABLE "items"."item"; --`;
    const { filter } = readFilter({ q: nasty, kind: 'texts', collection: 'the-shelf', from: '2026-01-01', to: '2026-01-31', min: '1', max: '2', vis: 'public', state: 'live' }, `u'1`);
    const query = itemPageQuery(filter);
    expect(query.sql).not.toContain('DROP');
    expect(query.sql).not.toContain(`u'1`);
    expect(query.values).toEqual([
      `u'1`, 'texts', 'public', 'the-shelf', '2026-01-01', '2026-01-31', 1048576n, 2097152n,
      `%\\%\\_\\\\'; DROP TABLE "items"."item"; --%`, `%\\%\\_\\\\'; DROP TABLE "items"."item"; --%`, 50, 0,
    ]);
  });

  it('orders only by the columns it knows, with a fixed tie-break', () => {
    const base = readFilter({}, '').filter;
    expect(itemPageQuery(base).sql).toMatch(/ORDER BY i\."createdAt" DESC NULLS LAST, i\."id" DESC LIMIT/);
    expect(itemPageQuery({ ...base, sort: 'size', dir: 'asc' }).sql).toMatch(/ORDER BY i\."itemSize" ASC NULLS LAST, i\."id" ASC/);
    expect(itemPageQuery({ ...base, sort: 'uploader' }).sql).toContain('LEFT JOIN "auth"."user" u');
    expect(itemPageQuery(base).sql).not.toContain('LEFT JOIN');
    // Something that is not a column (it cannot come from readFilter) falls back to the date.
    const forged = { ...base, sort: 'i."id"; DELETE' as never, dir: 'x' as never };
    expect(itemPageQuery(forged).sql).toMatch(/ORDER BY i\."createdAt" DESC NULLS LAST, i\."id" DESC LIMIT/);
    expect(itemPageQuery({ ...base, page: 2, per: 200 }).values).toEqual([200, 400]);
  });

  it('adds no condition for a filter that is not set', () => {
    expect(itemConditions(readFilter({}, '').filter)).toEqual([]);
    expect(itemPageQuery(readFilter({}, '').filter).sql).not.toContain('WHERE');
    expect(Prisma.join(itemConditions(readFilter({}, 'none').filter), ' AND ').sql).toBe('i."createdById" IS NULL');
  });
});

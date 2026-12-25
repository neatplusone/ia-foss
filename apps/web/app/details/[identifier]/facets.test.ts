import { describe, expect, it } from 'vitest';
import {
  applyFacets,
  buildFacetGroups,
  emptySelections,
  FACET_DEFS,
  FACET_ROW_LIMIT,
  hasAnySelection,
  languageLabel,
  passesFacets,
  passesYearRange,
  toggleSelection,
  yearBounds,
  yearHistogram,
  yearRangeActive,
  type FacetableItem,
  type FacetGroup,
} from './facets';

/**
 * CLIENT-SIDE facet logic for the profile Uploads "Filters" rail (archive.org parity): OR within a
 * facet, AND across facets; honest counts that reflect the OTHER active facets; empty facets hidden;
 * a selected value stays visible even at count 0.
 */
const ITEMS: FacetableItem[] = [
  {
    identifier: 'a',
    title: 'A',
    mediatype: 'texts',
    subject: ['sf', 'classic'],
    creator: ['Wells'],
    collection: ['texts'],
    language: ['eng'],
    year: 1895,
  },
  { identifier: 'b', title: 'B', mediatype: 'audio', subject: ['sf'], language: ['zxx'], year: 2001 },
  {
    identifier: 'c',
    title: 'C',
    mediatype: 'texts',
    creator: ['Carroll'],
    collection: ['texts'],
    language: ['eng'],
    year: 1865,
  },
];

const group = (groups: FacetGroup[], key: string) => groups.find((g) => g.key === key)!;
const rowCount = (g: FacetGroup, value: string) => g.rows.find((r) => r.value === value)?.count;

describe('buildFacetGroups — rows, counts, ordering', () => {
  it('builds every non-empty dimension with per-value counts, biggest first', () => {
    const groups = buildFacetGroups(ITEMS, emptySelections());
    expect(groups.map((g) => g.key)).toEqual([
      'mediatype',
      'year',
      'subject',
      'collection',
      'creator',
      'language',
    ]);
    const mt = group(groups, 'mediatype');
    // texts (2) before audio (1) — count desc.
    expect(mt.rows.map((r) => r.value)).toEqual(['texts', 'audio']);
    expect(rowCount(mt, 'texts')).toBe(2);
    expect(group(groups, 'subject').rows.find((r) => r.value === 'sf')!.count).toBe(2);
    expect(rowCount(group(groups, 'language'), 'eng')).toBe(2);
  });

  it('orders the Year facet newest-first (value desc), not by count, like archive.org', () => {
    const groups = buildFacetGroups(ITEMS, emptySelections());
    // years present: 1895, 2001, 1865 — each count 1, so count-desc would tie; archive.org lists
    // them reverse-chronologically.
    expect(group(groups, 'year').rows.map((r) => r.value)).toEqual(['2001', '1895', '1865']);
  });

  it('labels media types and languages (codes → names), keeps raw values for selection', () => {
    const groups = buildFacetGroups(ITEMS, emptySelections());
    const mt = group(groups, 'mediatype');
    expect(mt.icon).toBe(true);
    expect(mt.rows.find((r) => r.value === 'texts')!.label).toBe('Texts');
    const lang = group(groups, 'language');
    expect(lang.icon).toBe(false);
    expect(lang.rows.find((r) => r.value === 'eng')!.label).toBe('English');
    expect(lang.rows.find((r) => r.value === 'zxx')!.label).toBe('No linguistic content');
  });

  it('hides a dimension with no values across the loaded set', () => {
    const groups = buildFacetGroups(
      [{ identifier: 'x', title: 'X', mediatype: 'texts' }],
      emptySelections(),
    );
    // Only Media Type has data; Year/Subject/Collection/Creator/Language are all hidden.
    expect(groups.map((g) => g.key)).toEqual(['mediatype']);
  });

  it('counts a facet against the OTHER active facets but not its own selection (drill-down)', () => {
    const sel = toggleSelection(emptySelections(), 'mediatype', 'audio');
    const groups = buildFacetGroups(ITEMS, sel);
    // Media Type ignores its OWN selection, so it still shows every type's full count.
    const mt = group(groups, 'mediatype');
    expect(rowCount(mt, 'texts')).toBe(2);
    expect(rowCount(mt, 'audio')).toBe(1);
    // Subject reflects the audio filter: only item b (subject sf) survives; `classic` drops out.
    const subj = group(groups, 'subject');
    expect(rowCount(subj, 'sf')).toBe(1);
    expect(subj.rows.find((r) => r.value === 'classic')).toBeUndefined();
  });

  it('keeps a selected value visible even when the cross-facet filter zeroes its count', () => {
    let sel = toggleSelection(emptySelections(), 'mediatype', 'audio');
    sel = toggleSelection(sel, 'subject', 'classic'); // classic only exists on the texts item a
    const subj = group(buildFacetGroups(ITEMS, sel), 'subject');
    const classic = subj.rows.find((r) => r.value === 'classic')!;
    expect(classic.count).toBe(0);
    expect(classic.checked).toBe(true);
  });
});

describe('passesFacets / applyFacets — OR within, AND across', () => {
  it('OR within a facet: checking two media types keeps items of either', () => {
    let sel = toggleSelection(emptySelections(), 'mediatype', 'texts');
    sel = toggleSelection(sel, 'mediatype', 'audio');
    expect(applyFacets(ITEMS, sel).map((i) => i.identifier)).toEqual(['a', 'b', 'c']);
  });

  it('AND across facets: media type texts AND language eng keeps only items matching both', () => {
    let sel = toggleSelection(emptySelections(), 'mediatype', 'texts');
    sel = toggleSelection(sel, 'language', 'eng');
    expect(applyFacets(ITEMS, sel).map((i) => i.identifier)).toEqual(['a', 'c']);
  });

  it('an item is excluded when it lacks any selected value of an active multivalued facet', () => {
    const sel = toggleSelection(emptySelections(), 'subject', 'classic');
    expect(ITEMS.filter((it) => passesFacets(it, sel)).map((i) => i.identifier)).toEqual(['a']);
  });
});

describe('selection helpers', () => {
  it('toggleSelection adds then removes a value without mutating the input', () => {
    const base = emptySelections();
    const added = toggleSelection(base, 'year', '1895');
    expect(added.year).toEqual(['1895']);
    expect(base.year).toEqual([]); // input untouched
    expect(toggleSelection(added, 'year', '1895').year).toEqual([]);
  });

  it('hasAnySelection reflects whether any facet is active', () => {
    expect(hasAnySelection(emptySelections())).toBe(false);
    expect(hasAnySelection(toggleSelection(emptySelections(), 'creator', 'Wells'))).toBe(true);
  });
});

describe('Year Published range — bounds, active window, membership, histogram', () => {
  // Years present across ITEMS: 1895, 2001, 1865 (item b has none? no — all three have years here).
  const bounds = yearBounds(ITEMS);

  it('yearBounds spans the min/max publication year across the loaded items', () => {
    expect(bounds).toEqual({ from: 1865, to: 2001 });
  });

  it('yearBounds is null when no loaded item carries a year', () => {
    expect(yearBounds([{ identifier: 'x', title: 'X', mediatype: 'texts' }])).toBeNull();
  });

  it('a window equal to (or wider than) the bounds is NOT an active constraint', () => {
    expect(yearRangeActive({ from: 1865, to: 2001 }, bounds)).toBe(false);
    expect(yearRangeActive({ from: 1800, to: 2100 }, bounds)).toBe(false);
    expect(yearRangeActive(null, bounds)).toBe(false);
  });

  it('narrowing either handle makes the window active', () => {
    expect(yearRangeActive({ from: 1900, to: 2001 }, bounds)).toBe(true);
    expect(yearRangeActive({ from: 1865, to: 1990 }, bounds)).toBe(true);
  });

  it('an inactive window admits everything, including items with no year', () => {
    const noYear: FacetableItem = { identifier: 'n', title: 'N', mediatype: 'texts' };
    expect(passesYearRange(noYear, { from: 1865, to: 2001 }, bounds)).toBe(true);
    expect(ITEMS.every((it) => passesYearRange(it, null, bounds))).toBe(true);
  });

  it('an active window keeps only in-range years and drops items without a year', () => {
    const win = { from: 1890, to: 1990 }; // active (narrower than 1865–2001)
    expect(ITEMS.filter((it) => passesYearRange(it, win, bounds)).map((i) => i.identifier)).toEqual([
      'a', // 1895
    ]);
    const noYear: FacetableItem = { identifier: 'n', title: 'N', mediatype: 'texts' };
    expect(passesYearRange(noYear, win, bounds)).toBe(false);
  });

  it('the histogram counts one bar per present year, ascending, honoring the checkbox facets', () => {
    expect(yearHistogram(ITEMS, emptySelections())).toEqual([
      { year: 1865, count: 1 },
      { year: 1895, count: 1 },
      { year: 2001, count: 1 },
    ]);
    // Drill-down: with Media Type = texts selected, only the two texts items (1895, 1865) remain —
    // the audio item's 2001 bar drops out, and the histogram ignores the year window itself.
    const sel = toggleSelection(emptySelections(), 'mediatype', 'texts');
    expect(yearHistogram(ITEMS, sel).map((b) => b.year)).toEqual([1865, 1895]);
  });
});

describe('facet metadata', () => {
  it('exposes the six facets in archive.org left-rail order', () => {
    expect(FACET_DEFS.map((d) => d.key)).toEqual([
      'mediatype',
      'year',
      'subject',
      'collection',
      'creator',
      'language',
    ]);
  });

  it('truncates long facets after FACET_ROW_LIMIT (6) rows', () => {
    expect(FACET_ROW_LIMIT).toBe(6);
  });

  it('languageLabel maps known codes and falls back to the raw value', () => {
    expect(languageLabel('eng')).toBe('English');
    expect(languageLabel('ZXX')).toBe('No linguistic content');
    expect(languageLabel('xyz')).toBe('xyz');
  });
});

/**
 * CLIENT-SIDE facet logic for the profile Uploads "Filters" rail (archive.org parity). Pure, no
 * React — so it is unit-testable on its own and the component only wires state + markup to it.
 *
 * Model (archive.org standard faceted search): OR WITHIN a facet, AND ACROSS facets — checking
 * audio + movies shows audio OR movies; then checking Language=English narrows to (audio OR movies)
 * AND English. Counts are HONEST over the loaded item set: each facet's counts reflect every OTHER
 * active facet (drill-down), while a value selected in THIS facet stays visible even at count 0 so it
 * can be unchecked. A dimension with no values across the loaded set renders nothing (hide empties).
 */
import { mediaType } from '../../lib/media';
import { languageName } from '../../lib/language-name';
import { collectionName } from '../../lib/collection-name';
import type { SearchResult } from '../../components/ResultCard';

/** A profile result tile plus the OPTIONAL facetable fields the API projects onto the profile grid
 *  (multivalued arrays as authored; `year` is the single derived publication year). */
export interface FacetableItem extends SearchResult {
  subject?: string[];
  creator?: string[];
  collection?: string[];
  language?: string[];
  year?: number;
}

/** The checkbox facet dimensions, in archive.org's left-rail order. (archive.org also precedes these
 *  with a "Year Published" dual-handle range slider over publication year — that is a SEPARATE control,
 *  not a checkbox facet; see `YearRange` and the component. The `year` checkbox facet below still
 *  offers exact-year multi-select, as on archive.org, which shows both.) */
export type FacetKey = 'mediatype' | 'year' | 'subject' | 'collection' | 'creator' | 'language';

export interface FacetDef {
  key: FacetKey;
  label: string;
  /** Media Type rows carry the type glyph; the other facets are plain text. */
  icon?: boolean;
  /** This item's values for the dimension (always an array; empty when the item has none). */
  values: (it: FacetableItem) => string[];
  /** Human label for a raw value (media-type key → name, language code → name, else the value). */
  display: (value: string) => string;
  /** Row order. 'count' (default) = count desc then label, like archive.org's Solr facets; 'value-desc'
   *  = by raw value descending, numeric-aware — archive.org's Year facet lists years newest-first
   *  regardless of count, so it uses this. */
  sort?: 'count' | 'value-desc';
}

export type FacetSelections = Record<FacetKey, string[]>;

export function emptySelections(): FacetSelections {
  return { mediatype: [], year: [], subject: [], collection: [], creator: [], language: [] };
}

/**
 * Common ISO-639 language codes → display names. archive.org's Language facet shows language names,
 * not codes; anything unlisted is named by `languageName`, which falls back to the raw value so no
 * language is ever dropped. `zxx` is
 * ISO-639's "no linguistic content" (used by the demo audio).
 */
const LANGUAGE_NAMES: Record<string, string> = {
  eng: 'English',
  en: 'English',
  fre: 'French',
  fra: 'French',
  fr: 'French',
  ger: 'German',
  deu: 'German',
  de: 'German',
  spa: 'Spanish',
  es: 'Spanish',
  ita: 'Italian',
  it: 'Italian',
  por: 'Portuguese',
  pt: 'Portuguese',
  rus: 'Russian',
  ru: 'Russian',
  jpn: 'Japanese',
  ja: 'Japanese',
  chi: 'Chinese',
  zho: 'Chinese',
  zh: 'Chinese',
  ara: 'Arabic',
  ar: 'Arabic',
  lat: 'Latin',
  grc: 'Ancient Greek',
  zxx: 'No linguistic content',
};

export function languageLabel(code: string): string {
  return LANGUAGE_NAMES[code.trim().toLowerCase()] ?? languageName(code);
}

export const FACET_DEFS: FacetDef[] = [
  {
    key: 'mediatype',
    label: 'Media Type',
    icon: true,
    values: (it) => (it.mediatype ? [it.mediatype] : []),
    display: (v) => mediaType(v).label,
  },
  {
    key: 'year',
    label: 'Year',
    values: (it) => (it.year != null ? [String(it.year)] : []),
    display: (v) => v,
    sort: 'value-desc', // archive.org lists years newest-first, not by count
  },
  { key: 'subject', label: 'Subject', values: (it) => it.subject ?? [], display: (v) => v },
  { key: 'collection', label: 'Collection', values: (it) => it.collection ?? [], display: collectionName },
  { key: 'creator', label: 'Creator', values: (it) => it.creator ?? [], display: (v) => v },
  { key: 'language', label: 'Language', values: (it) => it.language ?? [], display: languageLabel },
];

/** The first N rows a facet shows before "More…" (archive.org truncates long facets similarly). */
export const FACET_ROW_LIMIT = 6;

/** Does `it` satisfy every ACTIVE facet except `except` (OR within a facet, AND across facets)? An
 *  inactive facet (no selection) constrains nothing. */
export function passesFacets(
  it: FacetableItem,
  selections: FacetSelections,
  except?: FacetKey,
): boolean {
  for (const def of FACET_DEFS) {
    if (def.key === except) continue;
    const sel = selections[def.key];
    if (sel.length === 0) continue;
    const vals = def.values(it);
    if (!vals.some((v) => sel.includes(v))) return false;
  }
  return true;
}

/** Items passing ALL active facets (used to drive the grid + the "N Results" count). */
export function applyFacets(items: FacetableItem[], selections: FacetSelections): FacetableItem[] {
  return items.filter((it) => passesFacets(it, selections));
}

export function hasAnySelection(selections: FacetSelections): boolean {
  return FACET_DEFS.some((def) => selections[def.key].length > 0);
}

/** Toggle one value within a facet, returning a NEW selections object (never mutates). */
export function toggleSelection(
  selections: FacetSelections,
  key: FacetKey,
  value: string,
): FacetSelections {
  const cur = selections[key];
  const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
  return { ...selections, [key]: next };
}

export interface FacetRow {
  value: string;
  label: string;
  count: number;
  checked: boolean;
}
export interface FacetGroup {
  key: FacetKey;
  label: string;
  icon: boolean;
  rows: FacetRow[];
}

/**
 * Build the rail groups over `items` (already text-filtered). Per dimension, counts are over the
 * items matching every OTHER active facet; a selected value stays visible even at count 0; a
 * dimension with no rows is omitted entirely. Rows sort by the def's `sort`: count desc then label by
 * default, or raw value desc (numeric-aware) for Year, which archive.org lists newest-first.
 */
export function buildFacetGroups(
  items: FacetableItem[],
  selections: FacetSelections,
): FacetGroup[] {
  const groups: FacetGroup[] = [];
  for (const def of FACET_DEFS) {
    const counts = new Map<string, number>();
    for (const it of items) {
      if (!passesFacets(it, selections, def.key)) continue;
      for (const v of def.values(it)) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    // A value selected in THIS facet must stay listed even if the cross-facet filter zeroes it.
    for (const v of selections[def.key]) if (!counts.has(v)) counts.set(v, 0);
    if (counts.size === 0) continue; // hide a facet with no values across the loaded set
    const rows: FacetRow[] = [...counts.entries()]
      .map(([value, count]) => ({
        value,
        count,
        label: def.display(value),
        checked: selections[def.key].includes(value),
      }))
      .sort((a, b) =>
        def.sort === 'value-desc'
          ? b.value.localeCompare(a.value, undefined, { numeric: true })
          : b.count - a.count || a.label.localeCompare(b.label, undefined, { numeric: true }),
      );
    groups.push({ key: def.key, label: def.label, icon: def.icon ?? false, rows });
  }
  return groups;
}

/* ──────────────────────────────────────────────────────────────────────────────────────────────
 * "Year Published" range — archive.org's leading left-rail control: a dual-handle slider over a
 * small per-year histogram, with From/To numeric inputs. It filters on each item's publication
 * `year` (an inclusive [from, to] window), AND-combined with the checkbox facets above. It is a
 * SEPARATE control from the `year` checkbox facet (both exist on archive.org): the slider picks a
 * contiguous span, the checkbox picks exact years.
 * ────────────────────────────────────────────────────────────────────────────────────────────── */

/** An inclusive [from, to] window of publication years (also used to express the data's own bounds). */
export interface YearRange {
  from: number;
  to: number;
}

/** The span of publication years present across `items` (ignores selections so the slider track is
 *  stable), or null when no loaded item carries a year. */
export function yearBounds(items: FacetableItem[]): YearRange | null {
  let from = Infinity;
  let to = -Infinity;
  for (const it of items) {
    if (it.year == null) continue;
    if (it.year < from) from = it.year;
    if (it.year > to) to = it.year;
  }
  return from <= to ? { from, to } : null;
}

/** Is `range` an ACTIVE constraint — i.e. narrower than the full data `bounds`? A range equal to (or
 *  wider than) the bounds, or a null range/bounds, constrains nothing (so items without a year are
 *  only excluded once the user actually narrows the window). */
export function yearRangeActive(range: YearRange | null, bounds: YearRange | null): boolean {
  if (!range || !bounds) return false;
  return range.from > bounds.from || range.to < bounds.to;
}

/** Does `it` fall inside an active year window? Inactive window → everything passes; active window →
 *  only items whose `year` is within [from, to] (an item with no year drops out, as on archive.org). */
export function passesYearRange(
  it: FacetableItem,
  range: YearRange | null,
  bounds: YearRange | null,
): boolean {
  if (!yearRangeActive(range, bounds)) return true;
  if (it.year == null) return false;
  return it.year >= range!.from && it.year <= range!.to;
}

export interface YearBar {
  year: number;
  count: number;
}

/** Per-year counts for the slider's histogram, over the items passing the CHECKBOX facets (drill-down)
 *  but NOT the year window itself — so narrowing the slider never collapses its own histogram and the
 *  user can always widen again. Ascending by year. */
export function yearHistogram(items: FacetableItem[], selections: FacetSelections): YearBar[] {
  const counts = new Map<number, number>();
  for (const it of items) {
    if (it.year == null) continue;
    if (!passesFacets(it, selections)) continue;
    counts.set(it.year, (counts.get(it.year) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([year, count]) => ({ year, count }))
    .sort((a, b) => a.year - b.year);
}

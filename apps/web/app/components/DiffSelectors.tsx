'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { DiffOption } from '../lib/wayback-views';

/** The two "Please select a capture" columns of the diff view (archive.org parity): each column is a
 *  Year · Month · exact-capture cascade, with "Open in new window". A central "Show differences"
 *  button navigates to `/web/diff/{a}/{b}/{url}` (ordinary soft nav — there is NO cross-frame JS;
 *  the sandboxed replay frames are never scripted from here). Left column = baseline (older), right =
 *  the capture compared against it, matching archive.org. */

const MONTH_ABBR = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Count occurrences of `key(o)` across options, ascending by key — drives the "(count)" in the
 *  Year/Month dropdowns the way archive.org labels them. */
function tally(options: DiffOption[], key: (o: DiffOption) => number): { value: number; count: number }[] {
  const counts = new Map<number, number>();
  for (const o of options) counts.set(key(o), (counts.get(key(o)) ?? 0) + 1);
  return [...counts.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => a.value - b.value);
}

function Column({
  heading,
  tone,
  options,
  value,
  onChange,
  url,
}: {
  heading: string;
  tone: 'left' | 'right';
  options: DiffOption[];
  value: string;
  onChange: (ts14: string) => void;
  url: string;
}) {
  const sel = options.find((o) => o.ts14 === value) ?? options[0];
  const curYear = sel?.year ?? 0;
  const curMonth = sel?.month ?? 1;

  const years = useMemo(() => tally(options, (o) => o.year), [options]);
  const months = useMemo(
    () => tally(options.filter((o) => o.year === curYear), (o) => o.month),
    [options, curYear],
  );
  const captures = useMemo(
    () => options.filter((o) => o.year === curYear && o.month === curMonth),
    [options, curYear, curMonth],
  );

  function pickYear(year: number) {
    const first = options.find((o) => o.year === year);
    if (first) onChange(first.ts14);
  }
  function pickMonth(month: number) {
    const first = options.find((o) => o.year === curYear && o.month === month);
    if (first) onChange(first.ts14);
  }

  return (
    <fieldset className={`wb-diff-col tone-${tone}`}>
      <legend className="wb-diff-col-head">
        <span className="wb-diff-col-dot" aria-hidden />
        {heading}
      </legend>
      <label className="wb-diff-field">
        <span>Year</span>
        <select value={curYear} onChange={(e) => pickYear(Number(e.target.value))}>
          {years.map((y) => (
            <option key={y.value} value={y.value}>
              {y.value} ({y.count})
            </option>
          ))}
        </select>
      </label>
      <label className="wb-diff-field">
        <span>Month</span>
        <select value={curMonth} onChange={(e) => pickMonth(Number(e.target.value))}>
          {months.map((m) => (
            <option key={m.value} value={m.value}>
              {MONTH_ABBR[m.value]} ({m.count})
            </option>
          ))}
        </select>
      </label>
      <label className="wb-diff-field">
        <span>Capture</span>
        <select value={value} onChange={(e) => onChange(e.target.value)}>
          {captures.map((c) => (
            <option key={c.ts14} value={c.ts14}>
              {c.label} UTC
            </option>
          ))}
        </select>
      </label>
      {sel ? (
        <a className="wb-diff-open" href={`/web/${sel.ts14}/${url}`} target="_blank" rel="noreferrer">
          Open in new window
        </a>
      ) : null}
    </fieldset>
  );
}

export function DiffSelectors({
  url,
  options,
  aInit,
  bInit,
}: {
  /** The capture URL, scheme stripped (the path form the diff route uses). */
  url: string;
  options: DiffOption[];
  aInit: string;
  bInit: string;
}) {
  const router = useRouter();
  const [a, setA] = useState(aInit);
  const [b, setB] = useState(bInit);

  function showDifferences() {
    if (a && b) router.push(`/web/diff/${a}/${b}/${url}`);
  }

  return (
    <div className="wb-diff-selectors">
      <Column heading="Please select a capture" tone="left" options={options} value={a} onChange={setA} url={url} />
      <div className="wb-diff-show-wrap">
        <button
          type="button"
          className="wb-diff-show"
          onClick={showDifferences}
          disabled={!a || !b || a === b}
        >
          Show differences
        </button>
      </div>
      <Column heading="Please select a capture" tone="right" options={options} value={b} onChange={setB} url={url} />
    </div>
  );
}

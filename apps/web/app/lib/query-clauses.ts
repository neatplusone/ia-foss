/**
 * The search rail narrows a search by adding a field clause to the query text — archive.org's own
 * form, e.g. `alice AND subject:"Fantasy"` — and widens it again by removing that clause. These
 * helpers do that on the query string the visitor sees in the search box, reading it the way the
 * search service does (same splitting, same comparison rules), so "remove this filter" removes
 * exactly the clause that was applied however it was typed. Pure; shared by the rail and its tests.
 */
export type ClauseField = 'year' | 'subject' | 'collection' | 'creator' | 'language';
const FIELDS: readonly string[] = ['year', 'subject', 'collection', 'creator', 'language'];

/** A value that cannot be written as a clause (the query form has no way to quote a quote). */
export function canFilterBy(value: string): boolean {
  return !value.includes('"') && value.trim() !== '';
}

/** `field:"value"` (years and plain collection ids need no quotes). */
export function clauseFor(field: ClauseField, value: string): string {
  return field === 'year' || (field === 'collection' && /^[A-Za-z0-9._-]+$/.test(value))
    ? `${field}:${value}`
    : `${field}:"${value}"`;
}

function balanced(s: string): boolean {
  let depth = 0;
  let quote = false;
  for (const c of s) {
    if (c === '"') quote = !quote;
    else if (!quote && c === '(') depth += 1;
    else if (!quote && c === ')' && (depth -= 1) < 0) return false;
  }
  return depth === 0;
}

/** Split on ` AND ` outside quotes and parentheses, opening a parenthesised AND-list. */
export function splitClauses(query: string, depthLeft = 4): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = false;
  let from = 0;
  for (let i = 0; i < query.length; i += 1) {
    const c = query[i]!;
    if (c === '"') quote = !quote;
    else if (!quote && c === '(') depth += 1;
    else if (!quote && c === ')') depth = Math.max(0, depth - 1);
    else if (!quote && depth === 0 && /\s/.test(c) && !(i > 0 && /\s/.test(query[i - 1]!))) {
      const m = /^\s+AND\s+/i.exec(query.slice(i, i + 64));
      if (m) {
        parts.push(query.slice(from, i));
        i += m[0].length - 1;
        from = i + 1;
      }
    }
  }
  parts.push(query.slice(from));
  const out: string[] = [];
  for (const part of parts.map((s) => s.trim()).filter(Boolean)) {
    const inner = /^\((.*)\)$/s.exec(part)?.[1];
    const nested = inner !== undefined && depthLeft > 0 ? splitClauses(inner, depthLeft - 1) : [];
    if (nested.length > 1 && balanced(inner!)) out.push(...nested);
    else out.push(part);
  }
  return out;
}

const unwrap = (s: string): string => (/^\((.*)\)$/s.exec(s.trim())?.[1] ?? s).trim();
const unquote = (s: string): string => /^"(.*)"$/s.exec(s)?.[1] ?? /^'(.*)'$/s.exec(s)?.[1] ?? s;

/** The field and value of a clause as the search service reads it, or null for free text. */
function readClause(clause: string): { field: ClauseField; value: string } | null {
  const m = /^([a-z]+):(.+)$/is.exec(unwrap(clause));
  const field = m?.[1]!.toLowerCase();
  if (!m || !FIELDS.includes(field!)) return null;
  const value = unquote(field === 'collection' ? m[2]!.trim() : unwrap(m[2]!.trim()));
  return { field: field as ClauseField, value: field === 'collection' ? value : value.trim() };
}

function matches(clause: string, field: ClauseField, value: string): boolean {
  const read = readClause(clause);
  if (!read || read.field !== field) return false;
  // Collection ids are exact; everything else ignores letter case and outer spaces.
  return field === 'collection'
    ? read.value === value
    : read.value.toLowerCase() === value.trim().toLowerCase();
}

/** Whether the query already carries this filter, however it was typed. */
export function hasClause(query: string, field: ClauseField, value: string): boolean {
  return splitClauses(query).some((c) => matches(c, field, value));
}

/** The query with the filter added, or removed when it is already there. */
export function toggleClause(query: string, field: ClauseField, value: string): string {
  const clauses = splitClauses(query);
  const kept = clauses.filter((c) => !matches(c, field, value));
  if (kept.length === clauses.length) kept.push(clauseFor(field, value));
  return kept.join(' AND ');
}

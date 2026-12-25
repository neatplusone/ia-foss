/**
 * Show an item's description. SERVER or client; no dependencies.
 *
 * Descriptions that come from archive.org are small pieces of HTML ("line one<br />line two",
 * links, lists). Shown as plain text they come out with the tags visible. This turns the HTML into
 * React elements, so nothing in it is ever treated as markup by the browser: only the tags listed
 * below are rebuilt, with no attributes except a checked link address and, on a table cell, how many
 * columns or rows it spans. Everything else (scripts, styles, frames, forms, images, event handlers,
 * unknown tags) is dropped; its text is kept, except for tags whose text is not meant to be read.
 *
 * Tables are rebuilt in the one shape a browser accepts (table > thead/tbody > tr > td/th, plus
 * caption), whatever was written: a row with no table section gets one, text between rows gets a cell
 * of its own, and table tags outside a table are dropped like any unknown tag.
 *
 * A description with no tags at all is shown as it was typed, keeping its line breaks.
 */
import { createElement, type ReactNode } from 'react';

/** The allow-list. `description-clean.ts` (what the description editor stores) is built on these same
 *  sets, so what is stored and what is shown cannot drift apart. */
export const INLINE: ReadonlySet<string> = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'sub', 'sup', 'code', 'a', 'span', 'small', 'big']);
export const BLOCK: ReadonlySet<string> = new Set(['p', 'div', 'ul', 'ol', 'li', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'dl', 'dt', 'dd']);
export const VOID: ReadonlySet<string> = new Set(['br', 'hr']);
/** Tables. Only these, and only in their proper places (see `placeInTable`). */
export const TABLE: ReadonlySet<string> = new Set(['table', 'caption', 'thead', 'tbody', 'tr', 'th', 'td']);
/** Their text is not for reading either. */
export const SWALLOW: ReadonlySet<string> = new Set(['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'svg', 'math', 'head', 'title', 'textarea', 'select']);
/** What an allowed tag is rebuilt as (headings and unknown containers are toned down). */
const AS: Record<string, string> = { h1: 'h3', h2: 'h3', h3: 'h4', h4: 'h4', h5: 'h5', h6: 'h5', span: 'span', div: 'div' };

export const MAX_CHARS = 100_000;
export const MAX_NODES = 4_000;
export const MAX_DEPTH = 24;
/** One tag. Every part of it stops at the next `<` or `>`, so a scan with it is linear in the input. */
export const TAG_SOURCE = '<(\\/?)([a-zA-Z][a-zA-Z0-9]*)\\b([^<>]*)>';

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', mdash: '—', ndash: '–', hellip: '…', laquo: '«', raquo: '»' };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      // no control characters, nothing outside Unicode
      if (!Number.isFinite(code) || code < 32 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    }
    return NAMED[body.toLowerCase()] ?? whole;
  });
}

/** A link address people may be sent to: http, https or mailto, nothing else. */
export function safeHref(raw: string): string | null {
  const v = decodeEntities(raw).replace(/[\u0000- ]+/g, '').trim();
  if (v.length === 0 || v.length > 2000) return null;
  return /^(https?:\/\/|mailto:)/i.test(v) ? v : null;
}

export function hrefOf(attrs: string): string | null {
  const m = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
  return m ? safeHref(m[1] ?? m[2] ?? m[3] ?? '') : null;
}

/** Bounded: only the part that would be shown is looked at, and a tag never spans another `<`. */
export const looksLikeHtml = (s: string): boolean => /<\/?[a-z][a-z0-9]*\b[^<>]*>/i.test(s.slice(0, MAX_CHARS));

/** Remove HTML comments in one pass. An unclosed comment hides the rest, as it does in a browser. */
export function stripComments(s: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const open = s.indexOf('<!--', at);
    if (open < 0) return out + s.slice(at);
    out += s.slice(at, open);
    const close = s.indexOf('-->', open + 4);
    if (close < 0) return out;
    at = close + 3;
  }
}

export const SPACE_ONLY = /^[ \t\r\n\f]*$/;
/** The most columns or rows one cell may span. */
export const MAX_SPAN = 1000;

/** `colspan` / `rowspan` of a cell: a whole number from 2 to MAX_SPAN, or null (which means 1). */
export function spanOf(attrs: string, name: 'colspan' | 'rowspan'): number | null {
  const m = (name === 'colspan' ? COLSPAN_RE : ROWSPAN_RE).exec(attrs);
  if (!m) return null;
  const v = decodeEntities((m[1] ?? m[2] ?? m[3] ?? '').slice(0, 20)).trim();
  if (!/^[0-9]{1,4}$/.test(v)) return null;
  const n = Number(v);
  return n >= 2 && n <= MAX_SPAN ? n : null;
}
const COLSPAN_RE = /(?:^|\s)colspan\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const ROWSPAN_RE = /(?:^|\s)rowspan\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

/*
 * Where things stand in a table. These work on the list of open tags (outermost first, index 0 is
 * the root) and are shared with `description-clean.ts`, so both read a table the same way.
 */
type Tags = readonly { tag: string }[];
/** The innermost open table, or -1. */
export function tableIndex(stack: Tags): number {
  for (let i = stack.length - 1; i > 0; i--) if (stack[i]!.tag === 'table') return i;
  return -1;
}
/** A closing tag, or a tag that closes others by opening, never reaches out of a cell or a table:
 *  only what is open above this index may be closed by it. */
export function scopeFloor(stack: Tags): number {
  for (let i = stack.length - 1; i > 0; i--) {
    const t = stack[i]!.tag;
    if (t === 'table' || t === 'td' || t === 'th' || t === 'caption') return i;
  }
  return 0;
}
/** Between the cells: directly in a table, a table section or a row, where nothing may be shown. */
export function inTableGap(stack: Tags): boolean {
  const t = stack[stack.length - 1]!.tag;
  return t === 'table' || t === 'thead' || t === 'tbody' || t === 'tr';
}
/**
 * Make the place for a caption, a section, a row or a cell (not for `table` itself) in the innermost
 * table: closes what is in the way and opens the section and row that were left out. False when there
 * is no table to put it in. `closeTo(n)` closes open tags until n are left; `open(tag)` opens one.
 */
export function placeInTable(tag: string, stack: Tags, closeTo: (n: number) => void, open: (tag: string) => void): boolean {
  const t = tableIndex(stack);
  if (t < 0) return false;
  if (tag === 'caption' || tag === 'thead' || tag === 'tbody') {
    closeTo(t + 1);
    return true;
  }
  const section = stack[t + 1]?.tag;
  if (section !== 'thead' && section !== 'tbody') {
    closeTo(t + 1);
    open('tbody');
  }
  if (tag === 'tr') {
    closeTo(t + 2);
    return true;
  }
  if (stack[t + 2]?.tag === 'tr') closeTo(t + 3);
  else {
    closeTo(t + 2);
    open('tr');
  }
  return true;
}
/** A table takes up to four levels (table, section, row, cell): there must be room for all of them. */
export const TABLE_LEVELS = 3;

interface Open {
  tag: string;
  href: string | null;
  colSpan?: number | null;
  rowSpan?: number | null;
  kids: ReactNode[];
}

/** HTML → React elements built only from the allowed tags. Never throws. */
export function descriptionNodes(html: string): ReactNode[] {
  const src = stripComments(html.slice(0, MAX_CHARS));
  const root: Open = { tag: '', href: null, kids: [] };
  const stack: Open[] = [root];
  let swallow: string | null = null;
  /** Tables that were not opened (too deep): their rows and cells are dropped with them. */
  let skipped = 0;
  let made = 0;
  let key = 0;
  const top = () => stack[stack.length - 1]!;
  const open = (tag: string) => {
    stack.push({ tag, href: null, kids: [] });
  };
  const closeTo = (n: number) => {
    while (stack.length > n) close();
  };
  /** Something to show arrived between the cells: it gets a cell. */
  const cell = () => {
    placeInTable('td', stack, closeTo, open);
    open('td');
  };
  const text = (t: string) => {
    if (!t || swallow) return;
    if (inTableGap(stack)) {
      if (SPACE_ONLY.test(t)) return;
      cell();
    }
    top().kids.push(decodeEntities(t));
  };
  const close = () => {
    const o = stack.pop()!;
    const as = AS[o.tag] ?? o.tag;
    const props: Record<string, unknown> = { key: key++ };
    if (o.tag === 'a') {
      if (!o.href) {
        top().kids.push(...o.kids); // a link that leads nowhere safe is just its text
        return;
      }
      Object.assign(props, { href: o.href, rel: 'nofollow noopener noreferrer ugc', target: '_blank' });
    }
    if (o.colSpan) props.colSpan = o.colSpan;
    if (o.rowSpan) props.rowSpan = o.rowSpan;
    top().kids.push(createElement(as, props, ...o.kids));
  };

  const re = new RegExp(TAG_SOURCE, 'g');
  let last = 0;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    text(src.slice(last, m.index));
    last = re.lastIndex;
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (swallow) {
      if (closing && tag === swallow) swallow = null;
      continue;
    }
    if (SWALLOW.has(tag)) {
      if (!closing && !/\/\s*$/.test(m[3] ?? '')) swallow = tag;
      continue;
    }
    if (++made > MAX_NODES) {
      last = src.length; // too much markup: show what was built, not the raw rest
      break;
    }
    if (VOID.has(tag)) {
      // a line break between the rows of a table belongs to no cell
      if (!closing && !inTableGap(stack)) top().kids.push(createElement(tag, { key: key++ }));
      continue;
    }
    const table = TABLE.has(tag);
    if (!INLINE.has(tag) && !BLOCK.has(tag) && !table) continue; // unknown tag: keep its text, drop the tag
    if (closing) {
      if (table && skipped > 0) {
        if (tag === 'table') skipped--;
        continue;
      }
      // Never out of the cell it is in; a row or cell only within its own table.
      const floor = tag === 'table' ? 0 : table ? tableIndex(stack) : scopeFloor(stack);
      const at = stack.map((o) => o.tag).lastIndexOf(tag);
      if (at > 0 && at > floor) closeTo(at); // also closes anything left open inside it
      continue;
    }
    const attrs = m[3] ?? '';
    if (table) {
      if (tag === 'table') {
        if (skipped > 0 || stack.length + TABLE_LEVELS > MAX_DEPTH) {
          skipped++;
          continue;
        }
        if (inTableGap(stack)) cell();
        else {
          const p = stack.map((o) => o.tag).lastIndexOf('p');
          if (p > scopeFloor(stack)) closeTo(p); // a table ends the paragraph it starts in
        }
        open('table');
      } else if (skipped === 0 && placeInTable(tag, stack, closeTo, open)) {
        const isCell = tag === 'td' || tag === 'th';
        stack.push({
          tag,
          href: null,
          colSpan: isCell ? spanOf(attrs, 'colspan') : null,
          rowSpan: isCell ? spanOf(attrs, 'rowspan') : null,
          kids: [],
        });
      }
      continue;
    }
    if (inTableGap(stack)) cell();
    if (stack.length > MAX_DEPTH) continue;
    stack.push({ tag, href: tag === 'a' ? hrefOf(attrs) : null, kids: [] });
  }
  text(src.slice(last));
  while (stack.length > 1) close();
  return root.kids;
}

/** The description block of an item page. */
export function ItemDescription({ text, className = 'item-description' }: { text: string; className?: string }) {
  if (!looksLikeHtml(text)) {
    return (
      <p className={className} style={{ whiteSpace: 'pre-line' }}>
        {decodeEntities(text)}
      </p>
    );
  }
  return <div className={`${className} item-description-html`}>{descriptionNodes(text)}</div>;
}

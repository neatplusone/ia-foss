/**
 * What the description editor stores. SERVER or client; pure; no DOM.
 *
 * `cleanDescriptionHtml` rewrites any HTML into the small form the item page shows: only the tags of
 * the display allow-list (imported from `description-html`, so the two cannot drift), no attributes
 * except a checked link address (and a table cell's colspan / rowspan), everything else dropped with
 * its text kept. A table is written out in full (table > thead/tbody > tr > td/th). What browsers put into
 * an editable area (`<span style="font-weight:bold">`, `<font size="5">`, `<div><br></div>` …) is
 * turned into that form. The output is rebuilt from scratch, never copied from the input, so nothing
 * in it can run or load anything, and a browser reads it the same way this file does.
 *
 * One pass over the input with a tag pattern that stops at the next `<` or `>`; depth and tag count
 * are capped; the input is cut at MAX_CHARS. Cleaning twice gives the same result as cleaning once.
 *
 * Text with no markup at all is returned as it is: a plain description keeps its line breaks.
 */
import {
  BLOCK,
  INLINE,
  MAX_CHARS,
  MAX_DEPTH,
  MAX_NODES,
  SPACE_ONLY,
  SWALLOW,
  TABLE,
  TABLE_LEVELS,
  TAG_SOURCE,
  VOID,
  decodeEntities,
  hrefOf,
  inTableGap,
  looksLikeHtml,
  placeInTable,
  scopeFloor,
  spanOf,
  stripComments,
  tableIndex,
} from './description-html';

/** Text size steps: `<big>` nested up to 4 deep, `<small>` up to 2 (the range of `<font size>` 1–7). */
export const MAX_SIZE_LEVEL = 4;
export const MIN_SIZE_LEVEL = -2;

/** Tags outside the allow-list that mean the same as one inside it. */
const SAME_AS: Record<string, string> = {
  strike: 's',
  del: 's',
  section: 'div',
  article: 'div',
  header: 'div',
  footer: 'div',
  main: 'div',
  aside: 'div',
  nav: 'div',
  figure: 'div',
  figcaption: 'div',
  center: 'div',
  address: 'div',
};
/** Inline tags kept under their own name. */
const PLAIN_INLINE = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'sub', 'sup', 'code']);

/** Anything a browser could take for the start of a tag, a comment or a declaration. */
const TAGGY = /<[a-zA-Z/!?]/;
const STYLE_RE = /(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const SIZE_RE = /(?:^|\s)size\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const FONT_SIZE_WORDS: Record<string, number | '+' | '-'> = {
  larger: '+',
  smaller: '-',
  'xx-small': -2,
  'x-small': -2,
  small: -1,
  medium: 0,
  large: 1,
  'x-large': 2,
  'xx-large': 3,
  'xxx-large': 4,
};

/** Text between tags: `<` and `>` never survive as characters; an entity stays an entity. */
function escText(t: string): string {
  return t.replace(/&(?!(?:#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});)|[<>]/gi, (c) =>
    c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&amp;',
  );
}
function escAll(t: string): string {
  return t.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
}
/** The value of one attribute, lower-cased and short enough that looking through it costs nothing. */
function attrOf(re: RegExp, attrs: string): string {
  const m = re.exec(attrs);
  return m ? decodeEntities((m[1] ?? m[2] ?? m[3] ?? '').slice(0, 400)).toLowerCase() : '';
}

interface Kid {
  kind: 'text' | 'br' | 'hr' | 'el';
  html: string;
  tag?: string;
  /** A block that holds nothing but one line break: an empty line. */
  blank?: boolean;
}
interface Open {
  /** The tag as written (after SAME_AS): what a closing tag is matched against. */
  tag: string;
  open: string;
  close: string;
  block: boolean;
  /** Text size inside this element, in steps from normal. */
  level: number;
  kids: Kid[];
}

const clamp = (n: number): number => Math.max(MIN_SIZE_LEVEL, Math.min(MAX_SIZE_LEVEL, n));
const join = (kids: Kid[], from = 0, to = kids.length): string => {
  let s = '';
  for (let i = from; i < to; i++) s += kids[i]!.html;
  return s;
};

/**
 * Cleaning can make text longer (`&` is written `&amp;`), so the cleaned form of a long description
 * could pass the length limit and be cut on the next save, losing its end a little more each time.
 * What is kept is therefore cut BEFORE cleaning, shorter and shorter until the cleaned form fits:
 * cleaning the result again changes nothing.
 */
function clean(html: string, editor: boolean): string {
  let input = html.length > MAX_CHARS ? html.slice(0, MAX_CHARS) : html;
  for (let tries = 0; tries < 12; tries++) {
    const out = cleanOnce(input, editor);
    if (out.length <= MAX_CHARS) return out;
    input = input.slice(0, Math.max(0, Math.floor((input.length * MAX_CHARS) / out.length) - 64));
  }
  return '';
}

function cleanOnce(html: string, editor: boolean): string {
  const capped = html.length > MAX_CHARS ? html.slice(0, MAX_CHARS) : html;
  // No markup of any kind: plain text. (The editor still gets it escaped: it goes into a page.)
  if (!TAGGY.test(capped)) return editor ? escText(capped) : capped;

  // Comments, then declarations (`<!doctype …>`, `<?xml …?>`) that a clipboard may carry.
  const src = stripComments(capped).replace(/<[!?][^<>]*>/g, '');
  const br = editor ? '<br>' : '<br />';
  const root: Open = { tag: '', open: '', close: '', block: true, level: 0, kids: [] };
  const stack: Open[] = [root];
  let swallow: string | null = null;
  /** Tables that were not opened (too deep): their rows and cells are dropped with them. */
  let skipped = 0;
  let made = 0;
  /** Too much markup: from there on the tags are dropped and only their text is kept. */
  let over = false;
  const top = () => stack[stack.length - 1]!;
  /** Open a part of a table that was left out (`<tr>` straight inside `<table>`, text between rows). */
  const implied = (tag: string) => {
    made++;
    stack.push({ tag, open: `<${tag}>`, close: `</${tag}>`, block: true, level: top().level, kids: [] });
  };
  /** Something to show arrived between the cells: it gets a cell. */
  const cell = () => {
    placeInTable('td', stack, closeTo, implied);
    implied('td');
  };
  const text = (t: string) => {
    if (!t || swallow) return;
    if (inTableGap(stack)) {
      if (SPACE_ONLY.test(t)) return;
      cell();
    }
    top().kids.push({ kind: 'text', html: escText(t) });
  };
  const significant = (k: Kid) => !(k.kind === 'text' && SPACE_ONLY.test(k.html));

  const close = () => {
    const o = stack.pop()!;
    const parent = top();
    let kids = o.kids;
    if (o.block) {
      const sig = kids.filter(significant);
      // An empty block is noise; an empty cell is not: without it the rest of its row moves over.
      if (sig.length === 0 && o.tag !== 'td' && o.tag !== 'th') return;
      if (sig.length === 0) {
        parent.kids.push({ kind: 'el', tag: o.tag, html: o.open + o.close });
        return;
      }
      const last = sig[sig.length - 1]!;
      if (o.tag === 'div' && sig.length === 1 && last.kind === 'el' && last.tag === 'div') {
        parent.kids.push(last); // a div around a single div is one div
        return;
      }
      // One line break at the very end of a block shows nothing: browsers add it while typing.
      if (o.tag !== 'pre' && sig.length > 1 && last.kind === 'br' && sig[sig.length - 2]!.kind !== 'br') {
        kids = kids.filter((k) => k !== last);
      }
      parent.kids.push({
        kind: 'el',
        tag: o.tag,
        html: o.open + join(kids) + o.close,
        blank: sig.length === 1 && last.kind === 'br',
      });
      return;
    }
    if (kids.length === 0) return; // <b></b>
    // No tag of its own to write (a bare span, a link that leads nowhere safe), or formatting around
    // nothing but line breaks: keep what is inside.
    if (!o.open || kids.every((k) => k.kind === 'br')) {
      for (const k of kids) parent.kids.push(k);
      return;
    }
    parent.kids.push({ kind: 'el', tag: o.tag, html: o.open + join(kids) + o.close });
  };
  function closeTo(at: number): void {
    while (stack.length > at) close();
  }
  /** The innermost open `tag` above `floor` (a tag never closes anything outside the cell it is in). */
  const lastOpen = (tag: string, floor = 0): number => {
    for (let i = stack.length - 1; i > floor; i--) if (stack[i]!.tag === tag) return i;
    return -1;
  };

  const re = new RegExp(TAG_SOURCE, 'g');
  let last = 0;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    text(src.slice(last, m.index));
    last = re.lastIndex;
    const closing = m[1] === '/';
    const written = m[2]!.toLowerCase();
    const attrs = m[3] ?? '';
    if (swallow) {
      if (closing && written === swallow) swallow = null;
      continue;
    }
    if (SWALLOW.has(written)) {
      if (!closing && !/\/\s*$/.test(attrs)) swallow = written;
      continue;
    }
    if (over) continue;
    let tag = SAME_AS[written] ?? written;
    // Rows with no table around them: one line each.
    if (tag === 'tr' && skipped === 0 && tableIndex(stack) < 0) tag = 'div';
    if (VOID.has(tag)) {
      if (closing || inTableGap(stack)) continue; // a line break between rows belongs to no cell
      if (++made > MAX_NODES) over = true;
      else top().kids.push(tag === 'br' ? { kind: 'br', html: br } : { kind: 'hr', html: '<hr />' });
      continue;
    }
    const table = TABLE.has(tag);
    const block = BLOCK.has(tag) || table;
    if (!block && !INLINE.has(tag) && tag !== 'font') continue; // unknown tag: keep its text
    if (closing) {
      if (table && skipped > 0) {
        if (tag === 'table') skipped--;
        continue;
      }
      // Never out of the cell it is in; a row or cell only within its own table.
      const at = lastOpen(tag, tag === 'table' ? 0 : table ? Math.max(0, tableIndex(stack)) : scopeFloor(stack));
      if (at > 0) closeTo(at); // also closes anything left open inside it
      continue;
    }
    if (table) {
      if (tag === 'table' ? skipped > 0 || stack.length + TABLE_LEVELS > MAX_DEPTH : skipped > 0 || tableIndex(stack) < 0) {
        if (tag === 'table') skipped++;
        continue;
      }
      // Room for the section, row and cell it may bring with it, so cleaning again counts no more.
      if (made + 4 > MAX_NODES) {
        over = true;
        continue;
      }
      let cellAttrs = '';
      if (tag === 'table') {
        if (inTableGap(stack)) cell();
        else {
          const p = lastOpen('p', scopeFloor(stack));
          if (p > 0) closeTo(p); // a table ends the paragraph it starts in
        }
      } else {
        placeInTable(tag, stack, closeTo, implied);
        if (tag === 'td' || tag === 'th') {
          const cols = spanOf(attrs, 'colspan');
          const rows = spanOf(attrs, 'rowspan');
          if (cols) cellAttrs += ` colspan="${cols}"`;
          if (rows) cellAttrs += ` rowspan="${rows}"`;
        }
      }
      made++;
      stack.push({ tag, open: `<${tag}${cellAttrs}>`, close: `</${tag}>`, block: true, level: top().level, kids: [] });
      continue;
    }
    if (inTableGap(stack)) {
      if (made + 3 > MAX_NODES) {
        over = true;
        continue;
      }
      cell();
    }
    if (stack.length > MAX_DEPTH) continue;

    // What a browser closes by itself: the previous list entry, and a paragraph when a block starts.
    const floor = scopeFloor(stack);
    if (tag === 'li') {
      for (let i = stack.length - 1; i > floor; i--) {
        const t = stack[i]!.tag;
        if (t === 'ul' || t === 'ol') break;
        if (t === 'li') {
          closeTo(i);
          break;
        }
      }
    } else if (block) {
      const p = lastOpen('p', floor);
      if (p > 0) closeTo(p);
    }

    const parentLevel = top().level;
    let level = parentLevel;
    const wraps: string[] = [];
    let open = '';
    let shut = '';
    if (block) {
      open = `<${tag}>`;
      shut = `</${tag}>`;
    } else if (tag === 'a') {
      const href = hrefOf(attrs);
      if (href) {
        open = `<a href="${escAll(href)}">`;
        shut = '</a>';
      }
    } else if (tag === 'big') {
      level = parentLevel + 1;
    } else if (tag === 'small') {
      level = parentLevel - 1;
    } else {
      const style = attrOf(STYLE_RE, attrs);
      if (tag === 'span' || tag === 'font') {
        if (/font-weight\s*:\s*(?:bold|[6-9]00)/.test(style)) wraps.push('b');
        if (/font-style\s*:\s*(?:italic|oblique)/.test(style)) wraps.push('i');
        const deco = /text-decoration(?:-line)?\s*:\s*([a-z -]*)/.exec(style)?.[1] ?? '';
        if (deco.includes('underline')) wraps.push('u');
        if (deco.includes('line-through')) wraps.push('s');
        const valign = /vertical-align\s*:\s*(sub|super)/.exec(style)?.[1];
        if (valign) wraps.push(valign === 'sub' ? 'sub' : 'sup');
        const word = FONT_SIZE_WORDS[/font-size\s*:\s*([a-z-]+)/.exec(style)?.[1] ?? ''];
        if (word !== undefined) level = word === '+' ? parentLevel + 1 : word === '-' ? parentLevel - 1 : word;
        if (tag === 'font') {
          // <font size="5"> is a fixed size (3 is normal); "+1" / "-1" are steps from where it stands.
          const size = /^([+-]?)([0-9])$/.exec(attrOf(SIZE_RE, attrs));
          if (size) {
            const n = Number(size[2]);
            level = size[1] === '+' ? parentLevel + n : size[1] === '-' ? parentLevel - n : n - 3;
          }
        }
      } else if (PLAIN_INLINE.has(tag)) {
        // Some editors wrap everything in <b style="font-weight:normal">: that is not bold.
        const undone = (tag === 'b' || tag === 'strong') && /font-weight\s*:\s*(?:normal|[1-4]00)/.test(style);
        if (!undone) wraps.push(tag);
      }
    }
    level = clamp(level);
    for (const w of wraps) {
      open += `<${w}>`;
      shut = `</${w}>${shut}`;
    }
    if (level !== parentLevel) {
      if (editor) {
        // In the editing area a size is one fixed <font size>, which is what the browser itself writes.
        open += `<font size="${level + 3}">`;
        shut = `</font>${shut}`;
      } else {
        const step = level > parentLevel ? 'big' : 'small';
        for (let i = Math.abs(level - parentLevel); i > 0; i--) {
          open += `<${step}>`;
          shut = `</${step}>${shut}`;
        }
      }
    }
    // Counted by what is written, so cleaned HTML never costs more the second time round.
    made += Math.max(1, wraps.length + Math.abs(level - parentLevel));
    if (made > MAX_NODES) {
      over = true;
      continue;
    }
    stack.push({ tag, open, close: shut, block, level, kids: [] });
  }
  text(src.slice(last));
  closeTo(1);

  // Empty lines and spaces at either end are dropped; a description that shows nothing is empty.
  const kids = root.kids;
  const edge = (k: Kid) => k.blank === true || !significant(k);
  let from = 0;
  let to = kids.length;
  while (from < to && edge(kids[from]!)) from++;
  while (to > from && edge(kids[to - 1]!)) to--;
  let shows = false;
  for (let i = from; i < to && !shows; i++) shows = kids[i]!.kind !== 'br' && significant(kids[i]!);
  return shows ? join(kids, from, to) : '';
}

/**
 * Any HTML → the HTML that may be stored as a description (see the top of this file).
 * Never throws; `cleanDescriptionHtml(cleanDescriptionHtml(x)) === cleanDescriptionHtml(x)`.
 */
export function cleanDescriptionHtml(html: string): string {
  return clean(html, false);
}

/**
 * HTML from anywhere (the clipboard, the editing area itself) → HTML that is safe to put into the
 * editing area. Same rules; text sizes are written the way the browser's own commands write them.
 */
export function cleanHtmlForEditor(html: string): string {
  return clean(html, true);
}

/**
 * A stored description → what the editing area starts with. A description with no tags is shown the
 * way the item page shows it: as typed, one line per line.
 */
export function descriptionEditorHtml(stored: string): string {
  if (!looksLikeHtml(stored)) {
    return escAll(decodeEntities(stored.slice(0, MAX_CHARS))).replace(/\r\n?|\n/g, '<br>');
  }
  return clean(stored, true);
}

/**
 * Cleaned HTML that is nothing but lines of text → those lines as plain text, or null when it holds
 * anything a plain description cannot (formatting, links, lists, text that would read as markup).
 */
export function plainTextOf(cleaned: string): string | null {
  let out = '';
  let depth = 0;
  let at = 0;
  const newLine = () => {
    if (out !== '' && !out.endsWith('\n')) out += '\n';
  };
  const re = /<[^<>]*>/g;
  for (let m = re.exec(cleaned); m; m = re.exec(cleaned)) {
    out += cleaned.slice(at, m.index);
    at = re.lastIndex;
    if (m[0] === '<br />') out += '\n';
    else if (m[0] === '<div>') {
      if (++depth > 1) return null;
      newLine();
    } else if (m[0] === '</div>') {
      depth--;
      newLine();
    } else return null;
  }
  out += cleaned.slice(at);
  if (/&(?!(?:amp|lt|gt|nbsp|quot);)(?:#x?[0-9a-f]{1,7}|[a-z][a-z0-9]{1,31});/i.test(out)) return null;
  const plain = out
    .replace(/&(amp|lt|gt|nbsp|quot);/g, (_, n: string) => (n === 'amp' ? '&' : n === 'lt' ? '<' : n === 'gt' ? '>' : n === 'quot' ? '"' : ' '))
    .replace(/ /g, ' ')
    .replace(/\n+$/, '');
  // It must read back exactly as it was written: no tags, no entities.
  if (TAGGY.test(plain) || decodeEntities(plain) !== plain) return null;
  return plain;
}

/**
 * The editing area's HTML → the description to store. A description that was plain text and is
 * still only lines of text stays plain text.
 */
export function editorHtmlToStored(html: string, preferPlain: boolean): string {
  const cleaned = cleanDescriptionHtml(html);
  return (preferPlain ? plainTextOf(cleaned) : null) ?? cleaned;
}

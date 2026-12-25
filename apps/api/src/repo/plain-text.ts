/**
 * Plain-text summary of an item description for result lists.
 *
 * Descriptions are authored as HTML (archive.org allows a small tag set) and can be very long. A
 * result list wants one short line of words: no markup, no line breaks. This is computed in the
 * engine so no markup ever reaches a list; the reader still treats the result as text.
 */

/** About how long a summary is before it is cut (the cut lands on a word boundary). */
export const DESCRIPTION_SUMMARY_LENGTH = 300;

/** Input beyond this is not looked at: a summary needs only the start of a description. */
const MAX_SCAN = 20_000;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,15});/g, (whole, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      // Control characters, surrogates and out-of-range values become a space.
      if (!Number.isFinite(code) || code < 0x20 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return ' ';
      }
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/**
 * HTML (or plain text) to plain text on one line: comments, `<script>`/`<style>` blocks with their
 * content, and every tag are removed; entities are decoded once (so `&lt;b&gt;` reads `<b>`, as
 * written); whitespace is collapsed.
 */
export function htmlToPlainText(html: string): string {
  let s = html.length > MAX_SCAN ? html.slice(0, MAX_SCAN) : html;
  s = s.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');
  // A block that never closes hides the rest, which is what a browser would do with it.
  s = s.replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
  // A tag starts with `<` then a letter, `/`, `!` or `?`; "3 < 4" keeps its sign.
  s = s.replace(/<[a-zA-Z/!?][^>]*(?:>|$)/g, ' ');
  s = decodeEntities(s);
  // Control characters (and the whitespace among them) become plain spaces.
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u00a0\u2028\u2029]+/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

/** Cut `text` to about `max` characters at a word boundary, with an ellipsis when cut. */
export function truncateAtWord(text: string, max: number = DESCRIPTION_SUMMARY_LENGTH): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const head = chars.slice(0, max).join('');
  const lastSpace = head.lastIndexOf(' ');
  // A single very long word (no space in the second half) is cut where it stands.
  const cut = lastSpace >= max / 2 ? head.slice(0, lastSpace) : head;
  return `${cut.replace(/[\s.,;:!?\u2013\u2014-]+$/u, '')}\u2026`;
}

/**
 * The summary a result list shows for an item: its first non-empty `description` value as plain
 * text, cut to about {@link DESCRIPTION_SUMMARY_LENGTH} characters. Undefined when there is nothing
 * to show.
 */
export function descriptionSummary(values: readonly string[] | undefined): string | undefined {
  for (const value of values ?? []) {
    const text = htmlToPlainText(value);
    if (text) return truncateAtWord(text);
  }
  return undefined;
}

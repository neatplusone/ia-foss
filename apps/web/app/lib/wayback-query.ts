/** What was typed into the Wayback search (it follows `/web/` and `*` in the path): a web address to look up, or words to search site names for.
 *  Pure, no I/O. */

/** The least a search hit must carry to be merged; the caller's own type passes through. */
interface Hit {
  host: string;
  captures: number;
}

export type WaybackQuery =
  | { kind: 'address' }
  /** `words` are the ones the site search can take, lower-cased, each once; possibly none. */
  | { kind: 'keywords'; words: string[] };

/** One word the site search takes: 2 to 63 letters, digits or hyphens, not starting with a hyphen. */
const WORD = /^[a-z0-9][a-z0-9-]{1,62}$/;
/** A search asks about at most this many words; the rest are left out. */
export const MAX_WORDS = 5;

/** The searchable words of a phrase: `Storm  Games!` → `storm`, `games`. */
export function searchWords(text: string): string[] {
  const words: string[] = [];
  // Split on what separates words; a word with a letter the search cannot take (`bücher`) is left
  // out whole instead of being searched for in pieces.
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}-]+/u)) {
    const word = raw.replace(/^-+|-+$/g, '');
    if (WORD.test(word) && !words.includes(word)) words.push(word);
    if (words.length === MAX_WORDS) break;
  }
  return words;
}

/**
 * Is this a web address or a search? `input` is the address part of the path, decoded, with or
 * without its scheme (the router may have collapsed `//` to `/`).
 *
 * An address: anything that names a host the way addresses do — it has a dot (`example.com`,
 * `bücher.example`, `192.168.0.1`), or brackets (`[::1]`), or a scheme, a port, a path or a query
 * (`http://intranet`, `localhost:8080`, `intranet/wiki`). A space in the PATH does not change
 * that (`example.com/my file.html`).
 *
 * A search: anything with a space in the host part (`storm games`, `storm.region games`), and a
 * bare word with no dot (`channel42`). A dotless host followed by a path is a search too once a
 * space appears anywhere (`rock/pop music`), unless a scheme says otherwise.
 */
export function classifyWaybackQuery(input: string): WaybackQuery {
  const text = input.trim();
  const scheme = /^https?:\/+/i.test(text);
  const rest = text.replace(/^https?:\/+/i, '');
  const cut = rest.search(/[/?#]/);
  const host = cut < 0 ? rest : rest.slice(0, cut);
  const tail = cut < 0 ? '' : rest.slice(cut);
  const keywords = (): WaybackQuery => ({ kind: 'keywords', words: searchWords(rest) });

  if (/\s/.test(host)) return keywords();
  if (host === '') return { kind: 'address' };
  if (host.includes('.') || /^\[[0-9a-f:.]+\](:\d+)?$/i.test(host)) return { kind: 'address' };
  if (scheme) return { kind: 'address' };
  // No dot from here on: `localhost:8080`, `intranet/wiki`, `storm*` — or just words.
  if (/\s/.test(rest)) return keywords();
  if (/:\d+$/.test(host) || tail !== '' || host.endsWith('*')) return { kind: 'address' };
  return keywords();
}

/**
 * One list out of one result list per word. Sites matching more of the words come first (a site
 * named for every word leads), then the order of the first list a site appeared in, which is the
 * search's own.
 */
export function mergeSiteHits<T extends Hit>(lists: T[][]): T[] {
  const seen = new Map<string, { hit: T; words: number; order: number }>();
  let order = 0;
  for (const list of lists) {
    const inThisList = new Set<string>();
    for (const hit of list) {
      if (inThisList.has(hit.host)) continue;
      inThisList.add(hit.host);
      const had = seen.get(hit.host);
      if (had) had.words += 1;
      else seen.set(hit.host, { hit, words: 1, order: order++ });
    }
  }
  return [...seen.values()]
    .sort((a, b) => b.words - a.words || a.order - b.order)
    .map((entry) => entry.hit);
}

/**
 * A host name cut into the parts that match a searched word and the parts between, in order, for
 * showing the matches in bold. Overlapping matches (`storm`, `stormwatch`) become one part.
 */
export function hostParts(host: string, words: string[]): { text: string; hit: boolean }[] {
  const low = host.toLowerCase();
  const marked = new Array<boolean>(host.length).fill(false);
  for (const word of words) {
    if (!word) continue;
    for (let at = low.indexOf(word); at >= 0; at = low.indexOf(word, at + 1)) {
      marked.fill(true, at, at + word.length);
    }
  }
  const parts: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < host.length; i++) {
    const last = parts[parts.length - 1];
    if (last && last.hit === marked[i]) last.text += host[i];
    else parts.push({ text: host[i]!, hit: marked[i]! });
  }
  return parts;
}

/**
 * Slugify a title into a candidate identifier: strip diacritics, lowercase, collapse any run of
 * non-`[a-z0-9]` into a single `-`, trim leading/trailing `-`, and cap at 100 chars. The result
 * (when non-empty and ≥3 chars) always satisfies {@link IDENTIFIER_RE} — it is lowercase
 * alphanumeric with internal hyphens and an alphanumeric first char.
 */
export function slugify(title: string): string {
  const ascii = title.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  let slug = ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length > 100) {
    slug = slug.slice(0, 100).replace(/-+$/g, '');
  }
  return slug;
}

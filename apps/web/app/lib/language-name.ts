/**
 * A language's name for a language code, as visitors should see it: `lit` → Lithuanian,
 * `eng` → English. Items carry whatever the uploader typed — a two- or three-letter code, a code
 * with a region (`en-US`), or already a name ("English") — so anything that is not a code the
 * browser or server knows is shown exactly as it was written. Nothing is ever dropped.
 */
let names: Intl.DisplayNames | null | undefined;

function displayNames(): Intl.DisplayNames | null {
  if (names === undefined) {
    try {
      names = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
    } catch {
      names = null;
    }
  }
  return names;
}

const CODE = /^[a-z]{2,3}([-_][a-z0-9]{2,8})*$/i;

export function languageName(code: string): string {
  const raw = code.trim();
  if (!CODE.test(raw)) return code;
  try {
    return displayNames()?.of(raw.replace(/_/g, '-')) || code;
  } catch {
    return code;
  }
}

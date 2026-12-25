/**
 * The topics a list of `subject` values holds. archive.org lets one value carry several,
 * separated by `;` (`BBC Click; tech show;`), and shows each as its own link. Trimmed, blanks
 * dropped, each topic once, in the order written. The items service splits the same way when it
 * finds and counts topics (apps/api/src/repo/types.ts `subjectParts`).
 */
export function subjectParts(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    for (const part of v.split(';')) {
      // The same characters the items service trims (not every Unicode space), so the link a
      // topic gets is the value the service finds.
      const t = part.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '');
      if (t && !out.includes(t)) out.push(t);
    }
  }
  return out;
}

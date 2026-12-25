/**
 * Where a .warc, .warc.gz or .wacz added on the import page goes — SERVER ONLY, the operator's
 * choice (`IA_WEB_FILE_IMPORT`):
 *  - `wayback` (default): straight into the Wayback, with no item in the library. Listed on the
 *    import page, where it can be removed again.
 *  - `item`: kept as a file in a new item (or one of yours), whose pages then appear in the Wayback;
 *    deleting the file, or making the item private, takes them down.
 */
export type WebFileMode = 'wayback' | 'item';

export function webFileMode(env: Record<string, string | undefined> = process.env): WebFileMode {
  return (env.IA_WEB_FILE_IMPORT ?? '').trim().toLowerCase() === 'item' ? 'item' : 'wayback';
}

/**
 * The book reader's place in the address, as archive.org writes it:
 * `/details/{item}/page/n15/mode/2up` is the sixteenth leaf (`n` counts from 0) in the two-page
 * view. `/page/16` (no `n`) is also read, as the sixteenth leaf. Pure, so it is shared by the reader
 * (which writes the address as pages turn) and its tests.
 */
export interface ReaderAddress {
  /** `/details/{item}`: the address without the reader's part. */
  base: string;
  /** 1-based page, when the address names one. */
  page?: number;
  /** One page or two side by side, when the address says. */
  spread?: 1 | 2;
}

const SHAPE = /^(\/details\/[^/]+)(?:\/page\/(n?)(\d{1,6}))?(?:\/mode\/(1up|2up|thumb))?\/?$/;

export function parseReaderAddress(pathname: string): ReaderAddress | null {
  const m = SHAPE.exec(pathname);
  if (!m) return null;
  const at: ReaderAddress = { base: m[1]! };
  if (m[3] !== undefined) {
    const n = Number(m[3]);
    at.page = m[2] === 'n' ? n + 1 : Math.max(1, n);
  }
  if (m[4] === '1up') at.spread = 1;
  if (m[4] === '2up') at.spread = 2;
  return at;
}

export function readerAddress(base: string, page: number, spread: 1 | 2): string {
  const leaf = Math.max(0, Math.floor(page) - 1);
  return `${base}/page/n${leaf}/mode/${spread}up`;
}

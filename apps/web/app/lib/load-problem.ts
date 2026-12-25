/**
 * What to tell a visitor when a page's content could not be fetched. The fetchers report a
 * technical string; the only case worth telling apart for the reader is "you are going too
 * fast", because waiting is the cure and "try again in a moment" (at once) makes it worse.
 */
export function loadProblem(error: string | undefined, what: string): string {
  if (error && /\b429\b/.test(error)) {
    return 'You are opening pages faster than this archive allows. Please wait a minute, then try again.';
  }
  return `${what} could not be loaded right now. Please try again in a moment.`;
}

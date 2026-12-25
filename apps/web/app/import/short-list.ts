/**
 * Keep a long list of imports short: everything still running, plus the few most recent finished
 * ones. The rest is behind "Show all". Pure; the lists arrive newest first.
 */
export const SHORT_LIST = 5;

export function shortList<T>(rows: readonly T[], isRunning: (row: T) => boolean, showAll: boolean): T[] {
  if (showAll) return [...rows];
  let finished = 0;
  return rows.filter((r) => isRunning(r) || finished++ < SHORT_LIST);
}

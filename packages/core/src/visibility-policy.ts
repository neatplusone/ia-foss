/**
 * Which visibilities people may give their items on this archive — the archive's own choice.
 *
 *   IA_ITEM_VISIBILITY   a comma list from: public, unlisted, private. Unset = all three.
 *
 * Examples: `public` (everything uploaded is public), `public,unlisted`, `private` (a personal
 * vault). The FIRST one listed is what a new item gets when the uploader does not choose.
 * It governs what can be chosen from now on: items that already have another visibility keep it
 * until their owner changes it.
 */
import { Visibility } from './domain.js';

const ALL: Visibility[] = ['public', 'unlisted', 'private'];

type Env = Record<string, string | undefined>;

export function allowedVisibilities(env: Env = process.env): Visibility[] {
  const out: Visibility[] = [];
  for (const part of (env.IA_ITEM_VISIBILITY ?? '').split(',')) {
    const parsed = Visibility.safeParse(part.trim().toLowerCase());
    if (parsed.success && !out.includes(parsed.data)) out.push(parsed.data);
  }
  // Nothing usable written (unset, or only misspellings) → no restriction, rather than no uploads.
  return out.length > 0 ? out : [...ALL];
}

export function defaultVisibility(env: Env = process.env): Visibility {
  return allowedVisibilities(env)[0]!;
}

export function isVisibilityAllowed(v: string, env: Env = process.env): boolean {
  return (allowedVisibilities(env) as string[]).includes(v);
}

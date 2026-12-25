/**
 * The fixed set of item-flag reasons (archive.org's "Flag this item for" panel). Pure constants —
 * NO server imports — so both the client FlagButton and the server-only flag persistence can share
 * them without pulling the Prisma client into the browser bundle.
 */
export const FLAG_REASONS = [
  'Graphic Violence',
  'Explicit Sexual Content',
  'Hate Speech',
  'Misinformation/Disinformation',
  'Marketing/Phishing/Advertising',
  'Misleading/Inaccurate/Missing Metadata',
] as const;

export type FlagReason = (typeof FLAG_REASONS)[number];

export function isFlagReason(value: unknown): value is FlagReason {
  return typeof value === 'string' && (FLAG_REASONS as readonly string[]).includes(value);
}

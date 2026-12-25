/**
 * The activity record's sentence for a test email. Pure. Kept with the Email page; the Activity
 * page asks here first for records whose kind starts with `mail.`.
 */
const PROBLEM: Record<string, string> = {
  connect: 'could not connect to the mail server',
  encryption: 'no encrypted connection could be agreed',
  'sign-in': 'the mail server refused the sign-in',
  sender: 'the mail server refused the sender address',
  recipient: 'the mail server refused that address',
  timeout: 'the mail server did not answer in time',
  refused: 'the mail server refused the message',
};

export function describeMailAudit(row: { action: string; target: string | null; detail: unknown }): string | null {
  if (row.action !== 'mail.test') return null;
  const d = row.detail && typeof row.detail === 'object' && !Array.isArray(row.detail) ? (row.detail as Record<string, unknown>) : {};
  const to = (row.target ?? '').slice(0, 254) || 'an address';
  if (d.ok === true) return `sent a test email to ${to}`;
  const why = typeof d.problem === 'string' ? PROBLEM[d.problem] : undefined;
  return `tried to send a test email to ${to}; it was not sent${why ? ` (${why})` : ''}`;
}

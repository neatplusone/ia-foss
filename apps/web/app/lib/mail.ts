/**
 * Plain-text mail from the archive itself (not sign-in mail, which lib/auth.ts sends). SERVER ONLY.
 * Uses the same `SMTP_*` settings. Without `SMTP_HOST` nothing is sent and `false` comes back.
 */
import nodemailer from 'nodemailer';

export const mailConfigured = (): boolean => Boolean(process.env.SMTP_HOST);

export async function sendPlainMail(to: string, subject: string, text: string): Promise<boolean> {
  const host = process.env.SMTP_HOST;
  if (!host) return false;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  try {
    const transport = nodemailer.createTransport({
      host,
      port: Number(process.env.SMTP_PORT ?? '1025'),
      secure: (process.env.SMTP_SECURE ?? '').toLowerCase() === 'true',
      ...(user && pass ? { auth: { user, pass } } : {}),
    });
    await transport.sendMail({
      from: process.env.SMTP_FROM || 'IA-FOSS <no-reply@localhost>',
      to,
      // one line each: nothing a requester typed can add headers
      subject: subject.replace(/[\r\n]+/g, ' ').slice(0, 200),
      text,
    });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Administration → Email: what is set, and a test message. Nothing below returns or logs the
// password or the user name; the outcomes are fixed sentences, never the mail server's own words
// (those can repeat what was sent to it).
// ---------------------------------------------------------------------------------------------

type MailEnv = Record<string, string | undefined>;

/** The facts about outgoing mail that are safe to show an administrator. Never the password. */
export interface MailSettings {
  host: string;
  port: number;
  /** Encrypted from the first byte (usually port 465); otherwise the server may upgrade later. */
  secure: boolean;
  from: string;
  /** A user name and a password are both set, so the archive signs in to the mail server. */
  signsIn: boolean;
}

/** What is set for outgoing mail, or null when it is not set up. */
export function mailSettings(env: MailEnv = process.env): MailSettings | null {
  const host = env.SMTP_HOST;
  if (!host) return null;
  return {
    host,
    port: Number(env.SMTP_PORT ?? '1025'),
    secure: (env.SMTP_SECURE ?? '').toLowerCase() === 'true',
    from: env.SMTP_FROM || 'IA-FOSS <no-reply@localhost>',
    signsIn: Boolean(env.SMTP_USER && env.SMTP_PASS),
  };
}

/**
 * One address a message may be sent to, lower-cased, or null when it is not one. Stricter than a
 * form check: nothing that could name a second recipient or add a header gets through.
 */
export function checkMailAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const a = raw.trim().toLowerCase();
  if (a.length < 3 || a.length > 254) return null;
  if (!/^[^\s@,;:<>()[\]\\"'\u0000-\u001f\u007f]+@[^\s@,;:<>()[\]\\"'\u0000-\u001f\u007f]+\.[^\s@,;:<>()[\]\\"'\u0000-\u001f\u007f]+$/.test(a)) {
    return null;
  }
  return a;
}

export type MailProblem =
  | 'not-set-up'
  | 'address'
  | 'connect'
  | 'encryption'
  | 'sign-in'
  | 'sender'
  | 'recipient'
  | 'timeout'
  | 'refused'
  | 'other';

export type MailOutcome = { ok: true; message: string } | { ok: false; problem: MailProblem; message: string };

const PROBLEM_TEXT: Record<Exclude<MailProblem, 'not-set-up' | 'address'>, string> = {
  connect:
    'Could not connect to the mail server. Check its name and port, and that this server is allowed to reach it.',
  encryption:
    'The mail server and this archive could not agree on an encrypted connection. Check the port and the “secure” setting (true is usually for port 465, false for 587 or 25).',
  'sign-in': 'The mail server refused the sign-in. Check the user name and password set for outgoing mail.',
  sender:
    'The mail server refused the sender address. Check the “from” address; many servers only accept the address of the account that signs in.',
  recipient: 'The mail server refused the address the message was going to.',
  timeout: 'The mail server did not answer in time. Check its name and port, and that nothing blocks the connection.',
  refused: 'The mail server connected and signed in, but refused the message itself.',
  other: 'The message could not be sent. The mail server gave a reason this page does not know.',
};

function problemOf(err: unknown): Exclude<MailProblem, 'not-set-up' | 'address'> {
  const e = (err ?? {}) as { code?: unknown; command?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  const command = typeof e.command === 'string' ? e.command : '';
  if (code === 'ETIMEDOUT') return 'timeout';
  if (code === 'EAUTH' || code === 'ENOAUTH' || code === 'EOAUTH2') return 'sign-in';
  if (code === 'ETLS' || code === 'EREQUIRETLS' || /^(ERR_SSL|ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY)/.test(code)) {
    return 'encryption';
  }
  if (code === 'EENVELOPE') return command === 'MAIL FROM' ? 'sender' : command === 'RCPT TO' ? 'recipient' : 'refused';
  if (code === 'EMESSAGE') return 'refused';
  if (['ECONNECTION', 'ESOCKET', 'EDNS', 'ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EAI_AGAIN'].includes(code)) {
    return 'connect';
  }
  return 'other';
}

/** How long a test message may take in all before it is given up on. */
export const TEST_MAIL_TIMEOUT_MS = 10_000;

/**
 * Send one short test message with the settings in use and say, in plain words, how it went.
 * Never throws. `to` is checked here again, whatever the caller did.
 */
export async function sendTestMail(
  to: string,
  opts: { timeoutMs?: number; env?: MailEnv; now?: Date } = {},
): Promise<MailOutcome> {
  const env = opts.env ?? process.env;
  const settings = mailSettings(env);
  if (!settings) {
    return { ok: false, problem: 'not-set-up', message: 'Outgoing mail is not set up on this archive, so nothing was sent.' };
  }
  const address = checkMailAddress(to);
  if (!address) return { ok: false, problem: 'address', message: 'That does not look like an email address.' };
  const timeoutMs = Math.max(200, opts.timeoutMs ?? TEST_MAIL_TIMEOUT_MS);
  const user = env.SMTP_USER;
  const pass = env.SMTP_PASS;
  const transport = nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    dnsTimeout: timeoutMs,
    ...(user && pass ? { auth: { user, pass } } : {}),
  });
  const sentAt = (opts.now ?? new Date()).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sending = transport.sendMail({
      from: settings.from,
      to: address,
      subject: 'Test email from your archive',
      text:
        `This is a test message, sent ${sentAt} because an administrator of the archive asked for one.\n\n` +
        `It arrived, so outgoing mail works. There is nothing you need to do.\n`,
    });
    sending.catch(() => {}); // if the clock below wins, a later failure must not go unhandled
    await Promise.race([
      sending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
      }),
    ]);
    return { ok: true, message: `The mail server accepted the message for ${address}. Look for it in that inbox; it can take a minute, and may land in the spam folder.` };
  } catch (err) {
    const problem = problemOf(err);
    return { ok: false, problem, message: PROBLEM_TEXT[problem] };
  } finally {
    if (timer) clearTimeout(timer);
    try {
      transport.close();
    } catch {
      /* nothing to close */
    }
  }
}

// One administrator may ask for a few test messages a minute, not a stream of them.
const TEST_SENDS = new Map<string, number[]>();
export const TEST_MAIL_PER_MINUTE = 3;
export function mayTestMail(userId: string, now = Date.now()): boolean {
  const recent = (TEST_SENDS.get(userId) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= TEST_MAIL_PER_MINUTE) {
    TEST_SENDS.set(userId, recent);
    return false;
  }
  recent.push(now);
  TEST_SENDS.set(userId, recent);
  if (TEST_SENDS.size > 1000) for (const [k, v] of TEST_SENDS) if (v.every((t) => now - t >= 60_000)) TEST_SENDS.delete(k);
  return true;
}

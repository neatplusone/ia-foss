/**
 * "Email me the results" and "Email me a WACZ file with the results". SERVER ONLY.
 *
 * The WEB engine runs the saves and knows when one is finished; this app holds the accounts and
 * the mail settings. So the engine only marks a finished save "mail due", and this file, now and
 * then, takes what is due, writes the mail and sends it.
 *
 * Who gets mail: the account that made the save, at its own confirmed address, and nobody else.
 * The address is read from the accounts table at the moment of sending. A save remembers only a
 * fingerprint of the address it was made for (lib/save-jobs.ts `mailFingerprint`): if the account
 * has gone, is no longer confirmed, or has a different address by now, nothing is sent. No
 * address ever comes from a request.
 *
 * Sent once, as far as mail allows: the engine hands a save to one sender at a time, for a
 * limited time (a lease), and takes the answer only from that sender. A send that fails for a
 * passing reason is tried again later, a few times. If this app is cut off after the mail server
 * accepted a message and before the engine was told, that message is sent a second time when the
 * lease runs out; both copies carry the same Message-ID.
 *
 * Uses the same `SMTP_*` settings as lib/mail.ts and lib/auth.ts. This file has its own sender
 * because a WACZ goes out as an attachment, which the plain-text helper there does not do.
 */
import nodemailer from 'nodemailer';
import { mailConfigured } from './mail';
import { SAVE_ENGINE_BASE, mailFingerprint, type EngineJob, type EnginePage } from './save-jobs';

const POLL_MS = 20_000;
const PER_ROUND = 10; // mails sent in one round, one after the other
const LISTED = 100; // pages named in one mail; the rest are counted
const SITE = () => (process.env.IA_BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');

/** The largest mail we send, attachment included, as it travels (base64 makes a file a third larger). */
export function mailLimitBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = (env.IA_SAVE_WACZ_MAIL_MAX_MB ?? '').trim();
  const mb = /^\d+$/.test(raw) ? Number(raw) : 20;
  return Math.max(0, Math.min(mb, 100)) * 1024 * 1024;
}

/** The largest file that still fits in a mail of `limit` bytes once encoded, with room for the text. */
export function attachableBytes(limit: number): number {
  return Math.max(0, Math.floor(((limit - 64 * 1024) * 3) / 4 / 1.03));
}

/** One line of text from something that came from the web: no line breaks, no control characters. */
export function oneLine(value: unknown, max = 500): string {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, max);
}

/** `20261118140355` → `2026-11-18 14:03` (UTC). */
export function stamp(ts: string | undefined): string {
  return ts && /^\d{14}$/.test(ts)
    ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ${ts.slice(8, 10)}:${ts.slice(10, 12)}`
    : '';
}

const captureLink = (site: string, p: EnginePage) => `${site}/web/${p.timestamp}/${oneLine(p.url, 2000)}`;

export type WaczPart =
  | { kind: 'attached' }
  | { kind: 'link'; href: string; until: string }
  | { kind: 'none' };

/** The mail for one finished save: subject and plain text. Pure, so it is tested without a mail server. */
export function composeSaveMail(job: EngineJob, site: string, wacz: WaczPart): { subject: string; text: string } {
  const first = job.pages[0];
  const address = oneLine(job.url, 2000);
  const lines: string[] = [];
  if (job.status !== 'done' || !first || first.state !== 'saved') {
    lines.push(
      'You asked this archive to save a page and to email you the result.',
      '',
      `Page: ${address}`,
      `It could not be saved: ${oneLine(job.error ?? first?.reason ?? 'the page could not be fetched.')}`,
    );
    lines.push('', `You can try again here: ${site}/save`);
    return { subject: `Your page could not be saved: ${address}`.slice(0, 200), text: lines.join('\n') + '\n' };
  }
  lines.push(
    'You asked this archive to save a page and to email you the result.',
    '',
    `Page: ${address}`,
    `Saved: ${stamp(first.timestamp)} (UTC)`,
    `View it: ${captureLink(site, first)}`,
  );
  if (first.screenshot) {
    lines.push(`Screenshot: ${site}/api/save/screenshot?url=${encodeURIComponent(first.url)}&ts=${first.timestamp}`);
  }
  for (const note of first.notes ?? []) lines.push(oneLine(note));
  const linked = job.pages.slice(1);
  if (linked.length) {
    const saved = linked.filter((p) => p.state === 'saved');
    const not = linked.filter((p) => p.state !== 'saved');
    lines.push('', `Pages it links to: ${saved.length} saved, ${not.length} not saved.`);
    if (saved.length) {
      lines.push('', 'Saved:');
      for (const p of saved.slice(0, LISTED)) lines.push(`  ${oneLine(p.url, 2000)}`, `    ${captureLink(site, p)}`);
      if (saved.length > LISTED) lines.push(`  ... and ${saved.length - LISTED} more.`);
    }
    if (not.length) {
      lines.push('', 'Not saved:');
      for (const p of not.slice(0, LISTED)) {
        lines.push(`  ${oneLine(p.url, 2000)}`, `    ${oneLine(p.reason ?? 'It could not be saved.')}`);
      }
      if (not.length > LISTED) lines.push(`  ... and ${not.length - LISTED} more.`);
    }
  }
  if (job.options.mail_wacz) {
    lines.push('');
    if (wacz.kind === 'attached') {
      lines.push('The saved pages are attached as one WACZ file. It can be opened with a web archive viewer.');
    } else if (wacz.kind === 'link') {
      lines.push(
        'The WACZ file with the saved pages is too large to send by email.',
        `You can download it until ${wacz.until} (UTC), signed in to your account:`,
        wacz.href,
      );
    } else {
      lines.push('The WACZ file with the saved pages could not be prepared.');
    }
  }
  lines.push('', `You are getting this because an email was asked for when the page was saved at ${site}.`);
  return { subject: `Your saved page: ${address}`.slice(0, 200), text: lines.join('\n') + '\n' };
}

function transport() {
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? '1025'),
    secure: (process.env.SMTP_SECURE ?? '').toLowerCase() === 'true',
    ...(user && pass ? { auth: { user, pass } } : {}),
    // A mail server that stops answering must not hold a save's turn for longer than its lease.
    connectionTimeout: 30_000,
    greetingTimeout: 30_000,
    socketTimeout: 120_000,
  });
}

/** The WACZ of a save, when it is small enough to attach; otherwise what to say instead. */
async function fetchWacz(job: EngineJob, site: string, maxBytes: number): Promise<{ part: WaczPart; file?: Buffer }> {
  if (!job.wacz_until) return { part: { kind: 'none' } };
  const link: WaczPart = {
    kind: 'link',
    href: `${site}/api/save/${job.id}/wacz`,
    until: job.wacz_until.slice(0, 16).replace('T', ' '),
  };
  try {
    const res = await fetch(`${SAVE_ENGINE_BASE}/internal/save/jobs/${job.id}/wacz`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(4 * 60_000),
    });
    if (!res.ok || !res.body) {
      // Nothing can be packaged (any more), as opposed to "not right now".
      return { part: [404, 410, 413].includes(res.status) ? { kind: 'none' } : link };
    }
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > maxBytes) {
      await res.body.cancel().catch(() => {});
      return { part: link };
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return { part: link };
      }
      chunks.push(Buffer.from(value));
    }
    return { part: { kind: 'attached' }, file: Buffer.concat(chunks) };
  } catch {
    return { part: link };
  }
}

export interface Account {
  email: string;
  emailVerified: boolean;
}

export interface MailerDeps {
  /** The account as it is now, or null when it is gone. */
  account: (userId: string) => Promise<Account | null>;
  /** Hand the message to the mail server. Rejects with `responseCode` 5xx when it will never be taken. */
  send: (message: {
    to: string;
    subject: string;
    text: string;
    messageId: string;
    attachment?: { filename: string; content: Buffer };
  }) => Promise<void>;
  wacz: (job: EngineJob, site: string, maxBytes: number) => Promise<{ part: WaczPart; file?: Buffer }>;
  report: (jobId: string, lease: string, outcome: 'sent' | 'dropped' | 'retry', note?: string) => Promise<void>;
}

/**
 * Send (or decide not to send) the mail for one save the engine handed out. Exported with its
 * dependencies as arguments so the rules are tested without a database or a mail server.
 */
export async function deliver(job: EngineJob, deps: MailerDeps, site = SITE()): Promise<'sent' | 'dropped' | 'retry'> {
  const lease = job.lease ?? '';
  const drop = async (note: string) => {
    await deps.report(job.id, lease, 'dropped', note);
    return 'dropped' as const;
  };
  if (!job.actor || job.actor.startsWith('visitor:') || !job.mail_to) {
    return drop('No email was sent: this save was not made from an account.');
  }
  let account: Account | null;
  try {
    account = await deps.account(job.actor);
  } catch {
    await deps.report(job.id, lease, 'retry');
    return 'retry';
  }
  if (!account || !account.emailVerified || mailFingerprint(account.email) !== job.mail_to) {
    return drop('No email was sent: the address of the account changed or is not confirmed.');
  }
  let wacz: { part: WaczPart; file?: Buffer } = { part: { kind: 'none' } };
  if (job.options.mail_wacz && job.status === 'done') {
    wacz = await deps.wacz(job, site, attachableBytes(mailLimitBytes()));
  }
  const { subject, text } = composeSaveMail(job, site, wacz.part);
  let host = 'localhost';
  try {
    host = new URL(site).hostname;
  } catch {
    /* keep the default */
  }
  const first = job.pages.find((p) => p.timestamp);
  try {
    await deps.send({
      to: account.email,
      subject,
      text,
      // The same for every attempt of the same save, so a second copy can be told from a new mail.
      messageId: `<save-${job.id.toLowerCase()}@${host}>`,
      ...(wacz.file
        ? { attachment: { filename: `saved-pages-${first?.timestamp ?? job.id}.wacz`, content: wacz.file } }
        : {}),
    });
  } catch (err) {
    const code = (err as { responseCode?: number } | null)?.responseCode ?? 0;
    // 5xx: the mail server will never take this message. Anything else may pass.
    if (code >= 500 && code < 600) return drop('The email could not be delivered.');
    await deps.report(job.id, lease, 'retry');
    return 'retry';
  }
  await deps.report(job.id, lease, 'sent');
  return 'sent';
}

async function report(jobId: string, lease: string, outcome: string, note?: string): Promise<void> {
  await fetch(`${SAVE_ENGINE_BASE}/internal/save/mail/${jobId}`, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lease, outcome, note: note ?? '' }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
}

/** The real thing: the accounts table, the mail server from `SMTP_*`, the engine. */
export async function realDeps(): Promise<MailerDeps> {
  const mailer = transport();
  return {
    account: async (id) => {
      const { getPrisma } = await import('@ia-foss/db');
      return getPrisma().user.findUnique({ where: { id }, select: { email: true, emailVerified: true } });
    },
    send: async (m) => {
      await mailer.sendMail({
        from: process.env.SMTP_FROM || 'IA-FOSS <no-reply@localhost>',
        to: m.to,
        subject: oneLine(m.subject, 200),
        text: m.text,
        messageId: m.messageId,
        headers: { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' },
        ...(m.attachment
          ? { attachments: [{ filename: m.attachment.filename, content: m.attachment.content, contentType: 'application/wacz' }] }
          : {}),
      });
    },
    wacz: fetchWacz,
    report,
  };
}

let running = false;

/** One round: take what is due and send it. Never throws. */
export async function sendDueSaveMail(): Promise<void> {
  if (running || !mailConfigured()) return;
  running = true;
  try {
    // One save at a time: its lease (how long the engine keeps it for this sender alone) starts
    // when it is handed out, so nothing is taken before its turn to be sent has come.
    let deps: MailerDeps | null = null;
    for (let sent = 0; sent < PER_ROUND; sent++) {
      const res = await fetch(`${SAVE_ENGINE_BASE}/internal/save/mail/due?limit=1`, {
        method: 'POST',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return;
      const job = ((await res.json()) as { jobs?: EngineJob[] }).jobs?.[0];
      if (!job) return;
      deps ??= await realDeps();
      await deliver(job, deps).catch(() => {});
    }
  } catch {
    /* the engine is not answering; the next round asks again */
  } finally {
    running = false;
  }
}

const STARTED = Symbol.for('ia-foss.save-mailer');

/**
 * Start looking for due mail every little while (once per process, however often it is called).
 * Called when the app starts (instrumentation.ts) and, to be sure, from the save routes.
 */
export function startSaveMailer(): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (g[STARTED] || process.env.NODE_ENV === 'test') return;
  const timer = setInterval(() => void sendDueSaveMail(), POLL_MS);
  timer.unref?.();
  g[STARTED] = timer;
}

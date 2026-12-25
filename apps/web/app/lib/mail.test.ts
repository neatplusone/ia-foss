import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkMailAddress, mailConfigured, mailSettings, mayTestMail, sendTestMail, TEST_MAIL_PER_MINUTE } from './mail';

/**
 * A mail server that only exists inside this test: it listens on a free local port, speaks just
 * enough SMTP for one message, keeps everything it was sent, and delivers nothing anywhere.
 */
type Mode = 'accept' | 'refuse-sign-in' | 'refuse-sender' | 'refuse-recipient' | 'refuse-message' | 'silent';
interface Sink {
  port: number;
  lines: string[];
  close(): Promise<void>;
}
function startSink(mode: Mode): Promise<Sink> {
  const lines: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    if (mode === 'silent') return; // accepts the connection and never says a word
    let buffer = '';
    let inData = false;
    socket.write('220 sink.test ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          lines.push(buffer.slice(0, end));
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write(mode === 'refuse-message' ? '554 5.7.1 not accepted\r\n' : '250 2.0.0 kept\r\n');
          continue;
        }
        const nl = buffer.indexOf('\r\n');
        if (nl < 0) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        lines.push(line);
        const verb = line.toUpperCase();
        if (verb.startsWith('EHLO') || verb.startsWith('HELO')) socket.write('250-sink.test\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (verb.startsWith('AUTH')) {
          socket.write(mode === 'refuse-sign-in' ? '535 5.7.8 no\r\n' : '235 2.7.0 ok\r\n');
        } else if (verb.startsWith('MAIL FROM')) {
          socket.write(mode === 'refuse-sender' ? '550 5.7.1 sender not allowed\r\n' : '250 ok\r\n');
        } else if (verb.startsWith('RCPT TO')) {
          socket.write(mode === 'refuse-recipient' ? '550 5.1.1 no such person\r\n' : '250 ok\r\n');
        } else if (verb === 'DATA') {
          inData = true;
          socket.write('354 go on\r\n');
        } else if (verb === 'QUIT') {
          socket.end('221 bye\r\n');
        } else socket.write('250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({
        port,
        lines,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

/** A local port nothing listens on. */
async function closedPort(): Promise<number> {
  const s = await startSink('accept');
  await s.close();
  return s.port;
}

const USER = 'sink-user-name';
const PASS = 'sink-PASSWORD-s3cret-9f2c';
const env = (port: number, more: Record<string, string> = {}) => ({
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: String(port),
  SMTP_FROM: 'Test Archive <archive@sink.test>',
  ...more,
});
const withSignIn = { SMTP_USER: USER, SMTP_PASS: PASS };

let sink: Sink | undefined;
afterEach(async () => {
  await sink?.close();
  sink = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Nothing secret in what is handed back, in any form it might be copied in. */
function expectNoSecrets(outcome: unknown) {
  const text = JSON.stringify(outcome);
  for (const secret of [PASS, USER, Buffer.from(PASS).toString('base64'), Buffer.from(`\0${USER}\0${PASS}`).toString('base64')]) {
    expect(text).not.toContain(secret);
  }
}

describe('mailConfigured / mailSettings', () => {
  it('is false when nothing is set, or the server name is empty', () => {
    vi.stubEnv('SMTP_HOST', '');
    expect(mailConfigured()).toBe(false);
    expect(mailSettings({})).toBeNull();
    expect(mailSettings({ SMTP_HOST: '', SMTP_PORT: '587', SMTP_USER: 'u', SMTP_PASS: 'p' })).toBeNull();
  });

  it('is false when only other settings are given (a port, a sender, a sign-in) but no server', () => {
    vi.stubEnv('SMTP_HOST', '');
    vi.stubEnv('SMTP_PORT', '587');
    vi.stubEnv('SMTP_FROM', 'a@b.test');
    vi.stubEnv('SMTP_USER', 'u');
    vi.stubEnv('SMTP_PASS', 'p');
    expect(mailConfigured()).toBe(false);
  });

  it('is true with a server name alone; the rest falls back to defaults', () => {
    vi.stubEnv('SMTP_HOST', 'mail.example.test');
    expect(mailConfigured()).toBe(true);
    expect(mailSettings({ SMTP_HOST: 'mail.example.test' })).toEqual({
      host: 'mail.example.test',
      port: 1025,
      secure: false,
      from: 'IA-FOSS <no-reply@localhost>',
      signsIn: false,
    });
  });

  it('reports the full settings without the user name or the password', () => {
    const s = mailSettings({ SMTP_HOST: 'mail.example.test', SMTP_PORT: '465', SMTP_SECURE: 'TRUE', SMTP_FROM: 'A <a@example.test>', ...withSignIn });
    expect(s).toEqual({ host: 'mail.example.test', port: 465, secure: true, from: 'A <a@example.test>', signsIn: true });
    expectNoSecrets(s);
  });

  it('does not count a user name without a password as signing in', () => {
    expect(mailSettings({ SMTP_HOST: 'h', SMTP_USER: 'u' })?.signsIn).toBe(false);
    expect(mailSettings({ SMTP_HOST: 'h', SMTP_PASS: 'p' })?.signsIn).toBe(false);
  });
});

describe('checkMailAddress', () => {
  it('accepts one plain address and lower-cases it', () => {
    expect(checkMailAddress('  Ada@Example.ORG ')).toBe('ada@example.org');
    expect(checkMailAddress('a.b+c@sub.example.org')).toBe('a.b+c@sub.example.org');
  });
  it('refuses anything else', () => {
    for (const bad of [
      '', 'ada', 'ada@', '@example.org', 'ada@example', 'a b@example.org', 'a@b@example.org',
      'a@example.org, b@example.org', 'a@example.org;b@example.org', 'Ada <a@example.org>', '"a"@example.org',
      'a@example.org\r\nBcc: b@example.org', 'a@example.org\nx', `${'a'.repeat(250)}@example.org`, null, undefined, 5, {},
    ]) {
      expect(checkMailAddress(bad)).toBeNull();
    }
  });
});

describe('sendTestMail', () => {
  it('says so and connects nowhere when mail is not set up', async () => {
    const out = await sendTestMail('ada@example.test', { env: {} });
    expect(out).toMatchObject({ ok: false, problem: 'not-set-up' });
  });

  it('refuses a bad address before connecting', async () => {
    sink = await startSink('accept');
    const out = await sendTestMail('ada@example.test\r\nBcc: x@example.test', { env: env(sink.port) });
    expect(out).toMatchObject({ ok: false, problem: 'address' });
    expect(sink.lines).toEqual([]);
  });

  it('sends one message to the address, signing in when a sign-in is set', async () => {
    sink = await startSink('accept');
    const out = await sendTestMail('Ada@Example.test', { env: env(sink.port, withSignIn), now: new Date('2026-11-18T14:05:09Z') });
    expect(out.ok).toBe(true);
    expect(out.message).toContain('ada@example.test');
    expect(sink.lines.some((l) => /^AUTH /i.test(l))).toBe(true);
    expect(sink.lines.filter((l) => /^MAIL FROM/i.test(l))).toEqual([expect.stringContaining('<archive@sink.test>')]);
    expect(sink.lines.filter((l) => /^RCPT TO/i.test(l))).toEqual([expect.stringContaining('<ada@example.test>')]);
    const message = sink.lines.find((l) => l.includes('Subject:')) ?? '';
    expect(message).toContain('Subject: Test email from your archive');
    expect(message).toContain('2026-11-18 14:05 UTC');
    expect(message).not.toContain(PASS);
    expect(message).not.toContain(USER);
    expectNoSecrets(out);
  });

  it('sends without signing in when no sign-in is set', async () => {
    sink = await startSink('accept');
    const out = await sendTestMail('ada@example.test', { env: env(sink.port) });
    expect(out.ok).toBe(true);
    expect(sink.lines.some((l) => /^AUTH /i.test(l))).toBe(false);
  });

  it('reports a refused sign-in', async () => {
    sink = await startSink('refuse-sign-in');
    const out = await sendTestMail('ada@example.test', { env: env(sink.port, withSignIn) });
    expect(out).toMatchObject({ ok: false, problem: 'sign-in' });
    expect(out.message).toMatch(/refused the sign-in/);
    expect(sink.lines.some((l) => /^MAIL FROM/i.test(l))).toBe(false);
    expectNoSecrets(out);
  });

  it('reports a refused sender address', async () => {
    sink = await startSink('refuse-sender');
    const out = await sendTestMail('ada@example.test', { env: env(sink.port, withSignIn) });
    expect(out).toMatchObject({ ok: false, problem: 'sender' });
    expect(out.message).toMatch(/sender address/);
    expectNoSecrets(out);
  });

  it('reports a refused recipient', async () => {
    sink = await startSink('refuse-recipient');
    const out = await sendTestMail('ada@example.test', { env: env(sink.port, withSignIn) });
    expect(out).toMatchObject({ ok: false, problem: 'recipient' });
    expectNoSecrets(out);
  });

  it('reports a message the server refused after accepting the addresses', async () => {
    sink = await startSink('refuse-message');
    const out = await sendTestMail('ada@example.test', { env: env(sink.port, withSignIn) });
    expect(out).toMatchObject({ ok: false, problem: 'refused' });
    expectNoSecrets(out);
  });

  it('reports a server that cannot be connected to', async () => {
    const out = await sendTestMail('ada@example.test', { env: env(await closedPort(), withSignIn) });
    expect(out).toMatchObject({ ok: false, problem: 'connect' });
    expect(out.message).toMatch(/Could not connect/);
    expectNoSecrets(out);
  });

  it('gives up on a server that never answers, within the time allowed', async () => {
    sink = await startSink('silent');
    const started = Date.now();
    const out = await sendTestMail('ada@example.test', { env: env(sink.port, withSignIn), timeoutMs: 400 });
    expect(out).toMatchObject({ ok: false, problem: 'timeout' });
    expect(out.message).toMatch(/did not answer in time/);
    expect(Date.now() - started).toBeLessThan(3000);
    expectNoSecrets(out);
  });

  it('writes nothing to the log, whatever happens', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    sink = await startSink('refuse-sign-in');
    await sendTestMail('ada@example.test', { env: env(sink.port, withSignIn) });
    await sendTestMail('ada@example.test', { env: env(await closedPort(), withSignIn) });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('mayTestMail', () => {
  it('allows a few a minute for one administrator, and counts each administrator alone', () => {
    const t = 1_000_000;
    for (let i = 0; i < TEST_MAIL_PER_MINUTE; i++) expect(mayTestMail('limit-a', t + i)).toBe(true);
    expect(mayTestMail('limit-a', t + 10)).toBe(false);
    expect(mayTestMail('limit-a', t + 59_000)).toBe(false);
    expect(mayTestMail('limit-b', t + 10)).toBe(true);
    expect(mayTestMail('limit-a', t + 60_001)).toBe(true);
  });
});

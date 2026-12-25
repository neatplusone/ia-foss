import { describe, expect, it } from 'vitest';
import { loadConfig, validateConfig } from './config.js';
import { fromWaybackTimestamp, toWaybackTimestamp } from './ids.js';

const baseEnv = {
  IA_BASE_URL: 'https://archive.example.org',
  IA_REPLAY_BASE_URL: 'https://replay.example.net',
  IA_DOWNLOAD_BASE_URL: 'https://dl.example.com',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/ia',
  REDIS_URL: 'redis://localhost:6379',
  IA_AUTH_SECRET: '96b14769ddb37addb8a596d9df04c18a3148199bb425b10420b462d8726b178f',
  S3_BUCKET: 'ia',
  S3_ACCESS_KEY_ID: 'key',
  S3_SECRET_ACCESS_KEY: 'secret',
};

describe('config', () => {
  it('defaults to closed self-host features', () => {
    const cfg = loadConfig(baseEnv);
    expect(cfg.mode).toBe('self-host');
    expect(cfg.features.openRegistration).toBe(false);
    expect(cfg.features.moderationQueue).toBe(false);
  });

  it('public mode opens registration and turns on moderation', () => {
    const cfg = loadConfig({ ...baseEnv, IA_MODE: 'public' });
    expect(cfg.features.openRegistration).toBe(true);
    expect(cfg.features.moderationQueue).toBe(true);
    expect(cfg.features.rateLimiting).toBe(true);
  });

  it('errors in public mode when replay shares the app site', () => {
    const cfg = loadConfig({
      ...baseEnv,
      IA_MODE: 'public',
      IA_REPLAY_BASE_URL: 'https://replay.example.org',
    });
    const problems = validateConfig(cfg);
    expect(problems.some((p) => p.path === 'replayBaseUrl' && p.severity === 'error')).toBe(true);
  });

  it('errors in public mode when download shares the app or replay site', () => {
    const cfg = loadConfig({
      ...baseEnv,
      IA_MODE: 'public',
      IA_DOWNLOAD_BASE_URL: 'https://dl.example.org', // same site as app (example.org)
    });
    const problems = validateConfig(cfg);
    expect(problems.some((p) => p.path === 'downloadBaseUrl' && p.severity === 'error')).toBe(true);
  });

  describe('IA_ORIGIN_ISOLATION=subdomain (archive.org layout)', () => {
    const originPaths = ['baseUrl', 'replayBaseUrl', 'downloadBaseUrl'];
    const layout = {
      ...baseEnv,
      IA_MODE: 'public',
      IA_ORIGIN_ISOLATION: 'subdomain',
      IA_BASE_URL: 'https://archive.example',
      IA_REPLAY_BASE_URL: 'https://web.archive.example',
      IA_DOWNLOAD_BASE_URL: 'https://dl.archive.example',
    };
    const origin = (env: Record<string, string>) =>
      validateConfig(loadConfig(env)).filter((p) => originPaths.includes(p.path));

    it('is off by default: the same hosts are an error without the opt-in', () => {
      const { IA_ORIGIN_ISOLATION: _omit, ...rest } = layout;
      expect(loadConfig(rest).originIsolation).toBe('site');
      expect(origin(rest).some((p) => p.severity === 'error')).toBe(true);
    });
    it('accepts sibling subdomains of one registrable domain', () => {
      expect(origin(layout)).toHaveLength(0);
    });
    it('still refuses replay or download on the SAME host as the app (ports included)', () => {
      expect(origin({ ...layout, IA_REPLAY_BASE_URL: 'https://archive.example' })[0]?.path).toBe(
        'replayBaseUrl',
      );
      expect(
        origin({ ...layout, IA_DOWNLOAD_BASE_URL: 'https://ARCHIVE.example:8443' })[0]?.path,
      ).toBe('downloadBaseUrl');
      expect(
        origin({ ...layout, IA_DOWNLOAD_BASE_URL: 'https://web.archive.example' })[0]?.path,
      ).toBe('downloadBaseUrl');
    });
    it('requires an https app origin in public mode', () => {
      const p = origin({ ...layout, IA_BASE_URL: 'http://archive.example' });
      expect(p.some((x) => x.path === 'baseUrl' && x.severity === 'error')).toBe(true);
    });
    it('rejects an unknown value', () => {
      expect(() => loadConfig({ ...layout, IA_ORIGIN_ISOLATION: 'none' })).toThrow();
    });
  });

  it('accepts three distinct origins with no origin problems', () => {
    const problems = validateConfig(loadConfig({ ...baseEnv, IA_MODE: 'public' }));
    const originPaths = ['baseUrl', 'replayBaseUrl', 'downloadBaseUrl'];
    expect(problems.filter((p) => originPaths.includes(p.path))).toHaveLength(0);
  });

  it.each([
    'change-me-change-me-change-me-32chars', // .env.example
    'change-me-change-me-change-me-32chars-min', // .env.prod.example
    'GENERATE-WITH-openssl-rand-hex-32', // .env.selfhost.example
    'CHANGE_ME_please_32_characters_long!!', // change-me heuristic variant
  ])('refuses to boot on a shipped/placeholder IA_AUTH_SECRET (%s)', (secret) => {
    const problems = validateConfig(loadConfig({ ...baseEnv, IA_AUTH_SECRET: secret }));
    expect(problems.some((p) => p.path === 'authSecret' && p.severity === 'error')).toBe(true);
  });

  it('rejects the placeholder even in self-host mode', () => {
    const problems = validateConfig(
      loadConfig({ ...baseEnv, IA_AUTH_SECRET: 'change-me-change-me-change-me-32chars' }),
    );
    expect(problems.some((p) => p.path === 'authSecret' && p.severity === 'error')).toBe(true);
  });

  it.each([
    '0'.repeat(64), // single-character alphabet
    'ab'.repeat(32), // 2-char unit repeated
    'a3f1'.repeat(16), // 4-char unit repeated — long + mixed but still periodic/guessable
  ])('refuses to boot on a low-entropy IA_AUTH_SECRET (%s)', (secret) => {
    const problems = validateConfig(loadConfig({ ...baseEnv, IA_AUTH_SECRET: secret }));
    expect(problems.some((p) => p.path === 'authSecret' && p.severity === 'error')).toBe(true);
  });

  it('accepts a real high-entropy secret with no authSecret problem', () => {
    // 64 hex chars, as from `openssl rand -hex 32`.
    const real = 'da8e8131491e12aa4a9c5e3ad5e043eee600dc11505d9db0c4f358fcc8c4e1cf';
    const problems = validateConfig(loadConfig({ ...baseEnv, IA_AUTH_SECRET: real }));
    expect(problems.some((p) => p.path === 'authSecret')).toBe(false);
  });

  it('stats toggles default to false (privacy-respecting)', () => {
    const cfg = loadConfig(baseEnv);
    expect(cfg.stats).toEqual({ views: false, favorites: false, downloads: false });
  });

  it('enableZipDownload defaults to false and parses true/1 ⇒ on, else off', () => {
    expect(loadConfig(baseEnv).enableZipDownload).toBe(false);
    expect(loadConfig({ ...baseEnv, IA_ENABLE_ZIP_DOWNLOAD: 'true' }).enableZipDownload).toBe(true);
    expect(loadConfig({ ...baseEnv, IA_ENABLE_ZIP_DOWNLOAD: '1' }).enableZipDownload).toBe(true);
    expect(loadConfig({ ...baseEnv, IA_ENABLE_ZIP_DOWNLOAD: 'nope' }).enableZipDownload).toBe(false);
  });

  it('importCollections (IA_IMPORT_COLLECTIONS) defaults to on; off/anything else turns it off', () => {
    expect(loadConfig(baseEnv).importCollections).toBe(true);
    expect(loadConfig({ ...baseEnv, IA_IMPORT_COLLECTIONS: '' }).importCollections).toBe(true);
    expect(loadConfig({ ...baseEnv, IA_IMPORT_COLLECTIONS: 'on' }).importCollections).toBe(true);
    expect(loadConfig({ ...baseEnv, IA_IMPORT_COLLECTIONS: 'off' }).importCollections).toBe(false);
  });

  it('itemXml (IA_ITEM_XML) defaults to off; on/true/1 turn it on, anything else is off', () => {
    expect(loadConfig(baseEnv).itemXml).toBe(false);
    expect(loadConfig({ ...baseEnv, IA_ITEM_XML: '' }).itemXml).toBe(false);
    expect(loadConfig({ ...baseEnv, IA_ITEM_XML: 'on' }).itemXml).toBe(true);
    expect(loadConfig({ ...baseEnv, IA_ITEM_XML: 'ON' }).itemXml).toBe(true);
    expect(loadConfig({ ...baseEnv, IA_ITEM_XML: 'true' }).itemXml).toBe(true);
    expect(loadConfig({ ...baseEnv, IA_ITEM_XML: '1' }).itemXml).toBe(true);
    expect(loadConfig({ ...baseEnv, IA_ITEM_XML: 'off' }).itemXml).toBe(false);
    expect(loadConfig({ ...baseEnv, IA_ITEM_XML: 'nope' }).itemXml).toBe(false);
  });

  it('trustedProxies defaults to loopback (STATS-01)', () => {
    expect(loadConfig(baseEnv).trustedProxies).toEqual(['127.0.0.1', '::1']);
  });

  it('parses IA_TRUSTED_PROXIES as a trimmed comma-separated list (IPs/CIDRs)', () => {
    const cfg = loadConfig({ ...baseEnv, IA_TRUSTED_PROXIES: '10.0.0.0/8, 192.168.1.1 ,::1' });
    expect(cfg.trustedProxies).toEqual(['10.0.0.0/8', '192.168.1.1', '::1']);
    // A blank value falls back to the loopback default rather than trusting nothing unexpectedly.
    expect(loadConfig({ ...baseEnv, IA_TRUSTED_PROXIES: '' }).trustedProxies).toEqual(['127.0.0.1', '::1']);
  });

  it('REJECTS a malformed IA_TRUSTED_PROXIES entry at boot (REINSPECT-01)', () => {
    // A bare IP with a trailing slash + empty prefix would otherwise read as `/0` (Number('')===0) and
    // trust EVERY IPv4, silently defeating STATS-01 — so loadConfig must throw instead of accepting it.
    expect(() => loadConfig({ ...baseEnv, IA_TRUSTED_PROXIES: '127.0.0.1/' })).toThrow();
    // Prefix out of range (v4 max is 32).
    expect(() => loadConfig({ ...baseEnv, IA_TRUSTED_PROXIES: '10.0.0.0/33' })).toThrow();
    // A non-IP network part.
    expect(() => loadConfig({ ...baseEnv, IA_TRUSTED_PROXIES: 'x/8' })).toThrow();
    // Non-decimal prefix, and a bare non-IP, are rejected too.
    expect(() => loadConfig({ ...baseEnv, IA_TRUSTED_PROXIES: '10.0.0.0/0x8' })).toThrow();
    expect(() => loadConfig({ ...baseEnv, IA_TRUSTED_PROXIES: 'not-an-ip' })).toThrow();
    // One bad entry in an otherwise-valid list still fails the whole config.
    expect(() => loadConfig({ ...baseEnv, IA_TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/33' })).toThrow();
  });

  it('accepts well-formed bare-IP and CIDR IA_TRUSTED_PROXIES entries (v4 + v6)', () => {
    const cfg = loadConfig({
      ...baseEnv,
      IA_TRUSTED_PROXIES: '127.0.0.1, ::1, 10.0.0.0/8, 192.168.1.0/24, fd00::/8, ::/0',
    });
    expect(cfg.trustedProxies).toEqual([
      '127.0.0.1',
      '::1',
      '10.0.0.0/8',
      '192.168.1.0/24',
      'fd00::/8',
      '::/0',
    ]);
  });

  it('parses IA_STATS_* env flags (true/1 ⇒ on, anything else ⇒ off)', () => {
    const cfg = loadConfig({
      ...baseEnv,
      IA_STATS_VIEWS: 'true',
      IA_STATS_FAVORITES: '1',
      IA_STATS_DOWNLOADS: 'false',
    });
    expect(cfg.stats).toEqual({ views: true, favorites: true, downloads: false });
    // A non-truthy value reads as off, not an error.
    expect(loadConfig({ ...baseEnv, IA_STATS_VIEWS: 'nope' }).stats.views).toBe(false);
  });
});

describe('wayback timestamps', () => {
  it('round-trips a date', () => {
    const d = new Date(Date.UTC(2026, 10, 11, 3, 4, 5));
    expect(toWaybackTimestamp(d)).toBe('20261111030405');
    expect(fromWaybackTimestamp('20261111030405').getTime()).toBe(d.getTime());
  });
});

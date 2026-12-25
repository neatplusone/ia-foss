import { describe, expect, it } from 'vitest';
import { loadConfig } from '@ia-foss/core';
import { buildServer, redactUrl } from './server.js';

const testEnv = {
  IA_BASE_URL: 'https://archive.example.org',
  IA_REPLAY_BASE_URL: 'https://replay.example.net',
  IA_DOWNLOAD_BASE_URL: 'https://dl.example.com',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/ia',
  REDIS_URL: 'redis://localhost:6379',
  IA_AUTH_SECRET: 'x'.repeat(32),
  S3_BUCKET: 'ia',
  S3_ACCESS_KEY_ID: 'key',
  S3_SECRET_ACCESS_KEY: 'secret',
};

describe('api server', () => {
  it('serves /healthz', async () => {
    const app = buildServer(loadConfig(testEnv));
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', engine: 'items' });
    await app.close();
  });
});

describe('what the request log records', () => {
  it('leaves out the value of a signed link', () => {
    expect(redactUrl('/download/it/a.pdf?token=123.abc')).toBe('/download/it/a.pdf?token=[removed]');
    expect(redactUrl('/view_archive/it/a.zip?x=1&TOKEN=s3cret&y=2')).toBe(
      '/view_archive/it/a.zip?x=1&TOKEN=[removed]&y=2',
    );
    expect(redactUrl('/metadata/it')).toBe('/metadata/it');
    expect(redactUrl(undefined)).toBeUndefined();
  });
});

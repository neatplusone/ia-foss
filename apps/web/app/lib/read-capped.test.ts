import { describe, expect, it } from 'vitest';
import { readCapped } from './read-capped';

const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  new Request('http://x.test/', { method: 'POST', body, headers, duplex: 'half' } as RequestInit);

describe('reading a request without holding more than allowed', () => {
  it('returns a small body', async () => {
    expect(await readCapped(post('{"a":"é"}'), 100)).toBe('{"a":"é"}');
  });
  it('refuses by the declared length without reading', async () => {
    expect(await readCapped(post('x', { 'content-length': '5000' }), 100)).toBeNull();
  });
  it('refuses a body that turns out larger, however it is sent', async () => {
    expect(await readCapped(post('x'.repeat(30_000)), 20_000)).toBeNull();
    const chunks = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 50; i++) c.enqueue(new TextEncoder().encode('y'.repeat(1000)));
        c.close();
      },
    });
    expect(await readCapped(post(chunks), 20_000)).toBeNull();
  });
});

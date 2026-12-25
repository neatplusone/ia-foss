import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { itemsPutStream } from './items-stream';

let server: Server | null = null;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((ok) => (server ? server.close(() => ok()) : ok()));
  server = null;
});

async function listen(handler: (req: IncomingMessage, res: import('node:http').ServerResponse) => void): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((ok) => server!.listen(0, '127.0.0.1', ok));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

/** A body that hands out `count` chunks of `size` bytes, one each time it is read. */
function chunks(count: number, size: number): { body: ReadableStream<Uint8Array>; pulled: () => number } {
  let n = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (n >= count) return c.close();
      n += 1;
      c.enqueue(new Uint8Array(size).fill(n % 256));
    },
  });
  return { body, pulled: () => n };
}

describe('itemsPutStream', () => {
  it('sends the body as it comes, with the headers given, and hands back the answer', async () => {
    let got = 0;
    let headers: IncomingMessage['headers'] = {};
    const base = await listen((req, res) => {
      headers = req.headers;
      req.on('data', (b: Buffer) => (got += b.length));
      req.on('end', () => {
        res.writeHead(200, { etag: '"abc"' });
        res.end('');
      });
    });
    const { body } = chunks(64, 64 * 1024);
    const res = await itemsPutStream(`${base}/item/a.bin`, { authorization: 'LOW a:b', 'content-type': 'application/octet-stream' }, body);
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"abc"');
    expect(got).toBe(64 * 64 * 1024);
    expect(headers.authorization).toBe('LOW a:b');
    expect(headers['content-type']).toBe('application/octet-stream');
  });

  it('a refusal before the end stops reading what is still to come', async () => {
    const base = await listen((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/xml' });
      res.end('<Error><Code>AccessDenied</Code></Error>');
    });
    const { body, pulled } = chunks(100_000, 64 * 1024); // 6 GB if it were all read
    const res = await itemsPutStream(`${base}/item/a.bin`, {}, body);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('AccessDenied');
    // What the connection's buffers held, not the rest of the 6 GB.
    const then = pulled();
    expect(then).toBeLessThan(1_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(pulled()).toBe(then);
  });

  it('an empty body is sent as nothing', async () => {
    let got = -1;
    const base = await listen((req, res) => {
      got = 0;
      req.on('data', (b: Buffer) => (got += b.length));
      req.on('end', () => res.end());
    });
    const res = await itemsPutStream(`${base}/item/empty.txt`, { 'content-length': '0' }, null);
    expect(res.status).toBe(200);
    expect(got).toBe(0);
  });

  it('fails when the service cannot be reached, or the visitor gives up', async () => {
    await expect(itemsPutStream('http://127.0.0.1:1/item/a', {}, null)).rejects.toThrow();
    const base = await listen(() => {
      /* never answers */
    });
    const stop = new AbortController();
    const { body } = chunks(1_000_000, 1024);
    const pending = itemsPutStream(`${base}/item/a`, {}, body, stop.signal);
    setTimeout(() => stop.abort(), 50);
    await expect(pending).rejects.toThrow();
  });
});

/**
 * Send a request body to the items service AS IT ARRIVES, for files of any size — SERVER ONLY.
 *
 * Not `fetch`: Next.js wraps `fetch` on the server, and to build a cache key it reads a stream body
 * to the end into memory first (`next/dist/server/lib/incremental-cache` `generateCacheKey`, used
 * at least by the development server), so a 10 GB file would be held whole. Node's own HTTP client
 * is not wrapped: bytes go on as they come in, at the pace the items service takes them.
 *
 * Like `itemsFetch`, it names the visitor the request is made for.
 */
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { currentVisitor, VISITOR_HEADER } from './items-fetch';

function toHeaders(h: IncomingHttpHeaders): Headers {
  const out = new Headers();
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    for (const x of Array.isArray(v) ? v : [v]) out.append(k, x);
  }
  return out;
}

/**
 * `PUT url` with `body` streamed through. Resolves with the service's answer as soon as it gives
 * one; if that comes before the whole body was sent (a refusal), the rest is not read. Rejects when
 * the service cannot be reached, or when `signal` aborts (the visitor gave up).
 */
export async function itemsPutStream(
  url: string,
  headers: Record<string, string>,
  body: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal,
): Promise<Response> {
  const visitor = await currentVisitor();
  const target = new URL(url);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    const source = body ? Readable.fromWeb(body as unknown as NodeReadableStream<Uint8Array>) : null;
    let answered = false;
    const out = send(
      target,
      { method: 'PUT', headers: { ...headers, ...(visitor ? { [VISITOR_HEADER]: visitor } : {}) }, signal },
      (res) => {
        answered = true;
        // Refused before the end: stop reading what the visitor is still sending.
        if (source && !source.readableEnded) {
          source.unpipe(out);
          source.destroy();
        }
        const status = res.statusCode ?? 502;
        const noBody = status === 204 || status === 304;
        if (noBody) res.resume();
        resolve(
          new Response(noBody ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>), {
            status,
            headers: toHeaders(res.headers),
          }),
        );
      },
    );
    out.on('error', (err) => {
      if (!answered) reject(err);
    });
    if (!source) {
      out.end();
      return;
    }
    // The visitor's connection broke mid-file: end the request to the service as broken too, so it
    // keeps nothing (a short body is never made into a file there).
    source.on('error', (err) => out.destroy(err));
    source.pipe(out);
  });
}

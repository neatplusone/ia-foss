import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sendBareError } from '../native/errors.js';
import { contentTypeForFilename, isInlineSafe } from '../native/mime.js';
import {
  openZipEntry,
  readZipIndex,
  ZipError,
  type RangeReader,
  type ZipIndex,
} from '../native/zipIndex.js';
import { readTarIndex, type TarIndex } from '../native/tarIndex.js';
import { resolveReadableFile, type ReadableFile } from './download.js';

/**
 * `GET /view_archive/{identifier}/{file.zip|file.tar}` — archive.org's "View Contents": what is
 * inside a stored ZIP or plain TAR, without downloading it. With `?file={member}` it streams that one member instead.
 * Served from the DOWNLOAD origin alongside `/download`.
 *
 * Access is EXACTLY `/download`'s for the ZIP itself ({@link resolveReadableFile}): whoever may
 * download the archive may look inside it, and nobody else. A member is served under the same rules
 * as a downloaded file — type from its name, only passive media inline, everything else forced to
 * download, `nosniff`, and an inert CSP — because it is the same untrusted uploaded content.
 */
export function registerViewArchiveRoutes(app: FastifyInstance): void {
  app.get('/view_archive/:identifier/*', viewArchiveHandler);
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

type OpenArchive = { file: ReadableFile; read: RangeReader } & (
  | { kind: 'zip'; index: ZipIndex }
  | { kind: 'tar'; index: TarIndex }
);

/** The archive kinds that can be looked inside, by file name. */
export const VIEWABLE_ARCHIVE = /\.(zip|tar)$/i;

/** Run the download gate on the ZIP and read its directory; on refusal the reply has been sent. */
async function openArchive(
  req: FastifyRequest,
  reply: FastifyReply,
  archiveName?: string,
): Promise<OpenArchive | null> {
  const file = await resolveReadableFile(req, reply, archiveName);
  if (!file) return null;
  if (!VIEWABLE_ARCHIVE.test(file.filename)) {
    sendBareError(reply, 400, 'only .zip and .tar archives can be viewed');
    return null;
  }
  const store = req.server.deps.blobStore;
  const read: RangeReader = async (start, end) => collect(await store.getRange(file.rev.sha256, start, end));
  try {
    return /\.tar$/i.test(file.filename)
      ? { file, read, kind: 'tar', index: await readTarIndex(read, file.size) }
      : { file, read, kind: 'zip', index: await readZipIndex(read, file.size) };
  } catch (err) {
    if (!(err instanceof ZipError)) throw err;
    sendBareError(reply, 422, err.message);
    return null;
  }
}

async function viewArchiveHandler(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  const member = (req.query as Record<string, unknown>).file;
  if (typeof member === 'string' && member !== '') {
    return serveArchiveMember(req, reply, undefined, member);
  }
  const opened = await openArchive(req, reply);
  if (!opened) return reply;
  const { file, index } = opened;
  return reply
    .header('cache-control', 'private, no-store')
    .header('x-content-type-options', 'nosniff')
    .send({
      identifier: file.identifier,
      archive: file.filename,
      total: index.total,
      truncated: index.truncated,
      entries: index.entries.map((e) => ({
        name: e.name,
        size: e.size,
        modified: e.modified,
        directory: e.directory,
        readable: e.readable,
      })),
    });
}

/**
 * Stream one member of a stored ZIP. `archiveName` is given when the request path is archive.org's
 * `/download/{id}/{file.zip}/{member}` form; otherwise the ZIP is the file the path names.
 */
export async function serveArchiveMember(
  req: FastifyRequest,
  reply: FastifyReply,
  archiveName: string | undefined,
  member: string,
): Promise<FastifyReply> {
  const opened = await openArchive(req, reply, archiveName);
  if (!opened) return reply;
  const { file, read } = opened;
  const store = req.server.deps.blobStore;

  // In a TAR a later member with the same name replaces an earlier one. When the listing was cut
  // short this is the last one LISTED, so what is served always matches what the listing shows.
  const entry =
    opened.kind === 'tar'
      ? opened.index.entries.filter((e) => e.name === member).pop()
      : opened.index.entries.find((e) => e.name === member);
  if (!entry || entry.directory) return sendBareError(reply, 404, 'file not found in archive');
  if (!entry.readable) {
    return sendBareError(reply, 415, 'this file cannot be read from the archive; download the whole archive');
  }
  const base = (entry.name.split('/').pop() ?? entry.name).replace(/["\\\r\n]/g, '_') || 'file';
  const contentType = contentTypeForFilename(base);
  const forceDownload = (req.query as Record<string, unknown>).download === '1';
  const disposition = !forceDownload && isInlineSafe(contentType) ? 'inline' : 'attachment';
  reply
    .header('content-type', contentType)
    .header('content-length', String(entry.size))
    .header('content-disposition', `${disposition}; filename="${base.replace(/[^\x20-\x7e]/g, '_')}"`)
    .header(
      'content-security-policy',
      disposition === 'inline'
        ? "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
        : "default-src 'none'; sandbox; frame-ancestors 'none'",
    )
    .header('x-content-type-options', 'nosniff')
    .header('cache-control', 'private, no-store');
  // HEAD: headers only. Opening the member would make the server read and inflate all of it for a
  // request that returns no body (Fastify drains the stream), so answer with an empty one.
  if (req.method === 'HEAD') return reply.send(Readable.from([]));
  if (opened.kind === 'tar') {
    const at = (entry as TarIndex['entries'][number]).dataOffset;
    if (entry.size === 0) return reply.send(Readable.from([]));
    return reply.send(await store.getRange(file.rev.sha256, at, at + entry.size - 1));
  }
  const zipEntry = entry as ZipIndex['entries'][number];
  let stream: Readable;
  try {
    stream = await openZipEntry(zipEntry, file.size, read, (s, e) => store.getRange(file.rev.sha256, s, e));
  } catch (err) {
    if (err instanceof ZipError) return sendBareError(reply, 422, err.message);
    throw err;
  }
  return reply.send(stream);
}

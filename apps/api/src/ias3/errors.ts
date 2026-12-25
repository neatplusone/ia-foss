import type { FastifyReply } from 'fastify';

/**
 * ias3 error serialization (CONTRACT §1, §7; matrix §7). On the S3 compat surface the
 * client extracts `<Message>` and `<Resource>` from an S3/IA XML body
 * (`internetarchive` 5.12.1 `utils.get_s3_xml_text`, utils.py:290-321) — it reads status
 * + those tags, not `<Code>`. We emit the full IA shape anyway:
 *
 *   <?xml version="1.0" encoding="UTF-8"?>
 *   <Error><Code>…</Code><Message>…</Message><Resource>…</Resource><RequestId>…</RequestId></Error>
 *
 * This is deliberately NOT the IA-FOSS native `{error:{code,message}}` envelope
 * (server.ts default handler); the compat surface must speak IA's form so `ia` parses it.
 */

export class S3Error extends Error {
  readonly httpStatus: number;
  readonly code: string;
  readonly resource?: string;

  constructor(httpStatus: number, code: string, message: string, resource?: string) {
    super(message);
    this.name = 'S3Error';
    this.httpStatus = httpStatus;
    this.code = code;
    this.resource = resource;
  }
}

export function s3ErrorXml(opts: {
  code: string;
  message: string;
  resource?: string;
  requestId?: string;
}): string {
  const parts = [
    `<Code>${xmlEscape(opts.code)}</Code>`,
    `<Message>${xmlEscape(opts.message)}</Message>`,
  ];
  if (opts.resource !== undefined) parts.push(`<Resource>${xmlEscape(opts.resource)}</Resource>`);
  parts.push(`<RequestId>${xmlEscape(opts.requestId ?? newRequestId())}</RequestId>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Error>${parts.join('')}</Error>`;
}

/** Send an S3Error on a Fastify reply with the IA XML body + IA status code. */
export function sendS3Error(reply: FastifyReply, err: S3Error, resource?: string): FastifyReply {
  const body = s3ErrorXml({
    code: err.code,
    message: err.message,
    resource: err.resource ?? resource,
  });
  return reply
    .status(err.httpStatus)
    .header('content-type', 'application/xml; charset=utf-8')
    .send(body);
}

// --- Canonical S3/IA error factories ---------------------------------------
// Status codes follow S3/IA conventions; the client only branches on the status and the
// Message/Resource text, so the exact <Code> string is informational.

export const S3Errors = {
  accessDenied: (resource?: string) =>
    new S3Error(403, 'AccessDenied', 'Access Denied.', resource),
  invalidAccessKeyId: (resource?: string) =>
    new S3Error(403, 'InvalidAccessKeyId', 'The access key ID you provided does not exist.', resource),
  signatureDoesNotMatch: (resource?: string) =>
    new S3Error(403, 'SignatureDoesNotMatch', 'The provided secret does not match.', resource),
  noSuchBucket: (resource?: string) =>
    new S3Error(404, 'NoSuchBucket', 'The specified bucket does not exist.', resource),
  noSuchKey: (resource?: string) =>
    new S3Error(404, 'NoSuchKey', 'The specified key does not exist.', resource),
  invalidUri: (resource?: string) =>
    new S3Error(400, 'InvalidURI', 'Could not parse the specified URI.', resource),
  invalidArgument: (resource?: string, message = 'Invalid argument.') =>
    new S3Error(400, 'InvalidArgument', message, resource),
  badDigest: (resource?: string) =>
    new S3Error(400, 'BadDigest', 'The Content-MD5 you specified did not match what we received.', resource),
  /** Per-file cap (`maxUploadBytes`) exceeded — the S3 code the `ia` client would see from AWS/IA
   *  for an over-size single PUT. Non-retryable (4xx), so the client does not loop on it. */
  entityTooLarge: (resource?: string, message = 'Your proposed upload exceeds the maximum allowed size.') =>
    new S3Error(400, 'EntityTooLarge', message, resource),
  /** Per-user storage cap (`maxStorageBytesPerUser`) exceeded. archive.org rejects an over-quota
   *  account with a 403-class error; non-retryable so the client stops rather than hammering. */
  quotaExceeded: (resource?: string, message = 'Account is over its storage quota.') =>
    new S3Error(403, 'QuotaExceeded', message, resource),
  /** A DARKENED item (moderation 451, D27): the bucket/key EXISTS but is legally unavailable, so
   *  neither NoSuchKey (404) nor AccessDenied (403). HTTP 451 Unavailable For Legal Reasons, serialized
   *  as IA S3-XML so the `ia` client sees the status + a clean legal <Message>, never the bytes. */
  unavailableForLegalReasons: (resource?: string) =>
    new S3Error(
      451,
      'UnavailableForLegalReasons',
      'This item has been removed and is unavailable for legal reasons.',
      resource,
    ),
  /** The body ended before the length the request declared: nothing is kept (S3's own code). */
  incompleteBody: (resource?: string) =>
    new S3Error(
      400,
      'IncompleteBody',
      'The file did not arrive whole: fewer bytes came than the request said. Please upload it again.',
      resource,
    ),
  /** A file-editor addition (`x-ia-file-editor: 1`) whose name the item does not allow now. */
  nameConflict: (resource: string | undefined, message: string) => new S3Error(409, 'NameConflict', message, resource),
  /** A create-only bucket PUT (`x-ia-create-only: 1`) for an identifier already in use. */
  bucketAlreadyExists: (resource?: string) =>
    new S3Error(409, 'BucketAlreadyExists', 'There is already an item with this identifier.', resource),
  /** The archive's own storage failed or did not answer: nothing was kept; send it again later. */
  storageUnavailable: (resource?: string) =>
    new S3Error(
      503,
      'ServiceUnavailable',
      'The archive’s storage is unavailable right now. Please try again in a few minutes.',
      resource,
    ),
  slowDown: (resource?: string) =>
    new S3Error(503, 'SlowDown', 'Please reduce your request rate.', resource),
  internal: (resource?: string) =>
    new S3Error(500, 'InternalError', 'We encountered an internal error. Please try again.', resource),
} as const;

function newRequestId(): string {
  // 16 hex chars, S3-ish; purely diagnostic.
  let s = '';
  for (let i = 0; i < 16; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s.toUpperCase();
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

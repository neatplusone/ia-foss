/**
 * Sending an item from this archive to archive.org, with its owner's own archive.org keys.
 *
 * Uses archive.org's S3-style upload service (the one `ia upload` and rclone use):
 *   PUT    https://s3.us.archive.org/{identifier}/{file}     one request per file
 *   DELETE https://s3.us.archive.org/{identifier}/{file}     only when asked to remove extras
 *   POST   https://archive.org/metadata/{identifier}          description changes on an item
 *                                                              that is already there
 * Request shapes follow the official client (`internetarchive` 5.12: iarequest.py, item.py).
 *
 * What is sent: the item's ORIGINAL files (archive.org makes its own derived files) and its
 * description. A file archive.org already has with the same MD5 is skipped, so sending again
 * only sends what changed. Nothing is removed there unless `removeExtra` is set, and then only
 * files a person uploaded, with archive.org keeping its old copy (`x-archive-keep-old-version`).
 *
 * Every request goes to an archive.org host over https and nowhere else; redirects are followed
 * by hand so the keys are never sent to another host.
 */
import type { Readable } from 'node:stream';
import { ACCESS_RESTRICTED_KEY, LOCKED_FILE_KEY, isRestrictedValue } from '@ia-foss/core';
import { lockedNamesOf } from '../native/lockedFiles.js';
import type { BlobStore } from '../storage/blobStore.js';
import type { StoredItem } from '../repo/types.js';
import { communityCollectionFor } from '../native/collections.js';
import {
  ARCHIVE_ORG_BASE,
  assertArchiveOrgUrl,
  fetchIaMetadata,
  IaItemNotFoundError,
  USER_AGENT,
  type FetchFn,
} from '../import/iaImport.js';

export const ARCHIVE_ORG_S3 = 'https://s3.us.archive.org';

export interface IaKeys {
  access: string;
  secret: string;
}

export class PushRefusedError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'PushRefusedError';
  }
}

const authHeader = (k: IaKeys): string => `LOW ${k.access}:${k.secret}`;

/** Description fields that belong to this archive or that archive.org sets itself: never sent. */
const NOT_SENT = new Set([
  'identifier', 'mediatype', 'collection', 'uploader', 'addeddate', 'publicdate', 'updatedate',
  'updater', 'curation', 'scanner', 'backup_location', 'access-restricted-item', 'noindex',
  'repub_state', 'imagecount', 'ppi', 'ocr', 'identifier-access', 'identifier-ark',
]);
const sendable = (key: string): boolean =>
  /^[a-z][a-z0-9_-]{0,60}$/.test(key) && !NOT_SENT.has(key) && key !== ACCESS_RESTRICTED_KEY && key !== LOCKED_FILE_KEY && !key.startsWith('x-archive') && !key.startsWith('ia-foss');

/** A header value as archive.org wants it: plain when simple, `uri(…)` otherwise. */
function headerValue(value: string): string {
  return /^[\x21-\x7e]+$/.test(value) && !value.startsWith('uri(') ? value : `uri(${encodeURIComponent(value)})`;
}

/** `x-archive-meta{nn}-{key}` headers for a new item (underscores become `--`). */
export function metadataHeaders(item: Pick<StoredItem, 'mediatype' | 'metadata'>): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (key: string, values: string[]): void => {
    values
      .filter((v) => v.trim() !== '')
      .slice(0, 99)
      .forEach((v, i) => {
        out[`x-archive-meta${String(i).padStart(2, '0')}-${key.replace(/_/g, '--')}`] = headerValue(v.slice(0, 60_000));
      });
  };
  add('mediatype', [item.mediatype]);
  add('collection', [communityCollectionFor(item.mediatype)]);
  for (const [key, values] of Object.entries(item.metadata)) {
    if (sendable(key)) add(key, values);
  }
  return out;
}

/** JSON Patch that makes archive.org's description match ours for the fields we send. Never removes. */
export function metadataPatch(
  local: Record<string, string[]>,
  remote: Record<string, unknown>,
): { op: 'add'; path: string; value: string | string[] }[] {
  const patch: { op: 'add'; path: string; value: string | string[] }[] = [];
  for (const [key, values] of Object.entries(local)) {
    const mine = values.filter((v) => v.trim() !== '');
    if (!sendable(key) || mine.length === 0) continue;
    const r = remote[key];
    const theirs = Array.isArray(r) ? r.map(String) : r == null ? [] : [String(r)];
    if (theirs.length === mine.length && theirs.every((v, i) => v === mine[i])) continue;
    patch.push({ op: 'add', path: `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, value: mine.length === 1 ? mine[0]! : mine });
  }
  return patch;
}

const fileUrl = (identifier: string, name: string): string =>
  `${ARCHIVE_ORG_S3}/${encodeURIComponent(identifier)}/${name.split('/').map(encodeURIComponent).join('/')}`;

/** Files archive.org writes itself; never ours to send or remove. */
function madeByArchiveOrg(identifier: string, name: string, format: string | undefined): boolean {
  if (format === 'Metadata' || format === 'Item Tile' || format === 'Archive BitTorrent') return true;
  return (
    name.startsWith(`${identifier}_`) && /_(meta\.xml|files\.xml|meta\.sqlite|reviews\.xml|archive\.torrent)$/.test(name)
  ) || name === '__ia_thumb.jpg' || name.startsWith('history/');
}

/** True when the owner limited who may download the item here: it must not go out in full. */
export function isHeldBack(item: Pick<StoredItem, 'metadata'>): boolean {
  return isRestrictedValue(item.metadata[ACCESS_RESTRICTED_KEY]?.[0]);
}

export interface PushDeps {
  blobStore: BlobStore;
  fetchImpl?: FetchFn;
}
export interface PushOptions {
  removeExtra?: boolean;
  signal?: AbortSignal;
  /** Deadline for one file, retries included. Default 6 hours. */
  fileTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onFile?: (o: PushFileOutcome) => void | Promise<void>;
  /**
   * Asked before every file and every later step: a sentence when sending must stop now (the
   * item was made private, taken down, or the keys were removed while this ran), else null.
   */
  stillAllowed?: () => Promise<string | null>;
  onPlan?: (p: { files: number; bytes: number }) => void | Promise<void>;
}
export interface PushFileOutcome {
  name: string;
  status: 'sent' | 'same' | 'failed' | 'removed' | 'remove-failed';
  bytes: number;
  reason?: string;
}
export interface PushResult {
  created: boolean;
  outcomes: PushFileOutcome[];
  descriptionUpdated: boolean;
  descriptionNote?: string;
}

/** One request to an archive.org host. Redirects are followed by hand, each hop checked. */
async function ask(
  fetchImpl: FetchFn,
  url: string,
  init: () => RequestInit,
  signal: AbortSignal | undefined,
): Promise<Response> {
  let at = url;
  for (let hop = 0; hop < 5; hop++) {
    assertArchiveOrgUrl(at);
    // Keys travel with these requests: plain https addresses only, nothing unusual in them.
    const u = new URL(at);
    if (u.port !== '' || u.username !== '' || u.password !== '') throw new PushRefusedError('archive.org sent the request somewhere unexpected.');
    const res = await fetchImpl(at, { ...init(), redirect: 'manual', ...(signal ? { signal } : {}) });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    const next = res.headers.get('location');
    await res.body?.cancel().catch(() => undefined);
    if (!next) return res;
    at = new URL(next, at).toString();
  }
  throw new PushRefusedError('archive.org kept redirecting the request.');
}

/** At most `max` bytes of an answer, as text; the rest is not read. */
async function someText(res: Response, max = 64 * 1024): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.byteLength;
    }
  } catch {
    /* what was read so far is enough */
  }
  await reader.cancel().catch(() => undefined);
  return Buffer.concat(parts).subarray(0, max).toString('utf8');
}

async function someJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const v = JSON.parse(await someText(res)) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Words from archive.org that are safe to keep and show: short, plain, and never the keys. */
function plain(said: string, keys: IaKeys): string {
  let s = said.replace(/LOW\s+\S+/gi, '').replace(/[^\w .,:;'()/-]/g, ' ');
  for (const k of [keys.access, keys.secret]) if (k) s = s.split(k).join('');
  return s.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** What archive.org said went wrong, in a sentence. Never includes the keys. */
async function refusal(res: Response, keys: IaKeys): Promise<string> {
  const text = await someText(res, 4000);
  const said = plain(/<Message>([^<]{1,300})<\/Message>/.exec(text)?.[1] ?? '', keys);
  if (res.status === 401 || res.status === 403) {
    return said
      ? `archive.org refused: ${said}`
      : 'archive.org refused. The keys may be wrong, or an item with this name there belongs to another account.';
  }
  return said ? `archive.org answered ${res.status}: ${said}` : `archive.org answered ${res.status}.`;
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Ask archive.org whose keys these are. Null when it does not accept them. */
export async function whoHasKeys(keys: IaKeys, fetchImpl: FetchFn = globalThis.fetch): Promise<{ label: string } | null> {
  const res = await ask(
    fetchImpl,
    `${ARCHIVE_ORG_S3}/?check_auth=1`,
    () => ({ headers: { authorization: authHeader(keys), 'user-agent': USER_AGENT } }),
    AbortSignal.timeout(20_000),
  );
  if (!res.ok) return null;
  const j = await someJson(res);
  if (j.error || j.authorized === false) return null;
  const label = [j.screenname, j.username, j.itemname].find((v) => typeof v === 'string' && v) as string | undefined;
  return { label: (label ?? 'archive.org account').slice(0, 120) };
}

export async function pushItem(
  deps: PushDeps,
  item: StoredItem,
  keys: IaKeys,
  options: PushOptions = {},
): Promise<PushResult> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const sleep = options.sleep ?? pause;
  const id = item.identifier;

  // What archive.org has now (a public read, no keys).
  let remote: Awaited<ReturnType<typeof fetchIaMetadata>> | null = null;
  try {
    remote = await fetchIaMetadata(id, { fetchImpl, ...(options.signal ? { signal: options.signal } : {}), ...(options.sleep ? { sleep: options.sleep } : {}) });
  } catch (err) {
    if (!(err instanceof IaItemNotFoundError)) throw err;
  }
  const theirs = new Map((remote?.files ?? []).map((f) => [f.name, f]));

  if (isHeldBack(item)) {
    throw new PushRefusedError('Downloads of this item are limited to signed-in members here, so it is not sent to archive.org, where anyone could download it.');
  }
  // Files the owner locked here stay here, and so does anything made from them.
  const locked = lockedNamesOf(item);
  const mine = [...item.files.values()]
    .filter((f) => f.currentRevision && f.currentRevision.source === 'original' && !locked.has(f.filename))
    .map((f) => ({ name: f.filename, rev: f.currentRevision! }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const toSend = mine.filter((f) => (theirs.get(f.name)?.md5 ?? '').toLowerCase() !== f.rev.md5.toLowerCase());
  const totalBytes = toSend.reduce((n, f) => n + Number(f.rev.size), 0);
  await options.onPlan?.({ files: mine.length, bytes: totalBytes });

  const outcomes: PushFileOutcome[] = [];
  const record = async (o: PushFileOutcome): Promise<void> => {
    outcomes.push(o);
    await options.onFile?.(o);
  };
  for (const f of mine) {
    if (!toSend.includes(f)) await record({ name: f.name, status: 'same', bytes: 0 });
  }
  if (!remote && toSend.length === 0) {
    throw new PushRefusedError('This item has no files to send yet.');
  }

  const newItemHeaders = remote ? {} : metadataHeaders(item);
  const mayGoOn = async (): Promise<void> => {
    const why = await options.stillAllowed?.();
    if (why) throw new PushRefusedError(why);
  };
  for (const [n, f] of toSend.entries()) {
    if (options.signal?.aborted) break;
    await mayGoOn();
    const last = n === toSend.length - 1;
    const signal = AbortSignal.any([
      ...(options.signal ? [options.signal] : []),
      AbortSignal.timeout(options.fileTimeoutMs ?? 6 * 3_600_000),
    ]);
    let done = false;
    let why = '';
    for (let attempt = 1; attempt <= 4 && !done; attempt++) {
      let body: Readable | undefined;
      try {
        const res = await ask(
          fetchImpl,
          fileUrl(id, f.name),
          () => {
            // A fresh read for each try (and each redirect): a stream can be sent only once.
            body?.destroy();
            body = undefined;
            return {
              method: 'PUT',
              headers: {
                authorization: authHeader(keys),
                'user-agent': USER_AGENT,
                'content-length': String(f.rev.size),
                'content-md5': Buffer.from(f.rev.md5, 'hex').toString('base64'),
                'x-archive-auto-make-bucket': '1',
                'x-archive-keep-old-version': '1',
                // archive.org makes its derived files once, after the last file
                'x-archive-queue-derive': last ? '1' : '0',
                'x-archive-size-hint': String(totalBytes),
                ...newItemHeaders,
              },
              body: lazyBody(async () => (body = await deps.blobStore.get(f.rev.sha256))),
              duplex: 'half',
            } as RequestInit;
          },
          signal,
        );
        if (res.ok) {
          await res.body?.cancel().catch(() => undefined);
          done = true;
        } else if (res.status === 503 || res.status === 429 || res.status >= 500) {
          why = await refusal(res, keys); // archive.org is busy ("SlowDown"): wait and try again
          if (attempt < 4) await sleep(Math.min(30_000 * attempt, 120_000));
        } else {
          why = await refusal(res, keys);
          if (res.status === 401 || res.status === 403) {
            await record({ name: f.name, status: 'failed', bytes: 0, reason: why });
            throw new PushRefusedError(why, res.status);
          }
          break;
        }
      } catch (err) {
        if (err instanceof PushRefusedError) throw err;
        if (signal.aborted) {
          why = options.signal?.aborted ? 'Stopped.' : 'Took too long.';
          break;
        }
        why = 'The connection to archive.org failed.';
        if (attempt < 4) await sleep(5_000 * attempt);
      } finally {
        (body as Readable | undefined)?.destroy();
      }
    }
    await record(
      done
        ? { name: f.name, status: 'sent', bytes: Number(f.rev.size) }
        : { name: f.name, status: 'failed', bytes: 0, reason: why || 'archive.org did not accept the file.' },
    );
  }

  // The description of an item that was already there (a new one got it with its first file).
  let descriptionUpdated = false;
  let descriptionNote: string | undefined;
  if (remote && !options.signal?.aborted) {
    await mayGoOn();
    const patch = metadataPatch(item.metadata, remote.metadata as Record<string, unknown>);
    if (patch.length > 0) {
      const form = new URLSearchParams({
        '-target': 'metadata',
        '-patch': JSON.stringify(patch),
        access: keys.access,
        secret: keys.secret,
      });
      try {
        const res = await ask(
          fetchImpl,
          `${ARCHIVE_ORG_BASE}/metadata/${encodeURIComponent(id)}`,
          () => ({
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': USER_AGENT },
            body: form.toString(),
          }),
          AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(120_000)]),
        );
        const j = await someJson(res);
        const said = typeof j.error === 'string' ? plain(j.error, keys) : '';
        if (res.ok && j.success === true) descriptionUpdated = true;
        else if (/no changes/i.test(said)) descriptionUpdated = false;
        else descriptionNote = `The description could not be updated on archive.org${said ? `: ${said}` : '.'}`;
      } catch {
        descriptionNote = 'The description could not be updated on archive.org.';
      }
    }
  }

  // Nothing is removed there unless everything meant to be there arrived.
  const allArrived = outcomes.every((o) => o.status !== 'failed');
  if (options.removeExtra && remote && allArrived && !options.signal?.aborted) {
    await mayGoOn();
    const keep = new Set(mine.map((f) => f.name));
    for (const f of remote.files) {
      if (options.signal?.aborted) break;
      if (keep.has(f.name) || f.source !== 'original' || madeByArchiveOrg(id, f.name, f.format)) continue;
      try {
        const res = await ask(
          fetchImpl,
          fileUrl(id, f.name),
          () => ({
            method: 'DELETE',
            headers: {
              authorization: authHeader(keys),
              'user-agent': USER_AGENT,
              'x-archive-cascade-delete': '1',
              'x-archive-keep-old-version': '1',
            },
          }),
          AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(120_000)]),
        );
        if (res.ok || res.status === 204) {
          await res.body?.cancel().catch(() => undefined);
          await record({ name: f.name, status: 'removed', bytes: 0 });
        } else {
          await record({ name: f.name, status: 'remove-failed', bytes: 0, reason: await refusal(res, keys) });
        }
      } catch {
        await record({ name: f.name, status: 'remove-failed', bytes: 0, reason: 'The connection to archive.org failed.' });
      }
    }
  }

  return { created: !remote, outcomes, descriptionUpdated, ...(descriptionNote ? { descriptionNote } : {}) };
}

/** A request body that opens the file only when the request actually starts reading it. */
function lazyBody(open: () => Promise<Readable>): ReadableStream<Uint8Array> {
  let it: AsyncIterator<Buffer> | undefined;
  let src: Readable | undefined;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!it) {
        src = await open();
        if (cancelled) {
          src.destroy(); // given up on while the file was being opened
          return;
        }
        it = src[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      }
      const { done, value } = await it.next();
      if (done) controller.close();
      else controller.enqueue(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    },
    cancel() {
      cancelled = true;
      src?.destroy();
    },
  });
}

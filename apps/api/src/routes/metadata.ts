import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isStaffRole, type MetadataMap } from '@ia-foss/core';
import {
  canReadItem,
  keypairCanMutateItem,
  parseLowAuthorization,
  type LowCredentials,
} from '../ias3/auth.js';
import { resolveOptionalNativeAuth } from '../native/auth.js';
import { sendBareError, sendLegalUnavailable } from '../native/errors.js';
import { lockCandidates } from '../native/lockedFiles.js';
import { refusedCollectionMessage, refusedCollections } from '../native/collections.js';
import {
  CollectionGoneError,
  ItemDarkenedError,
  ItemNotOwnedError,
  StaffUnlockError,
  isDarkened,
  type StoredItem,
  type StoredRevision,
} from '../repo/types.js';
import { cleanFileMeta, FILE_META_KEYS, WRITABLE_FILE_META_KEYS, type FileMeta } from '../repo/fileMeta.js';
import {
  buildFilesXml,
  buildMetaXml,
  GENERATED_FORMAT,
  generatedFileNames,
  isGeneratedFileName,
  ITEM_XML_MAX_FILES,
  type XmlFileEntry,
} from '../native/itemXml.js';

/**
 * Native IA metadata API (CONTRACT §6.3; matrix §3.1/§3.2).
 *
 * `GET /metadata/{identifier}` on `{host}` returns IA's JSON shape
 * ({ metadata, files, files_count, item_size, ... }). A nonexistent item returns `{}` with
 * 200 (IA behaviour — `ia metadata --exists` just checks the body is truthy).
 *
 * `POST /metadata/{identifier}` is the metadata WRITE path that `ia metadata <id> --modify/
 * --append/--remove` and the `internetarchive` lib drive (matrix §3.2). The body is a
 * URL-encoded form carrying a JSON-Patch (draft-02) under `-patch=` with `-target=metadata`
 * (or a `-changes=` array of {target, patch} for the multi-target shape), plus the
 * `S3PostAuth` credentials (`access`/`secret`) appended to the body. We evaluate the patch
 * server-side (`add`/`replace`/`remove`/`test`) against the item's current metadata and
 * persist the result. Unlike IA — which queues an async catalog task — we apply the write
 * synchronously, then return IA's success shape so the client's follow-up GET already
 * reflects the change. Errors use the bare-`error` native shape, NOT our envelope.
 */
/** Most bytes one item's whole metadata document may hold (as JSON) after an edit. */
export const MAX_METADATA_BYTES = 512 * 1024;

export function registerMetadataRoutes(app: FastifyInstance): void {
  app.get('/metadata/:identifier', metadataGetHandler);
  app.post('/metadata/:identifier', metadataPostHandler);
}

async function metadataGetHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const deps = req.server.deps;
  // Auth is attached only when the client has keys (matrix §3.1). Resolve the FULL verified principal
  // (userId + role) so the authed-private branch below is owner/role-scoped (slice e); an invalid
  // credential has already been answered with a bare 403, so bail. No auth → anonymous (null).
  const auth = await resolveOptionalNativeAuth(req, reply, deps);
  if (auth.authSent) return;
  const principal = auth.principal;

  const identifier = (req.params as Record<string, string>).identifier!;
  // Only the current files: rclone fetches this once or twice for every file it sends.
  const item = await deps.repo.getItem(identifier, { currentOnly: true });
  // Absent item → IA's empty-object body (indistinguishable from a private/unlisted one below).
  if (!item) {
    reply.status(200).send({});
    return;
  }
  // DARKENED item (moderation 451, D27): the item EXISTS but is legally unavailable, so a 451 legal
  // tombstone — NOT the empty `{}` nor a serialized body. Keyed on THIS item only. The web layer keys
  // on the 451 to render its "removed for legal reasons" page.
  //   Visibility interaction (slice e): 451 is served only to a caller AUTHORIZED to read the item
  //   (`canReadItem`). PUBLIC/UNLISTED darkened → 451 to everyone. A PRIVATE darkened item → 451 to its
  //   OWNER / a privileged role (who may see it), and the ordinary empty-`{}` to everyone else below, so
  //   it stays byte-for-byte indistinguishable from an absent/private item — a 451 on a private
  //   identifier would otherwise leak that it exists.
  if (isDarkened(item) && canReadItem(principal, item)) {
    sendLegalUnavailable(reply);
    return;
  }
  // Read authorization (slice e, STATS-03): serialize when the caller may read the item AND it is
  // active. public/unlisted+active now serialize to ANYONE (unlisted is only hidden from search). A
  // PRIVATE item serializes ONLY to its owner or a privileged role; everyone else gets the IDENTICAL
  // empty-object body IA gives for a missing item — indistinguishable from absent, so it never leaks
  // the private item's metadata, uploader identity, file list, or engagement counts.
  if (!canReadItem(principal, item) || item.state !== 'active') {
    reply.status(200).send({});
    return;
  }
  reply.status(200).send(serializeItemMetadata(item, { itemXml: req.server.config.itemXml }));
}

async function metadataPostHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const deps = req.server.deps;
  const identifier = (req.params as Record<string, string>).identifier!;

  // Body is a URL-encoded form (matrix §3.2); the `*` content-type parser (server.ts) hands
  // us the raw request stream, so read + parse it ourselves.
  const form = new URLSearchParams(await readBodyText(req.body));

  // Auth: `S3PostAuth` appends `access`/`secret` to the body (matrix §3.2). Accept the LOW
  // header too as a defensive fallback. A metadata write MUST be authenticated — it mutates
  // the item — so reject anonymous/invalid writers rather than applying the patch.
  const headerAuth = req.headers['authorization'];
  const creds =
    credsFromForm(form) ??
    parseLowAuthorization(Array.isArray(headerAuth) ? headerAuth[0] : headerAuth);
  if (!creds) {
    sendBareError(reply, 403, 'authentication required for metadata write');
    return;
  }
  const verified = await deps.keypairVerifier.verify(creds.accessKey, creds.secretKey);
  if (!verified.ok) {
    sendBareError(reply, 403, 'authentication failed');
    return;
  }
  const principal = verified.keypair;

  // Parse the patch request (single `-patch`/`-target`, or multi-target `-changes`).
  let changes: MetadataChange[];
  try {
    changes = parseChanges(form);
  } catch (err) {
    sendBareError(reply, 400, `malformed metadata patch: ${(err as Error).message}`);
    return;
  }
  // `metadata` (the item's) or `files/<name>` (one file's own fields, which rclone writes to keep
  // a file's time: see writeFileMeta). Not both in one write, and nothing else.
  for (const change of changes) {
    if (change.target !== 'metadata' && fileOfTarget(change.target) === null) {
      sendBareError(
        reply,
        400,
        `unsupported -target '${change.target}' (only 'metadata' and 'files/<name>' can be written)`,
      );
      return;
    }
  }
  const fileChanges = changes.filter((c) => fileOfTarget(c.target) !== null);
  if (fileChanges.length > 0 && fileChanges.length < changes.length) {
    sendBareError(reply, 400, "a write changes either the item's metadata or its files' metadata, not both");
    return;
  }

  const item = await deps.repo.getItem(identifier);
  if (!item) {
    // A metadata write targets an existing item (the client GETs it first). IA has no
    // "create via metadata-write"; reject so the operation is explicit, not a silent create.
    sendBareError(reply, 400, `cannot modify metadata: item '${identifier}' does not exist`);
    return;
  }

  // Ownership authorization BEFORE the patch is applied (addendum §SESSION-01): only the
  // item's owner or a privileged role (admin/moderator) may modify its metadata; a bare 403
  // otherwise (native IA error shape).
  if (!keypairCanMutateItem(principal, item)) {
    sendBareError(reply, 403, 'not authorized to modify this item');
    return;
  }

  // WRITE FREEZE (#6): a DARKENED item (moderation 451) cannot be mutated — not even by its owner. 451
  // the write here (the caller is already authenticated + ownership-checked, so this reveals nothing a
  // 403 wouldn't). The AUTHORITATIVE freeze is re-asserted inside `ensureItem`'s transaction under the
  // item-row lock below, so an uphold that darkens the item AFTER this read still blocks the persist
  // (TOCTOU-safe). The moderator REVERT path writes `darkenedAt` directly and is the sole exception.
  if (isDarkened(item)) {
    sendLegalUnavailable(reply);
    return;
  }

  if (fileChanges.length > 0) {
    await writeFileMeta(req, reply, item, principal, fileChanges);
    return;
  }

  // Apply every change's JSON-Patch, in order, to the item's flattened metadata document
  // (IA shape: single value → scalar, multivalued → array — the same object the client's
  // `make_patch` computed against).
  let doc = flattenMetadata(item.metadata);
  try {
    for (const change of changes) doc = applyJsonPatch(doc, change.patch);
  } catch (err) {
    if (err instanceof PatchError) {
      sendBareError(reply, 400, `metadata patch failed: ${err.message}`);
      return;
    }
    throw err;
  }

  // An item's metadata is a description of it, not a place to store data: cap the whole document.
  // One request is already limited by the body size, but repeated edits could otherwise keep
  // adding fields without end, outside the uploader's storage quota.
  if (Buffer.byteLength(JSON.stringify(doc), 'utf8') > MAX_METADATA_BYTES) {
    sendBareError(
      reply,
      400,
      `metadata too large: an item's metadata may total at most ${MAX_METADATA_BYTES} bytes`,
    );
    return;
  }

  // Collections ADDED by this edit must be ones the account may add to (its own, or a community
  // collection; staff: any). Ones the item already names are kept without question.
  const refused = await refusedCollections(
    deps.repo,
    principal,
    docToMetadataMap(doc)['collection'],
    item.metadata['collection'],
  );
  if (refused.length) {
    sendBareError(reply, 403, refusedCollectionMessage(refused));
    return;
  }

  // Persist. `ensureItem` merges (replaces) provided keys; to express a `remove` of a whole
  // key through that merge-only surface, carry removed keys as an empty value list — the
  // serializer omits empty keys, so the key disappears from the wire (CONTRACT §6.3).
  const newMap = docToMetadataMap(doc);
  for (const key of Object.keys(item.metadata)) {
    if (!(key in newMap)) newMap[key] = [];
  }

  try {
    await deps.repo.ensureItem({
      identifier,
      metadata: newMap,
      createIfAbsent: false,
      // Staff changing someone else's item: no unlocking, and a record with the change — both
      // decided under the item's row lock, on the item as it is then (repo/staffEdit.ts).
      editor: { userId: principal.userId ?? null, accessKey: principal.accessKey },
      // A member adds only to collections that exist; one deleted meanwhile is refused.
      collectionsMustExist: !isStaffRole(principal.role),
      // Authorised against this owner above; if the item was moved to another account meanwhile,
      // nothing is written (decided under the item's row lock).
      ...(item.createdById ? { onlyIfOwnedBy: item.createdById } : {}),
    });
  } catch (err) {
    // TOCTOU write freeze (#6): the item was darkened (uphold) between the read above and this persist.
    // `ensureItem` re-checked under the item-row lock and refused — surface it as the 451 tombstone.
    if (err instanceof ItemDarkenedError) {
      sendLegalUnavailable(reply);
      return;
    }
    if (err instanceof ItemNotOwnedError) {
      sendBareError(reply, 403, 'not authorized to modify this item');
      return;
    }
    if (err instanceof StaffUnlockError) {
      sendBareError(reply, 403, err.message);
      return;
    }
    if (err instanceof CollectionGoneError) {
      sendBareError(reply, 403, refusedCollectionMessage(err.collections));
      return;
    }
    throw err;
  }

  // IA's Metadata-Write success shape (matrix §3.2). IA queues an async task; we applied the
  // write synchronously, so the client's refresh GET already sees it.
  reply.status(200).send({ success: true, task_id: nextTaskId(), log: 'metadata updated' });
}

// --- A file's own metadata (`-target files/<name>`) ----------------------------

/** `files/<name>` → `<name>`; null for any other target. */
function fileOfTarget(target: string): string | null {
  if (!target.startsWith('files/')) return null;
  const name = target.slice('files/'.length);
  return name === '' ? null : name;
}

/**
 * Change files' own metadata, as archive.org's metadata write does with `-target files/<name>`.
 * rclone sets a file's time this way when the file's bytes are already there: remove
 * `/rclone-mtime`, then add it with the new time. Each operation names one key a file carries here
 * (FILE_META_KEYS); only WRITABLE_FILE_META_KEYS may change, each to one short string, and removing
 * a key that is not there is no error (rclone removes before it adds, also on a file that never
 * had one). The patches run under the item's lock on the files as they are then, and the whole
 * write is kept or none of it.
 */
async function writeFileMeta(
  req: FastifyRequest,
  reply: FastifyReply,
  item: StoredItem,
  principal: { userId?: string | null; accessKey: string },
  changes: { target: string; patch: unknown }[],
): Promise<void> {
  let missing: string | null;
  try {
    missing = await req.server.deps.repo.patchFileMeta({
      identifier: item.identifier,
      changes: changes.map((c) => ({
        filename: fileOfTarget(c.target)!,
        apply: (current) => applyFilePatch(current ?? {}, c.patch),
      })),
      editor: { userId: principal.userId ?? null, accessKey: principal.accessKey },
      ...(item.createdById ? { onlyIfOwnedBy: item.createdById } : {}),
    });
  } catch (err) {
    if (err instanceof PatchError) {
      sendBareError(reply, 400, `metadata patch failed: ${err.message}`);
      return;
    }
    if (err instanceof ItemDarkenedError) {
      sendLegalUnavailable(reply);
      return;
    }
    if (err instanceof ItemNotOwnedError) {
      sendBareError(reply, 403, 'not authorized to modify this item');
      return;
    }
    throw err;
  }
  if (missing !== null) {
    sendBareError(reply, 400, `cannot modify metadata: file '${missing}' does not exist`);
    return;
  }
  reply.status(200).send({ success: true, task_id: nextTaskId(), log: 'file metadata updated' });
}

/** One file's own metadata after a JSON-Patch (see writeFileMeta). Throws PatchError. */
function applyFilePatch(before: FileMeta, patch: unknown): FileMeta {
  if (!Array.isArray(patch)) throw new PatchError('patch must be a JSON array of operations');
  const known = FILE_META_KEYS as readonly string[];
  let doc: Record<string, unknown> = { ...before };
  for (const op of patch) {
    const o = op as { op?: unknown; path?: unknown } | null;
    if (o == null || typeof o !== 'object' || typeof o.path !== 'string') {
      throw new PatchError('operation is missing a string "path"');
    }
    const tokens = parsePointer(o.path);
    if (tokens.length !== 1 || !known.includes(tokens[0]!)) {
      throw new PatchError(`a file has no '${o.path}' that can be written here`);
    }
    if ((o.op === 'add' || o.op === 'replace' || o.op === 'test') && !('value' in o)) {
      throw new PatchError(`operation '${String(o.op)}' needs a "value"`);
    }
    if (o.op === 'remove' && !Object.prototype.hasOwnProperty.call(doc, tokens[0]!)) continue;
    doc = applyJsonPatch(doc, [op]);
  }
  const after: FileMeta = {};
  for (const key of FILE_META_KEYS) {
    const was = before[key];
    const now = Object.prototype.hasOwnProperty.call(doc, key) ? doc[key] : undefined;
    if (now === undefined) {
      if (was !== undefined && !WRITABLE_FILE_META_KEYS.includes(key)) {
        throw new PatchError(`a file's '${key}' cannot be changed here`);
      }
      continue;
    }
    if (typeof now !== 'string' && !(typeof now === 'number' && Number.isFinite(now))) {
      throw new PatchError(`a file's '${key}' must be one string`);
    }
    if (String(now) !== was && !WRITABLE_FILE_META_KEYS.includes(key)) {
      throw new PatchError(`a file's '${key}' cannot be changed here`);
    }
    after[key] = String(now);
  }
  return after;
}

// --- Metadata-write request parsing ----------------------------------------

interface MetadataChange {
  target: string;
  patch: unknown;
}

/** Pull the ias3 `S3PostAuth` body credentials (`access`/`secret`) when both are present. */
function credsFromForm(form: URLSearchParams): LowCredentials | null {
  const accessKey = form.get('access');
  const secretKey = form.get('secret');
  if (accessKey && secretKey) return { accessKey, secretKey };
  return null;
}

/**
 * Parse the metadata-write form into one-or-more {target, patch} changes. Single-target
 * (`-patch` + optional `-target`, default `metadata`) and multi-target (`-changes` = JSON
 * array of {target, patch}) are both accepted (matrix §3.2). Throws on malformed JSON or a
 * missing patch.
 */
function parseChanges(form: URLSearchParams): MetadataChange[] {
  const changesRaw = form.get('-changes');
  if (changesRaw != null) {
    const parsed = parseJson(changesRaw, '-changes');
    if (!Array.isArray(parsed)) throw new PatchError('-changes must be a JSON array');
    return parsed.map((entry) => {
      if (entry == null || typeof entry !== 'object') {
        throw new PatchError('each -changes entry must be an object');
      }
      const e = entry as Record<string, unknown>;
      return { target: typeof e.target === 'string' ? e.target : 'metadata', patch: e.patch };
    });
  }
  const patchRaw = form.get('-patch');
  if (patchRaw == null) throw new PatchError('missing -patch or -changes field');
  const target = form.get('-target') ?? 'metadata';
  return [{ target, patch: parseJson(patchRaw, '-patch') }];
}

function parseJson(raw: string, field: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new PatchError(`${field} is not valid JSON`);
  }
}

// --- JSON-Patch (RFC 6902 / draft-02) evaluation ---------------------------
//
// IA computes the patch with `jsonpatch.make_patch(current, desired)`, emitting
// `add`/`replace`/`remove` ops (plus prepended `test` ops for `--expect`). We evaluate those
// server-side against the metadata document and fail the whole patch on any error (atomic).

class PatchError extends Error {}

/** Apply a JSON-Patch op array to a deep clone of `doc`, returning the result. */
function applyJsonPatch(doc: Record<string, unknown>, patch: unknown): Record<string, unknown> {
  if (!Array.isArray(patch)) throw new PatchError('patch must be a JSON array of operations');
  let working: unknown = structuredClone(doc);
  for (const op of patch) working = applyOp(working, op);
  if (working === null || typeof working !== 'object' || Array.isArray(working)) {
    throw new PatchError('patch result is not a metadata object');
  }
  return working as Record<string, unknown>;
}

function applyOp(doc: unknown, rawOp: unknown): unknown {
  if (rawOp == null || typeof rawOp !== 'object') throw new PatchError('operation must be an object');
  const op = rawOp as Record<string, unknown>;
  if (typeof op.op !== 'string') throw new PatchError('operation is missing a string "op"');
  if (typeof op.path !== 'string') throw new PatchError('operation is missing a string "path"');
  const tokens = parsePointer(op.path);

  switch (op.op) {
    case 'test': {
      if (!deepEqual(resolve(doc, tokens), op.value)) {
        throw new PatchError(`test failed at '${op.path}'`);
      }
      return doc;
    }
    case 'add':
      return setAt(doc, tokens, op.value, 'add');
    case 'replace':
      return setAt(doc, tokens, op.value, 'replace');
    case 'remove':
      return removeAt(doc, tokens);
    default:
      throw new PatchError(`unsupported JSON-Patch op '${op.op}'`);
  }
}

/** RFC 6901 pointer → path tokens, decoding `~1`→`/` and `~0`→`~`. */
function parsePointer(path: string): string[] {
  if (path === '') return [];
  if (!path.startsWith('/')) throw new PatchError(`invalid JSON-Pointer '${path}'`);
  return path
    .slice(1)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function resolve(doc: unknown, tokens: string[]): unknown {
  let cur: unknown = doc;
  for (const token of tokens) {
    if (Array.isArray(cur)) {
      const idx = token === '-' ? cur.length : Number(token);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
        throw new PatchError(`path element '${token}' not found`);
      }
      cur = cur[idx];
    } else if (cur !== null && typeof cur === 'object') {
      const obj = cur as Record<string, unknown>;
      if (!(token in obj)) throw new PatchError(`path element '${token}' not found`);
      cur = obj[token];
    } else {
      throw new PatchError(`path element '${token}' not found`);
    }
  }
  return cur;
}

function setAt(doc: unknown, tokens: string[], value: unknown, mode: 'add' | 'replace'): unknown {
  if (tokens.length === 0) return value; // whole-document replace
  const parent = resolve(doc, tokens.slice(0, -1));
  const key = tokens[tokens.length - 1]!;
  if (Array.isArray(parent)) {
    const idx = key === '-' ? parent.length : Number(key);
    const upper = mode === 'add' ? parent.length : parent.length - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx > upper) {
      throw new PatchError(`array index '${key}' out of range`);
    }
    if (mode === 'add') parent.splice(idx, 0, value);
    else parent[idx] = value;
  } else if (parent !== null && typeof parent === 'object') {
    const obj = parent as Record<string, unknown>;
    if (mode === 'replace' && !(key in obj)) {
      throw new PatchError(`replace target '${key}' does not exist`);
    }
    obj[key] = value;
  } else {
    throw new PatchError(`cannot ${mode} at '${key}': parent is not a container`);
  }
  return doc;
}

function removeAt(doc: unknown, tokens: string[]): unknown {
  if (tokens.length === 0) throw new PatchError('cannot remove the whole document');
  const parent = resolve(doc, tokens.slice(0, -1));
  const key = tokens[tokens.length - 1]!;
  if (Array.isArray(parent)) {
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) {
      throw new PatchError(`array index '${key}' out of range`);
    }
    parent.splice(idx, 1);
  } else if (parent !== null && typeof parent === 'object') {
    const obj = parent as Record<string, unknown>;
    if (!(key in obj)) throw new PatchError(`remove target '${key}' does not exist`);
    delete obj[key];
  } else {
    throw new PatchError(`cannot remove '${key}': parent is not a container`);
  }
  return doc;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Collapse a patched IA-shaped metadata document back to the internal MetadataMap. Scalars
 * become single-value lists; arrays become multi-value lists; every value is stringified
 * (IA metadata values are strings). Null/undefined entries are dropped.
 */
function docToMetadataMap(doc: Record<string, unknown>): MetadataMap {
  const map: MetadataMap = {};
  for (const [key, value] of Object.entries(doc)) {
    if (value === null || value === undefined) continue;
    map[key] = Array.isArray(value) ? value.map((v) => String(v)) : [String(value)];
  }
  return map;
}

/** Synthetic catalog task id (we have no async task queue; the write is already applied). */
let taskSeq = 1_000_000;
function nextTaskId(): number {
  return taskSeq++;
}

async function readBodyText(body: unknown): Promise<string> {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  if (body instanceof Uint8Array) return Buffer.from(body).toString('utf8');
  if (body instanceof Readable) {
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
  }
  return '';
}

// --- IA /metadata JSON serializer ------------------------------------------

export interface IaFileEntry {
  name: string;
  source: 'original' | 'derivative';
  format?: string;
  size: string; // IA emits byte sizes as strings (CONTRACT §1 big-ints as strings)
  md5: string;
  sha1: string;
  crc32?: string;
  mtime?: string;
  /** For a derivative with recorded lineage: the file it was made from (archive.org's `original`). */
  original?: string;
  /** Per-file download count (`item_file.downloadCount`); 0 unless download stats are enabled. */
  downloads: number;
  // What an imported file's source said about it (see `repo/fileMeta.ts`); all optional strings.
  title?: string;
  track?: string;
  length?: string;
  artist?: string;
  album?: string;
  creator?: string;
  bitrate?: string;
  height?: string;
  width?: string;
  rotation?: string;
}

/** How `/metadata` lists one of the two generated catalog files: by name only, nothing is built. */
export interface GeneratedFileEntry {
  name: string;
  source: 'metadata';
  format: string;
  mtime: string;
}

export interface SerializeOptions {
  /** The operator's `IA_ITEM_XML` choice: list (and serve) `{id}_meta.xml` and `{id}_files.xml`. */
  itemXml?: boolean;
}

/** The item's metadata as `/metadata` returns it under `metadata`. */
function serializeMetadataObject(item: StoredItem): Record<string, unknown> {
  const metadata: Record<string, unknown> = flattenMetadata(item.metadata);
  metadata['identifier'] = item.identifier;
  metadata['mediatype'] = item.mediatype;
  return metadata;
}

/**
 * The item's stored files in `/metadata`'s shape. With `hideReserved` (the catalog files are on) a
 * stored file under one of the two catalog names — only possible for data older than the upload
 * rule — is left out, because that name is the generated file's.
 */
function serializeFiles(item: StoredItem, hideReserved: boolean): { files: IaFileEntry[]; totalSize: bigint } {
  const files: IaFileEntry[] = [];
  let totalSize = 0n;
  // The file each derivative was made from, by name. The web app needs it to apply the same
  // per-file lock rule as this engine (a lock covers what was made from the locked file).
  const madeFrom = new Map(lockCandidates(item).map((f) => [f.name, f.original]));
  for (const file of item.files.values()) {
    const rev = file.currentRevision;
    if (!rev || rev.state !== 'complete') continue;
    if (hideReserved && isGeneratedFileName(item.identifier, file.filename)) continue;
    const entry = fileEntry(file.filename, rev, file.downloadCount);
    const original = rev.source === 'derivative' ? madeFrom.get(file.filename) : undefined;
    if (original !== undefined) entry.original = original;
    addFileMeta(entry, rev);
    files.push(entry);
    totalSize += rev.size;
  }
  return { files, totalSize };
}

/**
 * The two entries `/metadata` lists the catalog files under, `_files.xml` first. Names, format and
 * a time only: no size and no digests, because nothing is written until one is downloaded (as
 * archive.org's `_files.xml` lists itself). Their bytes follow the item, so the time is its last
 * change. Empty when the item has more than {@link ITEM_XML_MAX_FILES} files.
 */
function generatedEntries(item: StoredItem, storedCount: number): GeneratedFileEntry[] {
  if (storedCount > ITEM_XML_MAX_FILES) return [];
  const names = generatedFileNames(item.identifier);
  const mtime = Math.floor(item.updatedAt.getTime() / 1000).toString();
  return [names.files, names.meta].map((name) => ({ name, source: 'metadata', format: GENERATED_FORMAT, mtime }));
}

/**
 * The bytes of ONE of the item's catalog files (`{id}_meta.xml` or `{id}_files.xml`), written now
 * from what `/metadata` reports — or null when `filename` is neither, or the item has too many
 * files ({@link ITEM_XML_MAX_FILES}). Only the file asked for is built. The caller decides whether
 * the setting is on and who may read the item.
 */
export function generatedItemFile(item: StoredItem, filename: string): Buffer | null {
  const names = generatedFileNames(item.identifier);
  if (filename !== names.meta && filename !== names.files) return null;
  // Checked on the raw rows first, so an oversized item costs nothing more than this.
  if (item.files.size > ITEM_XML_MAX_FILES) {
    let listed = 0;
    for (const file of item.files.values()) {
      if (file.currentRevision?.state === 'complete' && !isGeneratedFileName(item.identifier, file.filename)) listed += 1;
    }
    if (listed > ITEM_XML_MAX_FILES) return null;
  }
  if (filename === names.meta) return Buffer.from(buildMetaXml(serializeMetadataObject(item)), 'utf8');
  const { files } = serializeFiles(item, true);
  const entries = [...files, ...generatedEntries(item, files.length)] as unknown as XmlFileEntry[];
  // Neither generated entry carries a time inside the file: its bytes then change only when the
  // metadata or the files do, not whenever a view is counted.
  return Buffer.from(
    buildFilesXml(entries.map((e) => (e.source === 'metadata' ? { name: e.name, source: e.source, format: e.format } : e))),
    'utf8',
  );
}

export function serializeItemMetadata(item: StoredItem, options: SerializeOptions = {}): Record<string, unknown> {
  const itemXml = options.itemXml === true;
  const metadata = serializeMetadataObject(item);
  const { files: stored, totalSize } = serializeFiles(item, itemXml);
  const files: Array<IaFileEntry | GeneratedFileEntry> = itemXml
    ? [...stored, ...generatedEntries(item, stored.length)]
    : stored;

  return {
    metadata,
    files,
    files_count: files.length,
    // The item's total bytes as a JSON NUMBER, as archive.org sends it: its clients read it as one
    // (rclone refuses the whole document otherwise: "cannot unmarshal string into ... item_size of
    // type int64"). The total is summed as a bigint above; only a total past 2^53 - 1 (8 PB, more
    // than a number can hold exactly) is sent as a decimal string instead, so nothing is ever
    // rounded. Per-file `size` stays a string, as on archive.org (CONTRACT §1).
    // It is the stored files only (CONTRACT §6.1): the generated catalog files are not counted.
    item_size: totalSize <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(totalSize) : totalSize.toString(),
    created: Math.floor(item.createdAt.getTime() / 1000),
    updated: Math.floor(item.updatedAt.getTime() / 1000),
    dir: `/items/${item.identifier}`,
    is_dark: item.state === 'darked' ? true : undefined,
    // Engagement counts (archive.org-style), surfaced top-level for the details page.
    views: item.viewCount,
    favorites: item.favoriteCount,
    downloads: item.downloadCount,
    // Uploading user, for the "Uploaded by {name}" link → /details/@{username}. Null when the item
    // has no recorded creator.
    uploader: item.createdBy
      ? { name: item.createdBy.name, username: item.createdBy.username }
      : null,
  };
}

function fileEntry(name: string, rev: StoredRevision, downloads: number): IaFileEntry {
  const entry: IaFileEntry = {
    name,
    source: rev.source,
    size: rev.size.toString(),
    md5: rev.md5,
    sha1: rev.sha1,
    downloads,
  };
  if (rev.format !== undefined) entry.format = rev.format;
  // archive.org reports every file's `mtime`. An imported file keeps the one it came with; a file
  // uploaded here gets the moment this revision was stored, as archive.org does.
  const modified = rev.mtime ?? rev.createdAt;
  if (modified !== undefined) entry.mtime = Math.floor(modified.getTime() / 1000).toString();
  return entry;
}

/**
 * Add the descriptive fields kept from an import (track title, length, ...). Only the allow-listed
 * keys, and only where the entry has nothing under that name yet: what this engine reports about a
 * file itself always stands. `original` is the name of the file a copy was made from, so it is
 * given only for a derivative, and only when no lineage recorded here has already named one.
 */
function addFileMeta(entry: IaFileEntry, rev: StoredRevision): void {
  const fileMeta = cleanFileMeta(rev.fileMeta);
  if (!fileMeta) return;
  const target = entry as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(fileMeta)) {
    if (key === 'original' && rev.source !== 'derivative') continue;
    if (Object.prototype.hasOwnProperty.call(target, key)) continue;
    target[key] = value;
  }
}

/** IA flattens single-valued metadata to a scalar and keeps multivalued keys as arrays. */
function flattenMetadata(map: MetadataMap): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, values] of Object.entries(map)) {
    if (values.length === 0) continue;
    out[key] = values.length === 1 ? values[0] : [...values];
  }
  return out;
}

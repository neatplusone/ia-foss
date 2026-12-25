import { z } from 'zod';
import { IdSchema, IdentifierSchema } from './ids.js';

/**
 * ITEMS-engine domain (archive.org-style items/files). Mirrors packages/db Prisma and
 * docs/CONTRACT.md §6. The WEB engine (captures) is Python-owned and not modelled here.
 *
 * Collections ARE items (mediatype=collection); membership is via the multivalued
 * `collection` metadata field. Physical bytes are content-addressed SHA-256 blobs;
 * `{identifier}/{filename}` is the logical/export namespace only.
 */

// --- Enums -----------------------------------------------------------------

export const Role = z.enum(['owner', 'admin', 'moderator', 'uploader', 'viewer']);
export type Role = z.infer<typeof Role>;

export const MediaType = z.enum([
  'texts',
  'movies',
  'audio',
  'image',
  'software',
  'data',
  'web',
  'collection',
]);
export type MediaType = z.infer<typeof MediaType>;

export const Visibility = z.enum(['public', 'unlisted', 'private']);
export type Visibility = z.infer<typeof Visibility>;

export const ItemState = z.enum(['draft', 'active', 'darked']);
export type ItemState = z.infer<typeof ItemState>;

export const FileSource = z.enum(['original', 'derivative']);
export type FileSource = z.infer<typeof FileSource>;

export const FileState = z.enum(['uploading', 'complete', 'darked']);
export type FileState = z.infer<typeof FileState>;

export const DeriveStatus = z.enum(['queued', 'running', 'completed', 'failed', 'canceled']);
export type DeriveStatus = z.infer<typeof DeriveStatus>;

export const TakedownStatus = z.enum(['open', 'upheld', 'rejected']);
export type TakedownStatus = z.infer<typeof TakedownStatus>;

// --- Metadata (lossless, multivalued) --------------------------------------

/** One metadata assertion. Repeated keys (subject, collection, creator) → multiple rows. */
export const MetadataField = z.object({
  key: z.string().min(1).max(200),
  value: z.string(),
  idx: z.number().int().nonnegative().default(0),
});
export type MetadataField = z.infer<typeof MetadataField>;

/** In-memory view of an item's metadata: key -> ordered values. */
export type MetadataMap = Record<string, string[]>;

export function fieldsToMap(fields: MetadataField[]): MetadataMap {
  const map: MetadataMap = {};
  for (const f of [...fields].sort((a, b) => a.idx - b.idx)) {
    (map[f.key] ??= []).push(f.value);
  }
  return map;
}

export function mapToFields(map: MetadataMap): MetadataField[] {
  const out: MetadataField[] = [];
  for (const [key, values] of Object.entries(map)) {
    values.forEach((value, idx) => out.push({ key, value, idx }));
  }
  return out;
}

// --- Item + files ----------------------------------------------------------

export const Item = z.object({
  id: IdSchema,
  identifier: IdentifierSchema,
  mediatype: MediaType.default('data'),
  state: ItemState.default('active'),
  visibility: Visibility.default('private'),
  itemSize: z.bigint().nonnegative().default(0n),
  createdById: IdSchema.optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type Item = z.infer<typeof Item>;

/** A hex checksum set as emitted in IA `_files.xml` / `/metadata files[]`. */
export const Checksums = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/), // content address (internal)
  md5: z.string().regex(/^[a-f0-9]{32}$/),
  sha1: z.string().regex(/^[a-f0-9]{40}$/),
  crc32: z
    .string()
    .regex(/^[a-f0-9]{1,8}$/)
    .optional(),
});
export type Checksums = z.infer<typeof Checksums>;

/** Logical file (stable public URL {identifier}/{filename}) → its current revision. */
export const ItemFile = z.object({
  id: IdSchema,
  itemId: IdSchema,
  filename: z.string().min(1).max(1024),
  currentRevisionId: IdSchema.optional(),
});
export type ItemFile = z.infer<typeof ItemFile>;

/** An immutable revision of a logical file. Bytes keyed by content address (sha256). */
export const FileRevision = z.object({
  id: IdSchema,
  itemId: IdSchema,
  fileId: IdSchema,
  revision: z.number().int().positive().default(1),
  source: FileSource.default('original'),
  checksums: Checksums,
  size: z.bigint().nonnegative(),
  format: z.string().max(255).optional(),
  mtime: z.date().optional(),
  derivedFromId: IdSchema.optional(),
  state: FileState.default('uploading'),
  createdAt: z.date(),
});
export type FileRevision = z.infer<typeof FileRevision>;

// --- Derive, takedown, credentials -----------------------------------------

export const DeriveTask = z.object({
  id: IdSchema,
  taskId: z.bigint(),
  itemId: IdSchema,
  cmd: z.string(),
  module: z.string(),
  moduleVersion: z.string(),
  inputRevision: IdSchema.optional(),
  status: DeriveStatus.default('queued'),
  attempts: z.number().int().nonnegative().default(0),
  priority: z.number().int().default(0),
  resourceClass: z.string().default('cpu'),
  submittime: z.date(),
});
export type DeriveTask = z.infer<typeof DeriveTask>;

export const Takedown = z.object({
  id: IdSchema,
  itemId: IdSchema.optional(),
  target: z.string(),
  reason: z.string().max(5000),
  reporterEmail: z.string().email().optional(),
  status: TakedownStatus.default('open'),
  createdAt: z.date(),
});
export type Takedown = z.infer<typeof Takedown>;

/** Public-safe view of an ias3 keypair (never includes secret material). */
export const ApiKeypairPublic = z.object({
  id: IdSchema,
  accessKey: z.string(),
  label: z.string().optional(),
  scopes: z.array(z.string()).default([]),
  createdAt: z.date(),
  lastUsedAt: z.date().optional(),
  revokedAt: z.date().optional(),
});
export type ApiKeypairPublic = z.infer<typeof ApiKeypairPublic>;

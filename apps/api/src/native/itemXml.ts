import { FILE_META_KEYS } from '../repo/fileMeta.js';

/**
 * archive.org gives every item two small catalog files, `{id}_meta.xml` (the item's metadata) and
 * `{id}_files.xml` (its file list). Here they are never stored: both are written out on request
 * from exactly what `/metadata/{id}` reports (CONTRACT §6.2/§6.3 — "serialization keys only").
 *
 * An operator turns them on (`IA_ITEM_XML`, off by default). `/metadata` only NAMES them; a body is
 * written when that one file is downloaded, and only for items of at most
 * {@link ITEM_XML_MAX_FILES} files.
 *
 * Everything in this file works on the ALREADY SERIALIZED `/metadata` document (the flattened
 * metadata object and the file entries), never on database rows, so the XML cannot say anything
 * `/metadata` does not: no storage keys, no internal ids, no account details.
 */

/** archive.org's `format` for an item's catalog files. */
export const GENERATED_FORMAT = 'Metadata';

/** The two names an item's generated files are served under. */
export function generatedFileNames(identifier: string): { meta: string; files: string } {
  return { meta: `${identifier}_meta.xml`, files: `${identifier}_files.xml` };
}

/** True for the two reserved names of `identifier`: nobody may upload a file under them. */
export function isGeneratedFileName(identifier: string, filename: string): boolean {
  const names = generatedFileNames(identifier);
  return filename === names.meta || filename === names.files;
}

/** The fields of a `/metadata` file entry these functions read. */
export interface XmlFileEntry {
  name: string;
  source: string;
  [key: string]: unknown;
}

/**
 * Most files an item may have and still get its two catalog files. Above this they are neither
 * listed nor served (a plain 404), so one request can never be made to write out a file list of
 * unbounded size. 20,000 files is a `_files.xml` of a few megabytes, built in well under a second.
 */
export const ITEM_XML_MAX_FILES = 20_000;

// Characters XML 1.0 cannot carry at all, not even escaped: control characters other than tab and
// the two line endings, and the two non-characters U+FFFE/U+FFFF. Lone surrogates are handled apart.
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g;
const LONE_SURROGATES = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * `text` made safe inside an element or a double-quoted attribute. Characters XML cannot carry are
 * dropped; `&`, `<`, `>` and both quotes are written as entities (so `]]>` and markup are inert);
 * tab and line endings become character references, which keeps them intact in an attribute.
 */
export function xmlEscape(text: string): string {
  return text
    .replace(LONE_SURROGATES, '')
    .replace(INVALID_XML_CHARS, '')
    .replace(/[&<>"'\t\n\r]/g, (c) => {
      switch (c) {
        case '&':
          return '&amp;';
        case '<':
          return '&lt;';
        case '>':
          return '&gt;';
        case '"':
          return '&quot;';
        case "'":
          return '&apos;';
        case '\n':
          return '&#10;';
        case '\r':
          return '&#13;';
        default:
          return '&#9;';
      }
    });
}

/** A metadata key that can be an element name as it stands. Any other key is left out. */
const ELEMENT_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function isElementName(key: string): boolean {
  return ELEMENT_NAME.test(key) && !/^xml/i.test(key);
}

function element(indent: string, name: string, value: unknown): string {
  return `${indent}<${name}>${xmlEscape(String(value))}</${name}>\n`;
}

function isScalar(value: unknown): value is string | number {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * `{id}_meta.xml`: one element per metadata value, a repeated key as repeated elements —
 * archive.org's shape. `metadata` is the object `/metadata` returns under `metadata`.
 */
export function buildMetaXml(metadata: Record<string, unknown>): string {
  // Parts are collected and joined once: appending to one growing string is slow for a long list.
  const parts = ['<?xml version="1.0" encoding="UTF-8"?>\n<metadata>\n'];
  const first = new Set(['identifier', 'mediatype']);
  const keys = [...[...first].filter((k) => k in metadata), ...Object.keys(metadata).filter((k) => !first.has(k))];
  for (const key of keys) {
    if (!isElementName(key)) continue;
    const value = metadata[key];
    for (const v of Array.isArray(value) ? value : [value]) {
      if (isScalar(v)) parts.push(element('  ', key, v));
    }
  }
  parts.push('</metadata>\n');
  return parts.join('');
}

/** What `_files.xml` says about a file, in archive.org's order. Nothing else is ever written. */
const FILE_FIELDS = ['mtime', 'size', 'md5', 'crc32', 'sha1', 'format', ...FILE_META_KEYS] as const;

/**
 * `{id}_files.xml`: one `<file name=… source=…>` per entry with the fields of {@link FILE_FIELDS}.
 * `entries` are `/metadata`'s file entries, the two generated files included.
 */
export function buildFilesXml(entries: readonly XmlFileEntry[]): string {
  const parts = ['<?xml version="1.0" encoding="UTF-8"?>\n<files>\n'];
  for (const entry of entries) {
    parts.push(`  <file name="${xmlEscape(entry.name)}" source="${xmlEscape(entry.source)}">\n`);
    for (const field of FILE_FIELDS) {
      const value = entry[field];
      if (isScalar(value) && value !== '') parts.push(element('    ', field, value));
    }
    parts.push('  </file>\n');
  }
  parts.push('</files>\n');
  return parts.join('');
}

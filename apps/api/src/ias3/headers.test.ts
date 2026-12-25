import type { IncomingHttpHeaders } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  decodeMetaValue,
  parseArchiveMetadataHeaders,
  parseIas3ControlHeaders,
} from './headers.js';

// Header names arrive lowercased from Node/Fastify (HTTP field names are case-insensitive).

describe('parseArchiveMetadataHeaders — exact encodings from the matrix (§2.1)', () => {
  it('unwraps uri(...) percent-encoding for whitespace values', () => {
    // matrix: title="Hello World" → x-archive-meta00-title: uri(Hello%20World)
    const headers: IncomingHttpHeaders = { 'x-archive-meta00-title': 'uri(Hello%20World)' };
    expect(parseArchiveMetadataHeaders(headers, 'meta')).toEqual({ title: ['Hello World'] });
  });

  it('decodes uri(...) percent-encoding for non-ASCII values', () => {
    // "café" → quote → "caf%C3%A9"
    const headers: IncomingHttpHeaders = { 'x-archive-meta00-creator': 'uri(caf%C3%A9)' };
    expect(parseArchiveMetadataHeaders(headers, 'meta')).toEqual({ creator: ['café'] });
  });

  it('groups a multivalued key by its 2-digit index, preserving order', () => {
    // matrix: subject=["a","b"] → meta00-subject: a + meta01-subject: b
    const headers: IncomingHttpHeaders = {
      'x-archive-meta01-subject': 'b',
      'x-archive-meta00-subject': 'a',
      'x-archive-meta02-subject': 'c',
    };
    expect(parseArchiveMetadataHeaders(headers, 'meta')).toEqual({ subject: ['a', 'b', 'c'] });
  });

  it('maps a doubled-dash key back to an underscore (last--updated → last_updated)', () => {
    const headers: IncomingHttpHeaders = { 'x-archive-meta00-last--updated': '1680000000' };
    expect(parseArchiveMetadataHeaders(headers, 'meta')).toEqual({ last_updated: ['1680000000'] });
  });

  it('leaves plain ASCII values untouched (no uri wrapping)', () => {
    const headers: IncomingHttpHeaders = { 'x-archive-meta00-mediatype': 'texts' };
    expect(parseArchiveMetadataHeaders(headers, 'meta')).toEqual({ mediatype: ['texts'] });
  });

  it('separates meta from filemeta scopes', () => {
    const headers: IncomingHttpHeaders = {
      'x-archive-meta00-title': 'Item Title',
      'x-archive-filemeta00-rotation': '90',
    };
    expect(parseArchiveMetadataHeaders(headers, 'meta')).toEqual({ title: ['Item Title'] });
    expect(parseArchiveMetadataHeaders(headers, 'filemeta')).toEqual({ rotation: ['90'] });
  });

  it('handles a combined multivalue + uri + underscore example', () => {
    const headers: IncomingHttpHeaders = {
      'x-archive-meta00-subject': 'uri(new%20york)',
      'x-archive-meta01-subject': 'uri(caf%C3%A9)',
      'x-archive-meta00-external--identifier': 'urn:x',
    };
    expect(parseArchiveMetadataHeaders(headers, 'meta')).toEqual({
      subject: ['new york', 'café'],
      'external_identifier': ['urn:x'],
    });
  });
});

describe('decodeMetaValue', () => {
  it('returns malformed percent-encoding inner text rather than throwing', () => {
    expect(decodeMetaValue('uri(%zz)')).toBe('%zz');
  });
  it('does not unwrap a value that is not uri(...)', () => {
    expect(decodeMetaValue('uri-ish(value)')).toBe('uri-ish(value)');
  });
});

describe('parseIas3ControlHeaders', () => {
  it('reads auto-make-bucket, queue-derive, size-hint, cascade-delete, Content-MD5, create-only', () => {
    const headers: IncomingHttpHeaders = {
      'x-archive-auto-make-bucket': '1',
      'x-archive-queue-derive': '0',
      'x-archive-size-hint': '123456',
      'x-archive-cascade-delete': '1',
      'content-md5': 'd41d8cd98f00b204e9800998ecf8427e',
      'x-ia-create-only': '1',
      'x-ia-file-editor': '1',
    };
    expect(parseIas3ControlHeaders(headers)).toEqual({
      autoMakeBucket: true,
      queueDerive: false,
      sizeHint: 123456n,
      cascadeDelete: true,
      contentMd5: 'd41d8cd98f00b204e9800998ecf8427e',
      createOnly: true,
      fileEditor: true,
    });
  });

  it('defaults queue-derive to true (absent/non-0) and auto-make-bucket to false when absent', () => {
    expect(parseIas3ControlHeaders({})).toEqual({
      autoMakeBucket: false,
      queueDerive: true,
      sizeHint: undefined,
      cascadeDelete: false,
      contentMd5: undefined,
      createOnly: false,
      fileEditor: false,
    });
  });
});

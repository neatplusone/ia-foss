import { describe, expect, it } from 'vitest';
import { s3ErrorXml, S3Error, S3Errors } from './errors.js';
import { bareJsonError } from '../native/errors.js';

describe('s3ErrorXml — IA/S3 XML error shape (CONTRACT §7; get_s3_xml_text reads Message/Resource)', () => {
  it('emits <Error> with Code, Message, Resource, RequestId', () => {
    const xml = s3ErrorXml({
      code: 'SignatureDoesNotMatch',
      message: 'The provided secret does not match.',
      resource: '/myitem/file.txt',
      requestId: 'ABC123',
    });
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<Code>SignatureDoesNotMatch</Code>');
    expect(xml).toContain('<Message>The provided secret does not match.</Message>');
    expect(xml).toContain('<Resource>/myitem/file.txt</Resource>');
    expect(xml).toContain('<RequestId>ABC123</RequestId>');
    // Single <Error> root the client's minidom parser can read.
    expect(xml).toMatch(/<Error>.*<\/Error>/s);
  });

  it('XML-escapes special characters in message/resource', () => {
    const xml = s3ErrorXml({ code: 'InvalidURI', message: 'bad <a> & "b"', resource: "/x'y" });
    expect(xml).toContain('&lt;a&gt; &amp; &quot;b&quot;');
    expect(xml).toContain('/x&apos;y');
    expect(xml).not.toContain('<a>');
  });

  it('omits <Resource> when none is given', () => {
    const xml = s3ErrorXml({ code: 'SlowDown', message: 'slow down' });
    expect(xml).not.toContain('<Resource>');
  });

  it('factories carry IA status codes', () => {
    expect(S3Errors.accessDenied().httpStatus).toBe(403);
    expect(S3Errors.invalidAccessKeyId().httpStatus).toBe(403);
    expect(S3Errors.signatureDoesNotMatch().httpStatus).toBe(403);
    expect(S3Errors.noSuchKey().httpStatus).toBe(404);
    expect(S3Errors.noSuchBucket().httpStatus).toBe(404);
    expect(S3Errors.badDigest().httpStatus).toBe(400);
    expect(S3Errors.slowDown().httpStatus).toBe(503);
    expect(S3Errors.accessDenied() instanceof S3Error).toBe(true);
  });
});

describe('bareJsonError — native IA-compat error shape (CONTRACT §7)', () => {
  it('is a bare `error` string with success:false, NOT the {error:{code,message}} envelope', () => {
    const e = bareJsonError('invalid secret');
    expect(e).toEqual({ success: false, error: 'invalid secret' });
    // Crucially, `error` is a string, not a nested object.
    expect(typeof e.error).toBe('string');
  });
});

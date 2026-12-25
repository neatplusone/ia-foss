import { describe, expect, it } from 'vitest';
import { captureWhen, carriedOn, dashedDate, itemJobLabel, readItemNote, siteJobLabel } from './import-outcome';

describe('how an import ended, in words', () => {
  it('an item import with files missing says how many, not "done"', () => {
    expect(itemJobLabel({ status: 'incomplete', filesFailed: 3 })).toBe('finished, 3 could not be fetched');
    expect(itemJobLabel({ status: 'done', filesFailed: 0 })).toBe('finished');
    expect(itemJobLabel({ status: 'failed', filesFailed: 0 })).toBe('stopped with problems');
  });

  it('a site import that could not fetch everything does not look complete', () => {
    expect(siteJobLabel({ status: 'done', incomplete: true, stats: { failed: 1200 } })).toBe(
      'finished, 1,200 could not be fetched',
    );
    // an older engine answer without the flag still counts the failures
    expect(siteJobLabel({ status: 'done', stats: { failed: 2 } })).toBe('finished, 2 could not be fetched');
    expect(siteJobLabel({ status: 'done', stats: { failed: 0 } })).toBe('finished');
  });

  it('reads the missing files out of an item import note', () => {
    const note = [
      '2 of 9 files could not be fetched. Everything else is here.',
      'disc 1/track: one.flac: archive.org kept asking to slow down',
      'cover.jpg: archive.org no longer has it',
      'and 40 more',
    ].join('\n');
    expect(readItemNote(note)).toEqual({
      summary: '2 of 9 files could not be fetched. Everything else is here.',
      missing: [
        { name: 'disc 1/track: one.flac', why: 'archive.org kept asking to slow down' },
        { name: 'cover.jpg', why: 'archive.org no longer has it' },
      ],
      more: 'and 40 more',
    });
    expect(readItemNote('Stopped. The files copied so far are kept.')).toEqual({
      summary: 'Stopped. The files copied so far are kept.',
      missing: [],
      more: '',
    });
    expect(readItemNote(null)).toEqual({ summary: '', missing: [], more: '' });
  });

  it('turns stored dates back into what the form sends and shows', () => {
    expect(dashedDate('20050131')).toBe('2005-01-31');
    expect(dashedDate('2005')).toBe('');
    expect(dashedDate(null)).toBe('');
    expect(captureWhen('20050131142500')).toBe('2005-01-31 14:25 UTC');
  });

  it('an import that went on by itself after a restart says so, in 24-hour time', () => {
    expect(carriedOn('2026-11-18T14:05:09Z')).toBe('Carried on after a restart at 14:05 UTC.');
    expect(carriedOn('2026-11-18T00:07:00Z')).toBe('Carried on after a restart at 00:07 UTC.');
    expect(carriedOn(null)).toBe('');
    expect(carriedOn(undefined)).toBe('');
    // an item import carries the same sentence in its note; it is shown as the note's summary
    expect(readItemNote('Carried on after a restart at 14:05 UTC.').summary).toBe('Carried on after a restart at 14:05 UTC.');
    // and one that was cut off too often reads as stopped, with what to do
    expect(itemJobLabel({ status: 'failed', filesFailed: 0 })).toBe('stopped with problems');
  });
});

import { importRange } from './import-outcome';
describe('the date range of a website import', () => {
  it('is said only when one was given', () => {
    expect(importRange(null, null)).toBe('');
    expect(importRange('20070101', '20081231')).toBe('2007-01-01 to 2008-12-31');
    expect(importRange('20070101000000', null)).toBe('from 2007-01-01');
    expect(importRange(undefined, '2008')).toBe('up to 2008');
  });
});

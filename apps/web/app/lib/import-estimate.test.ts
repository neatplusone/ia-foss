import { describe, expect, it } from 'vitest';
import { importCommand, jobHandled, jobPercent, jobSummary, toCdxDate, type ImportJob } from './import-estimate';

describe('toCdxDate', () => {
  it('converts a date input value', () => {
    expect(toCdxDate('2008-02-29')).toBe('20080229');
  });
  it('rejects impossible dates and anything that is not a date', () => {
    for (const v of ['2007-02-29', '2008-13-01', '20080229', '2008-2-9', '', null, 5, '2008-02-29&x=1']) {
      expect(toCdxDate(v)).toBeNull();
    }
  });
});

describe('importCommand', () => {
  it('adds the range only when given', () => {
    expect(importCommand('example.com', null, null)).toBe('python -m ia_foss_web.backfill example.com');
    expect(importCommand('example.com', '20010101', '20081231')).toBe(
      'python -m ia_foss_web.backfill example.com --from 20010101 --to 20081231',
    );
  });
});

describe('job progress', () => {
  const job = (status: ImportJob['status'], stats: ImportJob['stats']): ImportJob => ({
    id: 'x', site: 'example.com', from: null, to: null, status, created: '', updated: '', stats,
  });
  it('reports a percentage once the capture list is known', () => {
    expect(jobPercent(job('running', { phase: 'listing' }))).toBeNull();
    expect(jobPercent(job('running', { captures: 200, done: 50 }))).toBe(25);
    expect(jobPercent(job('done', {}))).toBe(100);
  });
  it('summarises each state', () => {
    expect(jobSummary(job('running', { captures: 643, done: 120 }))).toBe('120 of 643 captures');
    // Carried on after a restart: the 41,411 captures already in the file count, though the
    // import is only 1,420 rows into its list again (seen on a real import).
    const resumed = job('running', { captures: 67626, done: 1420, responses: 26491, revisits: 14924, failed: 16 });
    expect(jobHandled(resumed)).toBe(41431);
    expect(jobSummary(resumed)).toBe('41,431 of 67,626 captures');
    expect(jobPercent(resumed)).toBe(61);
    // Before the first capture of a fresh import, and never past the total.
    expect(jobHandled(job('running', { captures: 10 }))).toBe(0);
    expect(jobHandled(job('running', { captures: 10, done: 3, responses: 9, revisits: 4 }))).toBe(10);
    const now = Date.parse('2026-12-04T20:13:00Z');
    expect(jobSummary(job('running', { phase: 'listing', waiting_until: '2026-12-04T20:20:45Z' }), now)).toBe(
      'Asking web.archive.org for the capture list — web.archive.org is rate-limiting this archive; ' +
        'carrying on at 20:20:45 UTC (in 8 minutes)',
    );
    expect(jobSummary(job('running', { captures: 10, done: 4, waiting_until: '2026-12-04T20:13:30Z' }), now)).toBe(
      '4 of 10 captures — web.archive.org is rate-limiting this archive; carrying on at 20:13:30 UTC (in about a minute)',
    );
    expect(jobSummary(job('running', { phase: 'listing' }))).toBe('Asking web.archive.org for the capture list');
    expect(jobSummary(job('done', { indexed: 508, failed: 135 }))).toBe(
      '508 captures imported, 135 not retrievable',
    );
    expect(jobSummary(job('running', { phase: 'checking', to_check: 20083, checked: 4000 }))).toBe(
      'Checking the 20,083 captures imported before for any stored wrongly (4,000 done)',
    );
    expect(jobSummary(job('done', { indexed: 120, already: 51000, repaired: 118 }))).toBe(
      '120 captures imported, 51,000 already here, 118 stored wrongly before and now replaced',
    );
    expect(jobSummary(job('failed', { error: 'boom' }))).toBe('boom');
  });
});

import { describe, expect, it } from 'vitest';
import { buildInfo, utcMinute } from './build-info';

describe('buildInfo', () => {
  it('names the commit and when it was made, in UTC', () => {
    expect(
      buildInfo({ IA_BUILD_COMMIT: 'DD36899ABCDEF0123', IA_BUILD_COMMIT_TIME: '2026-11-26T18:04:05+01:00', IA_BUILD_TIME: '2026-11-26T17:30:00.000Z' }),
    ).toEqual({ commit: 'dd36899abcde', version: '2026-11-26 17:04', built: '2026-11-26 17:30' });
  });
  it('leaves out what the build did not know', () => {
    expect(buildInfo({ IA_BUILD_COMMIT: '', IA_BUILD_TIME: '2026-11-26T17:30:00Z' })).toEqual({ commit: null, version: null, built: '2026-11-26 17:30' });
    expect(buildInfo({ IA_BUILD_COMMIT: 'not a commit; rm -rf' }).commit).toBeNull();
    expect(utcMinute('yesterday')).toBeNull();
  });
});

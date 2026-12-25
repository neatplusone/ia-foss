import { describe, expect, it } from 'vitest';
import { audioPlayPreference, audioTrackNames, getStatsToggles, zipDownloadEnabled, listsEnabled } from './stats';

describe('getStatsToggles', () => {
  it('is all-off by default (empty env)', () => {
    expect(getStatsToggles({})).toEqual({ views: false, favorites: false, downloads: false });
  });

  it("treats 'true'/'1' as on and anything else as off", () => {
    expect(
      getStatsToggles({ IA_STATS_VIEWS: 'true', IA_STATS_FAVORITES: '1', IA_STATS_DOWNLOADS: 'yes' }),
    ).toEqual({ views: true, favorites: true, downloads: false });
  });
});

describe('zipDownloadEnabled', () => {
  it('is OFF by default (unset / empty env)', () => {
    expect(zipDownloadEnabled({})).toBe(false);
    expect(zipDownloadEnabled({ IA_ENABLE_ZIP_DOWNLOAD: undefined })).toBe(false);
  });

  it("is ON only for 'true' or '1'", () => {
    expect(zipDownloadEnabled({ IA_ENABLE_ZIP_DOWNLOAD: 'true' })).toBe(true);
    expect(zipDownloadEnabled({ IA_ENABLE_ZIP_DOWNLOAD: '1' })).toBe(true);
  });

  it('is OFF for any other value', () => {
    expect(zipDownloadEnabled({ IA_ENABLE_ZIP_DOWNLOAD: 'false' })).toBe(false);
    expect(zipDownloadEnabled({ IA_ENABLE_ZIP_DOWNLOAD: 'on' })).toBe(false);
    expect(zipDownloadEnabled({ IA_ENABLE_ZIP_DOWNLOAD: '0' })).toBe(false);
  });
});

describe('listsEnabled', () => {
  it('is ON unless switched off: archive.org always offers "Add to list"', () => {
    expect(listsEnabled({})).toBe(true);
    expect(listsEnabled({ IA_ENABLE_LISTS: undefined })).toBe(true);
    expect(listsEnabled({ IA_ENABLE_LISTS: '' })).toBe(true);
    expect(listsEnabled({ IA_ENABLE_LISTS: 'true' })).toBe(true);
    expect(listsEnabled({ IA_ENABLE_LISTS: '1' })).toBe(true);
  });

  it('is OFF when the people running the archive say so', () => {
    for (const v of ['false', '0', 'off', 'no', ' FALSE ']) {
      expect(listsEnabled({ IA_ENABLE_LISTS: v }), v).toBe(false);
    }
  });
});

describe('audioPlayPreference', () => {
  it('plays the smaller copy unless told otherwise, as archive.org does', () => {
    for (const v of [undefined, '', 'smaller', 'mp3', 'nonsense']) {
      expect(audioPlayPreference({ IA_AUDIO_PLAY: v }), String(v)).toBe('smaller');
    }
  });

  it('plays the uploaded file when the people running the archive choose that', () => {
    for (const v of ['original', ' ORIGINAL ', 'originals']) {
      expect(audioPlayPreference({ IA_AUDIO_PLAY: v }), v).toBe('original');
    }
  });
});

describe('audioTrackNames', () => {
  it('is the stated title unless the file name is asked for', () => {
    for (const v of [undefined, '', 'title', 'TITLE', 'nonsense']) {
      expect(audioTrackNames({ IA_AUDIO_TRACK_NAMES: v }), String(v)).toBe('title');
    }
    for (const v of ['file', ' File ', 'files', 'filename']) {
      expect(audioTrackNames({ IA_AUDIO_TRACK_NAMES: v }), v).toBe('file');
    }
  });
});

import { describe, expect, it } from 'vitest';
import { formatLabel, groupByFormat, offeredForDownload, type GroupableFile } from './download-options';
import { BOOSTER_FILES } from './download-options.booster.fixture';

describe('formatLabel', () => {
  it('uses the file format when present', () => {
    expect(formatLabel({ name: 'a.mp3', format: 'VBR MP3' })).toBe('VBR MP3');
  });

  it('falls back to the uppercased extension when format is absent/blank', () => {
    expect(formatLabel({ name: 'cover.jpg' })).toBe('JPG');
    expect(formatLabel({ name: 'song.flac', format: '  ' })).toBe('FLAC');
    expect(formatLabel({ name: 'derivs/clip.OGG' })).toBe('OGG');
  });

  it('never says "Unknown": the extension names the file, and a file without one is "Other"', () => {
    expect(formatLabel({ name: 'README' })).toBe('Other');
    expect(formatLabel({ name: 'archive.' })).toBe('Other');
    expect(formatLabel({ name: 'a/cover.webp', format: 'Unknown' })).toBe('WebP');
    expect(formatLabel({ name: 'clip [abc].description', format: 'Unknown' })).toBe('Text');
    expect(formatLabel({ name: 'x.xyz', format: 'unknown' })).toBe('XYZ');
    expect(formatLabel({ name: '__ia_thumb.jpg', format: 'Item Tile' })).toBe('Item thumbnail');
  });

  it('words the torrent as archive.org does', () => {
    expect(formatLabel({ name: 'x_archive.torrent', format: 'Archive BitTorrent' })).toBe('Torrent');
  });
});

describe('groupByFormat', () => {
  const files: GroupableFile[] = [
    { name: '01.wav', format: 'WAVE' },
    { name: '02.wav', format: 'WAVE' },
    { name: '03.wav', format: 'WAVE' },
    { name: 'cover.jpg', format: 'JPEG' },
    { name: 'notes.txt' }, // ext fallback → Text
  ];

  it('groups files under their format label', () => {
    const groups = groupByFormat(files);
    const wave = groups.find((g) => g.format === 'WAVE');
    expect(wave?.files).toHaveLength(3);
    expect(groups.find((g) => g.format === 'JPEG')?.files).toHaveLength(1);
    expect(groups.find((g) => g.format === 'Text')?.files).toHaveLength(1);
  });

  it('orders groups alphabetically, as archive.org does', () => {
    const groups = groupByFormat(files);
    expect(groups.map((g) => g.format)).toEqual(['JPEG', 'Text', 'WAVE']);
  });

  it('ignores letter case when ordering', () => {
    const tie: GroupableFile[] = [
      { name: 'z.png', format: 'PNG' },
      { name: 'z2.png', format: 'PNG' },
      { name: 'a.webm', format: 'WebM' },
      { name: 'a.gif', format: 'GIF' },
      { name: 'a.vtt', format: 'Web Video Text Tracks' },
    ];
    expect(groupByFormat(tie).map((g) => g.format)).toEqual(['GIF', 'PNG', 'Web Video Text Tracks', 'WebM']);
  });

  it('preserves input order within a group', () => {
    const groups = groupByFormat(files);
    expect(groups.find((g) => g.format === 'WAVE')!.files.map((f) => f.name)).toEqual(['01.wav', '02.wav', '03.wav']);
  });
});

describe('formatLabel on files saved from a web address', () => {
  it('names the kind of file, not the rest of the address', () => {
    expect(formatLabel({ name: 'site/index.html?C=M;O=A', format: 'Unknown' })).toBe('HTML');
    expect(formatLabel({ name: 'site/index.html@C=D;O=D', format: 'Unknown' })).toBe('HTML');
    expect(formatLabel({ name: 'x.averyveryverylongending', format: 'Unknown' })).toBe('Other');
  });
});

describe('the download box follows archive.org', () => {
  it('leaves out working files and words the PDFs and the text as archive.org does', () => {
    const groups = groupByFormat([
      { name: 'a.pdf', format: 'Image Container PDF' },
      { name: 'a_text.pdf', format: 'Additional Text PDF' },
      { name: 'a_djvu.txt', format: 'DjVuTXT' },
      { name: 'a_djvu.xml', format: 'Djvu XML' },
      { name: 'a_scandata.xml', format: 'Scandata' },
      { name: '__ia_thumb.jpg', format: 'JPEG Thumb' },
      { name: 'a_meta.xml', format: 'Metadata' },
    ]);
    expect(groups.map((g) => g.format)).toEqual(['Full text', 'PDF', 'PDF with text']);
  });
  it('gives the waveform pictures of a sound item no row of their own', () => {
    // The files of an archive.org LP, one track of fourteen.
    const groups = groupByFormat([
      { name: 'A01 Kai Numiršta Žvaigždė.flac', format: '24bit Flac' },
      { name: 'A01 Kai Numiršta Žvaigždė.mp3', format: 'VBR MP3' },
      { name: 'A01 Kai Numiršta Žvaigždė.png', format: 'PNG' },
      { name: 'A01 Kai Numiršta Žvaigždė_spectrogram.png', format: 'Spectrogram' },
      { name: '__ia_thumb.jpg', format: 'Item Tile' },
      { name: 'cover.jpg', format: 'JPEG' },
      { name: 'cover_thumb.jpg', format: 'JPEG Thumb' },
    ]);
    expect(groups.map((g) => g.format)).toEqual(['24bit Flac', 'Item thumbnail', 'JPEG', 'VBR MP3']);
  });
  it('keeps a PNG that is a picture in its own right', () => {
    const groups = groupByFormat([
      { name: 'talk.mp3', format: 'VBR MP3' },
      { name: 'poster.png', format: 'PNG' },
      { name: 'scans/talk.png', format: 'PNG' },
    ]);
    expect(groups).toEqual([
      { format: 'PNG', files: [{ name: 'poster.png', format: 'PNG' }, { name: 'scans/talk.png', format: 'PNG' }] },
      { format: 'VBR MP3', files: [{ name: 'talk.mp3', format: 'VBR MP3' }] },
    ]);
  });
  it('still lists working files when they are all there is', () => {
    expect(groupByFormat([{ name: 'a_meta.xml', format: 'Metadata' }]).map((g) => g.format)).toEqual(['Metadata']);
  });
});

describe('files archive.org calls "Unknown"', () => {
  it('are not offered, whatever the letter case', () => {
    expect(offeredForDownload({ name: 'B1_1.S3M', format: 'Unknown' })).toBe(false);
    expect(offeredForDownload({ name: 'a.plist', format: 'unknown' })).toBe(false);
    expect(offeredForDownload({ name: 'a.js', format: ' UNKNOWN ' })).toBe(false);
  });

  it('a file with no format at all is still offered, under its extension', () => {
    expect(offeredForDownload({ name: 'tune.s3m' })).toBe(true);
    expect(offeredForDownload({ name: 'tune.s3m', format: '' })).toBe(true);
    const groups = groupByFormat([
      { name: 'talk.mp3', format: 'VBR MP3' },
      { name: 'tune.s3m' },
      { name: 'other.S3M', format: 'Unknown' },
    ]);
    expect(groups).toEqual([
      { format: 'S3M', files: [{ name: 'tune.s3m' }] },
      { format: 'VBR MP3', files: [{ name: 'talk.mp3', format: 'VBR MP3' }] },
    ]);
  });

  it('get no row beside files of a known kind', () => {
    const groups = groupByFormat([
      { name: 'a/cover.webp', format: 'Unknown' },
      { name: 'clip.description', format: 'Unknown' },
      { name: 'clip.mp4', format: 'MPEG4' },
    ]);
    expect(groups.map((g) => g.format)).toEqual(['MPEG4']);
  });

  it('are listed by extension when they are all the item has', () => {
    const groups = groupByFormat([
      { name: 'a.plist', format: 'Unknown' },
      { name: 'b.plist', format: 'Unknown' },
      { name: 'cover.webp', format: 'unknown' },
    ]);
    expect(groups.map((g) => [g.format, g.files.length])).toEqual([
      ['PLIST', 2],
      ['WebP', 1],
    ]);
  });

  it('do not bring the working files back: an item of unknown files and a torrent offers the torrent', () => {
    // archive.org's clashofclans_201803: 17 .plist files, 3 metadata files and the torrent.
    const groups = groupByFormat([
      { name: 'ELCT.plist', format: 'Unknown' },
      { name: 'uv.plist', format: 'Unknown' },
      { name: 'clashofclans_201803_meta.xml', format: 'Metadata' },
      { name: 'clashofclans_201803_archive.torrent', format: 'Archive BitTorrent' },
    ]);
    expect(groups.map((g) => g.format)).toEqual(['Torrent']);
  });
});

describe("the download box of archive.org's booster-diskmag-hun", () => {
  const files: GroupableFile[] = BOOSTER_FILES.map(([name, format]) => ({ name, format }));
  const groups = groupByFormat(files);

  it('has the rows archive.org shows, with its counts', () => {
    // archive.org's box on 2026-11-21: 24BIT FLAC 9, INFORMATION 3, ITEM TILE 1, MIDI 9, OPUS 9,
    // TEXT 6, TORRENT 1, VBR M3U 1, VBR MP3 18, WINDOWS EXECUTABLE 4, ZIP 5. The M3U is not a
    // stored file (the page adds that row); "Item Tile" is worded "Item thumbnail" here.
    expect(groups.map((g) => [g.format, g.files.length])).toEqual([
      ['24bit Flac', 9],
      ['Information', 3],
      ['Item thumbnail', 1],
      ['MIDI', 9],
      ['Opus', 9],
      ['Text', 6],
      ['Torrent', 1],
      ['VBR MP3', 18],
      ['Windows Executable', 4],
      ['ZIP', 5],
    ]);
  });

  it('has no row for the 17 files of unknown kind (S3M, INI, DIZ, ICO)', () => {
    const unknown = files.filter((f) => f.format === 'Unknown');
    expect(unknown).toHaveLength(17);
    const listed = new Set(groups.flatMap((g) => g.files.map((f) => f.name)));
    expect(unknown.filter((f) => listed.has(f.name))).toEqual([]);
    for (const label of ['S3M', 'INI', 'DIZ', 'ICO', 'Unknown', 'Other']) {
      expect(groups.find((g) => g.format === label)).toBeUndefined();
    }
  });

  it('leaves the file list it was given alone: the counts under the box come from that', () => {
    expect(files).toHaveLength(112);
    expect(groups.reduce((n, g) => n + g.files.length, 0)).toBe(65);
  });
});

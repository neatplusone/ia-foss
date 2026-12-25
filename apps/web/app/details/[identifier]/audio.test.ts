import { describe, expect, it } from 'vitest';
import {
  clockRounded,
  formatDuration,
  buildM3u,
  isAudioFile,
  lengthSeconds,
  pickAudioTracks,
  pickPlaylistTracks,
  prettifyLabel,
  type AudioSource,
} from './audio';

describe('isAudioFile', () => {
  it('matches known audio extensions, case-insensitively', () => {
    for (const n of ['a.mp3', 'a.M4A', 'a.m4b', 'a.ogg', 'a.oga', 'a.opus', 'a.flac', 'a.wav', 'a.aac', 'a.wma']) {
      expect(isAudioFile(n)).toBe(true);
    }
  });
  it('rejects non-audio and extensionless names', () => {
    expect(isAudioFile('cover.jpg')).toBe(false);
    expect(isAudioFile('movie.mp4')).toBe(false);
    expect(isAudioFile('README')).toBe(false);
    expect(isAudioFile('folder/clip.mp3')).toBe(true);
  });
});

describe('prettifyLabel', () => {
  it('strips the path and extension and turns underscores into spaces', () => {
    expect(prettifyLabel('derivatives/book_01_librivox.mp3')).toBe('book 01 librivox');
    expect(prettifyLabel('track.flac')).toBe('track');
    expect(prettifyLabel('no-extension')).toBe('no-extension');
  });
});

describe('pickAudioTracks', () => {
  it('keeps only audio files and labels them from the prettified filename', () => {
    const files: AudioSource[] = [
      { name: 'cover.jpg', source: 'original' },
      { name: 'part_01.mp3', source: 'original' },
      { name: 'notes.txt', source: 'original' },
    ];
    const tracks = pickAudioTracks(files);
    expect(tracks).toEqual([{ name: 'part_01.mp3', label: 'part 01', length: undefined }]);
  });

  it('plays the MP3 copy of an uploaded file by default, the upload itself when asked', () => {
    const files: AudioSource[] = [
      { name: 'song.flac', source: 'original' },
      { name: 'derivatives/song.mp3', source: 'derivative' },
    ];
    expect(pickAudioTracks(files).map((t) => t.name)).toEqual(['derivatives/song.mp3']);
    expect(pickAudioTracks(files, 'original').map((t) => t.name)).toEqual(['song.flac']);
  });

  it('lists each recording once and takes title, track and length from whichever copy has them', () => {
    // As archive.org's files read: the title on the uploaded FLAC, the clock length on the MP3.
    const files: AudioSource[] = [
      { name: 'A02 Second.mp3', source: 'derivative', format: 'VBR MP3', original: 'A02 Second.flac', length: '03:10' },
      { name: 'A01 First.flac', source: 'original', format: 'Flac', title: 'First', track: '1', length: '246.86' },
      { name: 'A01 First.mp3', source: 'derivative', format: 'VBR MP3', original: 'A01 First.flac', length: '04:07' },
      { name: 'A02 Second.flac', source: 'original', format: 'Flac', title: 'Second', track: '2' },
      { name: 'A01 First.png', source: 'derivative', format: 'PNG', original: 'A01 First.flac' },
    ];
    expect(pickAudioTracks(files)).toEqual([
      { name: 'A01 First.mp3', label: 'First', length: '04:07', waveform: 'A01 First.png' },
      { name: 'A02 Second.mp3', label: 'Second', length: '03:10' },
    ]);
    expect(pickAudioTracks(files, 'original')).toEqual([
      { name: 'A01 First.flac', label: 'First', length: '246.86', waveform: 'A01 First.png' },
      { name: 'A02 Second.flac', label: 'Second', length: '03:10' },
    ]);
  });

  it('matches a copy to its upload by the `original` field even when the names differ', () => {
    const files: AudioSource[] = [
      { name: 'tape side a.wav', source: 'original', title: 'Side A' },
      { name: 'renamed.mp3', source: 'derivative', original: 'tape side a.wav' },
      { name: 'renamed_64kb.mp3', source: 'derivative', format: '64Kbps MP3', original: 'renamed.mp3' },
    ];
    expect(pickAudioTracks(files)).toEqual([{ name: 'renamed.mp3', label: 'Side A', length: undefined }]);
  });

  it('falls back to the same path and stem when a copy records no lineage', () => {
    const files: AudioSource[] = [
      { name: 'disc1/01.flac', source: 'original' },
      { name: 'disc1/01.mp3', source: 'derivative' },
      { name: 'disc2/01.flac', source: 'original' },
    ];
    expect(pickAudioTracks(files).map((t) => t.name)).toEqual(['disc1/01.mp3', 'disc2/01.flac']);
  });

  it('keeps an uploaded file that has no MP3 copy, and an uploaded MP3 as it is', () => {
    const files: AudioSource[] = [
      { name: 'a.mp3', source: 'original', format: 'VBR MP3' },
      { name: 'a_64kb.mp3', source: 'derivative', format: '64Kbps MP3', original: 'a.mp3' },
      { name: 'a.ogg', source: 'derivative', format: 'Ogg Vorbis', original: 'a.mp3' },
      { name: 'b.wav', source: 'original' },
      { name: 'b.ogg', source: 'derivative', original: 'b.wav' },
    ];
    expect(pickAudioTracks(files).map((t) => t.name)).toEqual(['a.mp3', 'b.wav']);
    expect(pickAudioTracks(files, 'original').map((t) => t.name)).toEqual(['a.mp3', 'b.wav']);
  });

  it('falls back to derivatives when there is no original audio', () => {
    const files: AudioSource[] = [
      { name: 'cover.jpg', source: 'original' },
      { name: 'derivatives/song.mp3', source: 'derivative' },
    ];
    expect(pickAudioTracks(files).map((t) => t.name)).toEqual(['derivatives/song.mp3']);
  });

  it('orders by track number when present, else by name', () => {
    const files: AudioSource[] = [
      { name: 'b.mp3', track: '2' },
      { name: 'a.mp3', track: '10' },
      { name: 'c.mp3', track: '1/10' },
    ];
    expect(pickAudioTracks(files).map((t) => t.name)).toEqual(['c.mp3', 'b.mp3', 'a.mp3']);
  });

  it('sorts by name when no track numbers are present', () => {
    const files: AudioSource[] = [{ name: 'zebra.mp3' }, { name: 'apple.mp3' }];
    expect(pickAudioTracks(files).map((t) => t.name)).toEqual(['apple.mp3', 'zebra.mp3']);
  });

  it('uses the file title as the label when present, and passes length through', () => {
    const files: AudioSource[] = [
      { name: 'x.mp3', title: 'Chapter One', length: '327', track: 1 },
    ];
    expect(pickAudioTracks(files)).toEqual([
      { name: 'x.mp3', label: 'Chapter One', length: '327' },
    ]);
  });
});

describe('formatDuration', () => {
  it('passes through an existing clock string', () => {
    expect(formatDuration('04:07')).toBe('04:07');
    expect(formatDuration('3:21')).toBe('03:21');
    expect(formatDuration('1:02:03')).toBe('1:02:03');
  });
  it('formats bare seconds to mm:ss or h:mm:ss, to the nearest second', () => {
    expect(formatDuration('327')).toBe('05:27');
    expect(formatDuration('59')).toBe('00:59');
    expect(formatDuration('3661')).toBe('1:01:01');
    expect(formatDuration('327.52')).toBe('05:28');
  });
  it('prints both of archive.org\'s forms of one recording alike', () => {
    // A real archive.org LP, track 1: the FLAC says 246.86, the MP3 made from it says 04:07.
    expect(formatDuration('246.86')).toBe('04:07');
    expect(formatDuration('246.86')).toBe(formatDuration('04:07'));
    expect(clockRounded(246.86)).toBe('04:07');
    expect(clockRounded(Number.NaN)).toBe('');
  });
  it('returns empty for missing or unusable values', () => {
    expect(formatDuration(undefined)).toBe('');
    expect(formatDuration('')).toBe('');
    expect(formatDuration('nope')).toBe('');
  });
});

describe('pickPlaylistTracks', () => {
  it('lists the MP3 of each recording, leaving out a recording that has none', () => {
    const files: AudioSource[] = [
      { name: '01.flac', source: 'original', title: 'One', track: '1' },
      { name: '01.mp3', source: 'derivative', original: '01.flac', length: '01:00' },
      { name: '02.flac', source: 'original', title: 'Two', track: '2' },
    ];
    expect(pickPlaylistTracks(files)).toEqual([{ name: '01.mp3', label: 'One', length: '01:00' }]);
  });

  it('lists the playable tracks when the item has no MP3 at all', () => {
    const files: AudioSource[] = [
      { name: '02.wav', source: 'original' },
      { name: '01.wav', source: 'original' },
      { name: 'cover.jpg', source: 'original' },
    ];
    expect(pickPlaylistTracks(files).map((t) => t.name)).toEqual(['01.wav', '02.wav']);
  });
});

describe('lengthSeconds', () => {
  it('reads clock strings and bare seconds, and says -1 for nothing usable', () => {
    expect(lengthSeconds('04:07')).toBe(247);
    expect(lengthSeconds('1:02:03')).toBe(3723);
    expect(lengthSeconds('246.86')).toBe(247);
    expect(lengthSeconds(undefined)).toBe(-1);
    expect(lengthSeconds('')).toBe(-1);
    expect(lengthSeconds('n/a')).toBe(-1);
  });
});

describe('buildM3u', () => {
  it('writes an extended M3U: a header, then a length-and-title line and an address per track', () => {
    expect(
      buildM3u([
        { label: 'First', length: '04:07', url: 'https://dl.example/download/x/A01%20First.mp3' },
        { label: 'No length', url: 'https://dl.example/download/x/b.mp3' },
      ]),
    ).toBe(
      '#EXTM3U\n' +
        '#EXTINF:247,First\nhttps://dl.example/download/x/A01%20First.mp3\n' +
        '#EXTINF:-1,No length\nhttps://dl.example/download/x/b.mp3\n',
    );
  });

  it('never lets a title start a new line', () => {
    const out = buildM3u([{ label: 'A\nhttp://evil.example/x.mp3', url: 'https://dl.example/a.mp3' }]);
    expect(out.split('\n')).toEqual(['#EXTM3U', '#EXTINF:-1,A http://evil.example/x.mp3', 'https://dl.example/a.mp3', '']);
  });
});

describe('an item holding several albums in several forms', () => {
  const files = [
    { name: 'B album/01_one.mp3', source: 'original', title: 'One', track: '1', length: '100.2' },
    { name: 'B album/02_two.mp3', source: 'original', title: 'Two', track: '2', length: '61' },
    { name: 'A album/01_intro.mp3', source: 'original', title: 'Intro', track: '1', length: '136.25' },
    { name: 'A album/02_song.mp3', source: 'original', title: 'Song', track: '2', length: '209.23' },
    { name: 'A album/FLAC_versions/Artist - 01 Intro.flac', source: 'original', title: 'Intro', track: '1' },
    { name: 'B album/stems/bass_1.wav', source: 'original', track: '01', length: '35.41' },
  ];

  it('lists the MP3s only, album by album, as archive.org does', () => {
    expect(pickAudioTracks(files, 'smaller', true).map((t) => [t.name, t.label])).toEqual([
      ['A album/01_intro.mp3', 'Intro'],
      ['A album/02_song.mp3', 'Song'],
      ['B album/01_one.mp3', 'One'],
      ['B album/02_two.mp3', 'Two'],
    ]);
  });

  it('names tracks after their files when asked to', () => {
    expect(pickAudioTracks(files, 'smaller', true, 'file').map((t) => t.label)).toEqual([
      '01 intro',
      '02 song',
      '01 one',
      '02 two',
    ]);
  });

  it('lists every upload when originals are preferred, and when there is no MP3', () => {
    expect(pickAudioTracks(files, 'original', true)).toHaveLength(6);
    expect(pickAudioTracks(files)).toHaveLength(6);
    const noMp3 = files.filter((f) => !f.name.endsWith('.mp3'));
    expect(pickAudioTracks(noMp3, 'smaller', true).map((t) => t.name)).toEqual([
      'A album/FLAC_versions/Artist - 01 Intro.flac',
      'B album/stems/bass_1.wav',
    ]);
  });
});

// Cut from archive.org's own file list for `booster-diskmag-hun`: uploads as FLAC + tracker
// modules + MIDI, an MP3 made from each FLAC and from each MIDI file, one MP3 that was uploaded.
describe('an item as archive.org describes it (booster-diskmag-hun)', () => {
  const files: AudioSource[] = [
    { name: 'B1_1.S3M', source: 'original', format: 'Unknown' },
    { name: 'B1_1.flac', source: 'original', format: '24bit Flac', length: '230.5', title: 'Last Summer', artist: 'JUMP / AUTOPSY', track: '01' },
    { name: 'B1_1.mp3', source: 'original', format: 'VBR MP3', length: '230.53', track: '01' },
    { name: 'B1_1.opus', source: 'original', format: 'Opus' },
    { name: 'B1_1.png', source: 'derivative', format: 'PNG', original: 'B1_1.flac' },
    { name: 'B1_1_spectrogram.png', source: 'derivative', format: 'Spectrogram', original: 'B1_1.flac' },
    { name: 'B2_1.flac', source: 'original', format: '24bit Flac', length: '154.96', title: 'Echo Dance', artist: 'Hartmann Tom, Epton Gwedik', track: '02' },
    { name: 'B2_1.mp3', source: 'derivative', format: 'VBR MP3', original: 'B2_1.flac', length: '02:35', title: 'Echo Dance', artist: 'Hartmann Tom, Epton Gwedik' },
    { name: 'B2_1.opus', source: 'original', format: 'Opus' },
    { name: 'B2_1.png', source: 'derivative', format: 'PNG', original: 'B2_1.flac' },
    { name: 'B2_1_spectrogram.png', source: 'derivative', format: 'Spectrogram', original: 'B2_1.flac' },
    { name: 'B7_1.flac', source: 'original', format: '24bit Flac', length: '183.69', artist: 'Spender: X-Dreams', track: '09' },
    { name: 'B7_1.mp3', source: 'derivative', format: 'VBR MP3', original: 'B7_1.flac', length: '03:04', artist: 'Spender: X-Dreams' },
    { name: 'B7_1.png', source: 'derivative', format: 'PNG', original: 'B7_1.flac' },
    { name: 'midimanualusingOpenMPT/B1_1.mid', source: 'original', format: 'MIDI' },
    { name: 'midimanualusingOpenMPT/B1_1.mp3', source: 'derivative', format: 'VBR MP3', original: 'midimanualusingOpenMPT/B1_1.mid', length: '03:51' },
    { name: 'midimanualusingOpenMPT/B1_1_spectrogram.png', source: 'derivative', format: 'Spectrogram', original: 'midimanualusingOpenMPT/B1_1.mp3' },
    { name: 'midimanualusingOpenMPT/B2_1.mid', source: 'original', format: 'MIDI' },
    { name: 'midimanualusingOpenMPT/B2_1.mp3', source: 'derivative', format: 'VBR MP3', original: 'midimanualusingOpenMPT/B2_1.mid', length: '02:21' },
  ];
  const tracks = pickAudioTracks(files, 'smaller', true);

  it('lists the MP3s made from the MIDI files after the others, as archive.org does', () => {
    expect(tracks.map((t) => t.name)).toEqual([
      'B1_1.mp3',
      'B2_1.mp3',
      'B7_1.mp3',
      'midimanualusingOpenMPT/B1_1.mp3',
      'midimanualusingOpenMPT/B2_1.mp3',
    ]);
    expect(tracks.map((t) => t.length)).toEqual(['230.53', '02:35', '03:04', '03:51', '02:21']);
  });

  it('names a track by its title and gives the performer beside it', () => {
    // The uploaded MP3 is a recording of its own and states no title: the FLAC's is not borrowed.
    expect(tracks.map((t) => [t.label, t.artist])).toEqual([
      ['B1 1', undefined],
      ['Echo Dance', 'Hartmann Tom, Epton Gwedik'],
      ['B7 1', 'Spender: X-Dreams'],
      ['B1 1', undefined],
      ['B2 1', undefined],
    ]);
  });

  it('leaves the performer out of a list named after its files', () => {
    expect(pickAudioTracks(files, 'smaller', true, 'file').map((t) => t.artist)).toEqual([
      undefined, undefined, undefined, undefined, undefined,
    ]);
  });

  it('gives each track the waveform picture made for it, never a spectrogram', () => {
    expect(tracks.map((t) => t.waveform)).toEqual(['B1_1.png', 'B2_1.png', 'B7_1.png', undefined, undefined]);
  });

  it('finds the waveform by name when the files carry no lineage', () => {
    const bare = files.map(({ original: _o, ...f }) => f);
    expect(pickAudioTracks(bare, 'smaller', true).slice(0, 3).map((t) => t.waveform)).toEqual([
      'B1_1.png', 'B2_1.png', 'B7_1.png',
    ]);
  });

  it('does not take an uploaded picture named like a track for its waveform', () => {
    const own: AudioSource[] = [
      { name: 'song.mp3', source: 'original' },
      { name: 'song.png', source: 'original', format: 'PNG' },
    ];
    expect(pickAudioTracks(own)[0]!.waveform).toBeUndefined();
  });
});

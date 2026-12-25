import { describe, expect, it } from 'vitest';
import {
  audioItemPlaysAsVideo,
  isPlayableVideo,
  isVideoFile,
  pickVideoTracks,
  resolveVideoTracks,
  selectVideoTrack,
  videoClock,
  videoMimeType,
  type VideoFile,
} from './video';

/** The file list of the item the theater was modelled on, as OUR /metadata reports it (no
 *  `original`, no `length`). */
const XYZ: VideoFile[] = [
  { name: 'XYZ 500 dienų [aB3dE5fG7hJ].webm', source: 'original', format: 'WebM' },
  { name: 'XYZ 500 dienų [aB3dE5fG7hJ].mp4', source: 'derivative', format: 'h.264' },
  { name: 'xyz500hd--aB3dE5fG7hJ.mp4', source: 'original', format: 'MPEG4' },
  { name: 'xyz500hd--aB3dE5fG7hJ.ia.mp4', source: 'derivative', format: 'h.264 IA' },
  { name: 'xyz500vhs--kL9mN2pQ4rS.mp4', source: 'original', format: 'MPEG4' },
  { name: 'xyz500vhs--kL9mN2pQ4rS.ia.mp4', source: 'derivative', format: 'h.264 IA' },
  { name: 'xyz500vhs.webm', source: 'original', format: 'WebM' },
  { name: 'xyz500vhs.mp4', source: 'derivative', format: 'h.264' },
  {
    name: 'xyz-500-dienu.thumbs/XYZ 500 dienų [aB3dE5fG7hJ]_000031.jpg',
    source: 'derivative',
    format: 'Thumbnail',
  },
  {
    name: 'xyz-500-dienu.thumbs/XYZ 500 dienų [aB3dE5fG7hJ]_000001.jpg',
    source: 'derivative',
    format: 'Thumbnail',
  },
  {
    name: 'xyz-500-dienu.thumbs/xyz500hd--aB3dE5fG7hJ_000001.jpg',
    source: 'derivative',
    format: 'Thumbnail',
  },
  {
    name: 'xyz-500-dienu.thumbs/xyz500vhs_000001.jpg',
    source: 'derivative',
    format: 'Thumbnail',
  },
  { name: '__ia_thumb.jpg', source: 'derivative', format: 'Item Tile' },
  { name: 'xyz-500-dienu_meta.xml', source: 'derivative', format: 'Metadata' },
];

describe('isVideoFile / isPlayableVideo / videoMimeType', () => {
  it('knows video files, and which of them a browser may play', () => {
    expect(isVideoFile('a.MP4')).toBe(true);
    expect(isVideoFile('dir/a.avi')).toBe(true);
    expect(isVideoFile('a.mp3')).toBe(false);
    expect(isVideoFile('README')).toBe(false);
    expect(isPlayableVideo('a.webm')).toBe(true);
    expect(isPlayableVideo('a.mkv')).toBe(true);
    expect(isPlayableVideo('a.avi')).toBe(false);
  });
  it('announces a type only where a browser accepts it', () => {
    expect(videoMimeType('a.mp4')).toBe('video/mp4');
    expect(videoMimeType('a.m4v')).toBe('video/mp4');
    expect(videoMimeType('a.webm')).toBe('video/webm');
    expect(videoMimeType('a.ogv')).toBe('video/ogg');
    expect(videoMimeType('a.mkv')).toBeUndefined();
    expect(videoMimeType('a.mov')).toBeUndefined();
  });
});

describe('pickVideoTracks', () => {
  it('lists one row per original video, never the re-encoded copies', () => {
    const tracks = pickVideoTracks(XYZ);
    expect(tracks.map((t) => t.name)).toEqual([
      'XYZ 500 dienų [aB3dE5fG7hJ].webm',
      'xyz500hd--aB3dE5fG7hJ.mp4',
      'xyz500vhs--kL9mN2pQ4rS.mp4',
      'xyz500vhs.webm',
    ]);
    expect(tracks.map((t) => t.label)).toEqual([
      'XYZ 500 dienų [aB3dE5fG7hJ]',
      'xyz500hd--aB3dE5fG7hJ',
      'xyz500vhs--kL9mN2pQ4rS',
      'xyz500vhs',
    ]);
  });

  it('offers the H.264 copy first and the original after it', () => {
    const tracks = pickVideoTracks(XYZ);
    expect(tracks[0]!.sources).toEqual([
      { name: 'XYZ 500 dienų [aB3dE5fG7hJ].mp4', type: 'video/mp4' },
      { name: 'XYZ 500 dienų [aB3dE5fG7hJ].webm', type: 'video/webm' },
    ]);
    expect(tracks[1]!.sources).toEqual([
      { name: 'xyz500hd--aB3dE5fG7hJ.ia.mp4', type: 'video/mp4' },
      { name: 'xyz500hd--aB3dE5fG7hJ.mp4', type: 'video/mp4' },
    ]);
    // `xyz500vhs.mp4` belongs to `xyz500vhs.webm`, not to `xyz500vhs--kL9mN2pQ4rS.mp4`.
    expect(tracks[2]!.sources.map((s) => s.name)).toEqual([
      'xyz500vhs--kL9mN2pQ4rS.ia.mp4',
      'xyz500vhs--kL9mN2pQ4rS.mp4',
    ]);
    expect(tracks[3]!.sources.map((s) => s.name)).toEqual(['xyz500vhs.mp4', 'xyz500vhs.webm']);
  });

  it('ranks h.264 before h.264 IA before other copies, with the original last', () => {
    const tracks = pickVideoTracks([
      { name: 'a.mkv', source: 'original' },
      { name: 'a.ogv', source: 'derivative', original: 'a.mkv' },
      { name: 'a.webm', source: 'derivative', original: 'a.mkv' },
      { name: 'a.ia.mp4', source: 'derivative', format: 'h.264 IA', original: 'a.mkv' },
      { name: 'a.mp4', source: 'derivative', format: 'h.264', original: 'a.mkv' },
    ]);
    expect(tracks).toHaveLength(1);
    expect(tracks[0]!.sources).toEqual([
      { name: 'a.mp4', type: 'video/mp4' },
      { name: 'a.ia.mp4', type: 'video/mp4' },
      { name: 'a.webm', type: 'video/webm' },
      { name: 'a.ogv', type: 'video/ogg' },
      { name: 'a.mkv' },
    ]);
  });

  it('follows the `original` field over the name when the list carries one', () => {
    const tracks = pickVideoTracks([
      { name: 'talk.avi', source: 'original' },
      { name: 'other.webm', source: 'original' },
      { name: 'other.mp4', source: 'derivative', format: 'h.264', original: 'talk.avi' },
    ]);
    expect(tracks.map((t) => [t.name, t.sources.map((s) => s.name)])).toEqual([
      ['other.webm', ['other.webm']],
      ['talk.avi', ['other.mp4']],
    ]);
  });

  it('plays an original the browser cannot through its copy, and drops one with no copy', () => {
    const tracks = pickVideoTracks([
      { name: 'film.avi', source: 'original' },
      { name: 'film.mp4', source: 'derivative', format: 'h.264' },
      { name: 'raw.mpg', source: 'original' },
    ]);
    expect(tracks).toEqual([
      { name: 'film.avi', label: 'film', sources: [{ name: 'film.mp4', type: 'video/mp4' }] },
    ]);
  });

  it('two originals with the same name are one video: one row, every file offered', () => {
    const tracks = pickVideoTracks([
      { name: 'x.webm', source: 'original' },
      { name: 'x.mp4', source: 'original' },
      { name: 'x.ia.mp4', source: 'derivative', format: 'h.264 IA' },
    ]);
    expect(tracks).toHaveLength(1);
    expect(tracks[0]!.name).toBe('x.mp4');
    expect(tracks[0]!.sources.map((s) => s.name).sort()).toEqual(['x.ia.mp4', 'x.mp4', 'x.webm']);
  });

  it('gives a copy whose original is missing a row of its own', () => {
    const tracks = pickVideoTracks([
      { name: 'only.mp4', source: 'derivative', format: 'h.264' },
      { name: 'only.ia.mp4', source: 'derivative', format: 'h.264 IA' },
      { name: 'cover.jpg', source: 'original' },
    ]);
    expect(tracks.map((t) => [t.name, t.sources.map((s) => s.name)])).toEqual([
      ['only.mp4', ['only.ia.mp4', 'only.mp4']],
    ]);
  });

  it('pairs copies only within the same folder', () => {
    const tracks = pickVideoTracks([
      { name: 'a/clip.webm', source: 'original' },
      { name: 'b/clip.mp4', source: 'derivative', format: 'h.264' },
    ]);
    expect(tracks.map((t) => t.name)).toEqual(['a/clip.webm', 'b/clip.mp4']);
  });

  it('picks the first still frame of each video as its poster, else the item tile', () => {
    const tracks = pickVideoTracks(XYZ);
    expect(tracks.map((t) => t.poster)).toEqual([
      'xyz-500-dienu.thumbs/XYZ 500 dienų [aB3dE5fG7hJ]_000001.jpg',
      'xyz-500-dienu.thumbs/xyz500hd--aB3dE5fG7hJ_000001.jpg',
      '__ia_thumb.jpg', // no frames were taken of this one
      'xyz-500-dienu.thumbs/xyz500vhs_000001.jpg',
    ]);
  });

  it('matches a still frame by its `original` field, and leaves the poster out when there is none', () => {
    const tracks = pickVideoTracks([
      { name: 'a.mp4', source: 'original' },
      { name: 'b.mp4', source: 'original' },
      { name: 'i.thumbs/zzz_000002.jpg', source: 'derivative', original: 'b.mp4' },
      { name: 'stills/a_000001.jpg', source: 'original' }, // not a `.thumbs` folder
    ]);
    expect(tracks[0]!.poster).toBeUndefined();
    expect(tracks[1]!.poster).toBe('i.thumbs/zzz_000002.jpg');
  });

  it('orders by track number when present, else by name as archive.org does (character order)', () => {
    expect(
      pickVideoTracks([
        { name: 'part10.mp4', source: 'original' },
        { name: 'Part2.mp4', source: 'original' },
        { name: 'part1.mp4', source: 'original' },
      ]).map((t) => t.name),
    ).toEqual(['Part2.mp4', 'part1.mp4', 'part10.mp4']);
    expect(
      pickVideoTracks([
        { name: 'a.mp4', source: 'original', track: '2' },
        { name: 'b.mp4', source: 'original', track: '1/2' },
      ]).map((t) => t.name),
    ).toEqual(['b.mp4', 'a.mp4']);
  });

  it('labels with the file title when present and passes a known length through', () => {
    const tracks = pickVideoTracks([
      { name: 'x.webm', source: 'original', title: 'Opening night' },
      { name: 'x.mp4', source: 'derivative', format: 'h.264', length: '205.4' },
    ]);
    expect(tracks[0]).toMatchObject({ label: 'Opening night', length: '205.4' });
  });

  it('returns nothing for an item without video', () => {
    expect(pickVideoTracks([{ name: 'a.mp3', source: 'original' }])).toEqual([]);
    expect(pickVideoTracks([])).toEqual([]);
  });
});

describe('selectVideoTrack', () => {
  const tracks = pickVideoTracks(XYZ);
  it('opens the row that is the named file', () => {
    expect(selectVideoTrack(tracks, 'xyz500vhs.webm')).toBe(3);
    expect(selectVideoTrack(tracks, '/xyz500hd--aB3dE5fG7hJ.mp4')).toBe(1);
  });
  it('opens the row that plays a named copy, or shows a named still frame', () => {
    expect(selectVideoTrack(tracks, 'xyz500vhs.mp4')).toBe(3);
    expect(selectVideoTrack(tracks, 'xyz500vhs--kL9mN2pQ4rS.ia.mp4')).toBe(2);
    expect(selectVideoTrack(tracks, 'xyz-500-dienu.thumbs/xyz500hd--aB3dE5fG7hJ_000001.jpg')).toBe(1);
  });
  it('opens the first row for anything else', () => {
    expect(selectVideoTrack(tracks, undefined)).toBe(0);
    expect(selectVideoTrack(tracks, '')).toBe(0);
    expect(selectVideoTrack(tracks, 'no-such-file.mp4')).toBe(0);
    expect(selectVideoTrack(tracks, '__ia_thumb.jpg')).toBe(0);
    expect(selectVideoTrack(tracks, ['xyz500vhs.webm', 'x'])).toBe(0);
    expect(selectVideoTrack([], 'a.mp4')).toBe(0);
  });
});

describe('resolveVideoTracks', () => {
  it('turns every file name into an address and keeps the rest', () => {
    const resolved = resolveVideoTracks(
      pickVideoTracks([
        { name: 'x.webm', source: 'original', length: '12' },
        { name: 'x.mp4', source: 'derivative', format: 'h.264' },
        { name: 'i.thumbs/x_000001.jpg', source: 'derivative' },
        { name: 'y.mkv', source: 'original' },
      ]),
      (name) => `https://dl.example/${encodeURIComponent(name)}?token=t`,
    );
    expect(resolved).toEqual([
      {
        name: 'x.webm',
        label: 'x',
        length: '12',
        sources: [
          { src: 'https://dl.example/x.mp4?token=t', type: 'video/mp4' },
          { src: 'https://dl.example/x.webm?token=t', type: 'video/webm' },
        ],
        poster: 'https://dl.example/i.thumbs%2Fx_000001.jpg?token=t',
      },
      { name: 'y.mkv', label: 'y', sources: [{ src: 'https://dl.example/y.mkv?token=t' }] },
    ]);
  });
});

describe('videoClock', () => {
  it('prints seconds as a zero-padded clock', () => {
    expect(videoClock('205')).toBe('03:25');
    expect(videoClock('205.4')).toBe('03:25');
    expect(videoClock(59.6)).toBe('01:00');
    expect(videoClock(3661)).toBe('1:01:01');
  });
  it('pads an existing clock string the same way', () => {
    expect(videoClock('3:25')).toBe('03:25');
    expect(videoClock('03:25')).toBe('03:25');
    expect(videoClock('1:02:03')).toBe('1:02:03');
  });
  it('returns empty for missing or unusable values', () => {
    expect(videoClock(undefined)).toBe('');
    expect(videoClock('')).toBe('');
    expect(videoClock('nope')).toBe('');
    expect(videoClock(Number.NaN)).toBe('');
    expect(videoClock(Number.POSITIVE_INFINITY)).toBe('');
    expect(videoClock(-1)).toBe('');
  });
});

describe('the same video in two formats', () => {
  it('is one row, with both files offered and the still from its own folder as poster', () => {
    const tracks = pickVideoTracks([
      { name: 'bitcoin_201612/bitcoin.mp4', source: 'original', format: 'MPEG4', length: '268.45' },
      { name: 'bitcoin_201612/bitcoin.ogv', source: 'original', format: 'Ogg Video', length: '268.45' },
      { name: 'bitcoin_201612/bitcoin_201612.thumbs/bitcoin_000001.jpg', source: 'original', format: 'Thumbnail' },
      { name: 'casiomod/casio.ogv', source: 'original', format: 'Ogg Video' },
      { name: 'casiomod/casio.mp4', source: 'original', format: 'MPEG4' },
    ]);
    expect(tracks.map((t) => t.name)).toEqual(['bitcoin_201612/bitcoin.mp4', 'casiomod/casio.mp4']);
    expect(tracks[0]!.sources.map((x) => x.name).sort()).toEqual(['bitcoin_201612/bitcoin.mp4', 'bitcoin_201612/bitcoin.ogv']);
    expect(tracks[0]!.poster).toBe('bitcoin_201612/bitcoin_201612.thumbs/bitcoin_000001.jpg');
    expect(tracks[0]!.length).toBe('268.45');
  });
});

describe('the order of the list', () => {
  it('is archive.org\'s: digits, capitals, small letters, emoji last', () => {
    const names = ['🎄 Ziemassvētki.mp4', 'Baltcom 19.mp4', 'BALTCOM 2009.mp4', '2012.gada.mp4', '2009.gada.mp4'];
    const tracks = pickVideoTracks(names.map((name) => ({ name, source: 'original' })));
    expect(tracks.map((t) => t.name)).toEqual(['2009.gada.mp4', '2012.gada.mp4', 'BALTCOM 2009.mp4', 'Baltcom 19.mp4', '🎄 Ziemassvētki.mp4']);
  });
});


describe('audioItemPlaysAsVideo', () => {
  it('goes by what the item mostly holds', () => {
    expect(audioItemPlaysAsVideo(3, 437)).toBe(true);
    expect(audioItemPlaysAsVideo(0, 1)).toBe(true);
    expect(audioItemPlaysAsVideo(12, 1)).toBe(false);
    expect(audioItemPlaysAsVideo(2, 2)).toBe(false);
    expect(audioItemPlaysAsVideo(5, 0)).toBe(false);
    expect(audioItemPlaysAsVideo(0, 0)).toBe(false);
  });
});

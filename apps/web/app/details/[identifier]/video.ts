/**
 * Pure helpers for the video-item theater (player + playlist), the video twin of ./audio.ts.
 *
 * archive.org lists ONE row per video the uploader gave, not one per file: the re-encoded copies it
 * makes (`X.mp4` from `X.webm`, `X.ia.mp4` from `X.mp4`) and the still frames it takes
 * (`{item}.thumbs/X_000001.jpg`) belong to that row. This module rebuilds that grouping from the
 * item's flat file list:
 *
 *  - a row per ORIGINAL video (or, when a copy's original is not in the list, a row for the copy);
 *  - each row's playable files in the order the browser should try them — the widely playable
 *    H.264 MP4 copies first, the uploader's own file last — so `<source>` selection does the rest;
 *  - each row's poster: its first still frame, else the item's own tile (`__ia_thumb.jpg`).
 *
 * A copy is tied to its original by the `original` field when the list carries one (archive.org's
 * metadata does; ours does not yet), otherwise by name. No URLs here: the page adds them with
 * `downloadUrl`, so this stays pure and testable.
 */
import { archiveOrder, prettifyLabel } from './audio';

/** The file fields the theater needs (a structural subset of lib/api `ItemFileEntry`). */
export interface VideoFile {
  name: string;
  source?: string;
  format?: string;
  length?: string;
  title?: string;
  track?: string | number;
  /** archive.org: the file this one was made from. Optional — matched by name when absent. */
  original?: string;
}

/** One file the browser may be offered for a row. */
export interface VideoTrackSource {
  /** Full item-relative file path. */
  name: string;
  /** MIME type for the `<source type>` hint; absent when a hint would make browsers skip the file. */
  type?: string;
}

/** One playlist row. */
export interface VideoTrack {
  /** The row's own file (the original, or a copy whose original is not listed). Key + deep link. */
  name: string;
  /** Display label: the file's `title`, else a prettified filename. */
  label: string;
  /** Raw `length` (of the row's file, else of a copy) for the duration readout. */
  length?: string;
  /** Playable files, best candidate first. Never empty. */
  sources: VideoTrackSource[];
  /** Item-relative path of the poster image, when the item has one for this row. */
  poster?: string;
}

/** Every extension we treat as "a video file" when grouping (playable in a browser or not). */
const VIDEO_EXTS = new Set([
  'mp4',
  'm4v',
  'webm',
  'ogv',
  'mkv',
  'mov',
  'avi',
  'mpg',
  'mpeg',
  'mpe',
  'wmv',
  'flv',
  '3gp',
  'divx',
  'vob',
  'mts',
  'm2ts',
  'asf',
  'rm',
  'rmvb',
]);

/**
 * Extensions a browser may be able to play, with the `<source type>` to announce. `mkv` and `mov`
 * get NO type: browsers refuse `video/x-matroska` / `video/quicktime` outright, yet often play the
 * file when left to sniff it.
 */
const PLAYABLE: Record<string, string | undefined> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mkv: undefined,
  mov: undefined,
};

const THUMB_EXTS = new Set(['jpg', 'jpeg', 'png']);

/** The item's own tile image (engine- or archive.org-made), used when a row has no still frame. */
const ITEM_TILE = '__ia_thumb.jpg';

function leafOf(name: string): string {
  return name.split('/').pop() ?? name;
}

/** Lowercased extension of a file path's leaf, or '' when it has none. */
function extOf(name: string): string {
  const base = leafOf(name);
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

/** A path with its last extension removed (`dir/a.b.mp4` → `dir/a.b`). */
function stemOf(name: string): string {
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  return dot > slash + 1 ? name.slice(0, dot) : name;
}

export function isVideoFile(name: string): boolean {
  return VIDEO_EXTS.has(extOf(name));
}

/** Whether a browser may play this file directly. */
export function isPlayableVideo(name: string): boolean {
  return extOf(name) in PLAYABLE;
}

/** The `<source type>` to announce for a file, or undefined to let the browser work it out. */
export function videoMimeType(name: string): string | undefined {
  return PLAYABLE[extOf(name)];
}

/** Leading integer of a `track` value (`"1"`, `"1/30"`, `3` → 1,1,3), else +Infinity. */
function trackNum(track: string | number | undefined): number {
  if (track === undefined || track === null) return Number.POSITIVE_INFINITY;
  const m = /^\d+/.exec(String(track).trim());
  return m ? Number(m[0]) : Number.POSITIVE_INFINITY;
}

/**
 * How early a file is offered to the browser (lower = sooner). The H.264 MP4 copies come first
 * because every browser plays them; the uploader's own file comes after the copies; files that only
 * some browsers play (mkv, mov) come last.
 */
function sourceRank(file: VideoFile, isRowFile: boolean): number {
  const ext = extOf(file.name);
  const sniffed = PLAYABLE[ext] === undefined;
  if (isRowFile) return sniffed ? 8 : 5;
  if (sniffed) return 7;
  if (ext === 'mp4' || ext === 'm4v') {
    const format = (file.format ?? '').trim().toLowerCase();
    if (format === 'h.264') return 0;
    if (format === 'h.264 ia') return 1;
    return 2;
  }
  if (ext === 'webm') return 3;
  return 4;
}

/**
 * The row a copy belongs to, by name: `X.mp4` ← `X.webm`, `X.ia.mp4` ← `X.mp4`. When several rows
 * share the stem, the one with the copy's own extension wins (archive.org makes `X.ia.mp4` from
 * `X.mp4`, not from a sibling `X.webm`).
 */
function ownerByName(copy: VideoFile, rows: VideoFile[]): VideoFile | undefined {
  const stem = stemOf(copy.name);
  const stems = [stem];
  if (stem.toLowerCase().endsWith('.ia')) stems.push(stem.slice(0, -3));
  const ext = extOf(copy.name);
  for (const s of stems) {
    const matches = rows.filter((r) => r.name !== copy.name && stemOf(r.name) === s);
    if (matches.length > 0) return matches.find((r) => extOf(r.name) === ext) ?? matches[0];
  }
  return undefined;
}

/** `{anything}.thumbs/{base}_{NNNNNN}.jpg` → its base and frame number; null for any other file. */
function parseThumb(name: string): { base: string; n: number } | null {
  const parts = name.split('/');
  if (parts.length < 2) return null;
  if (!parts.slice(0, -1).some((dir) => dir.toLowerCase().endsWith('.thumbs'))) return null;
  const leaf = parts[parts.length - 1]!;
  if (!THUMB_EXTS.has(extOf(leaf))) return null;
  const m = /^(.*)_(\d+)\.[^.]+$/.exec(leaf);
  return m ? { base: m[1]!, n: Number(m[2]) } : null;
}

/**
 * The same video uploaded in two formats (`talk.mp4` and `talk.ogv` side by side, both the
 * uploader's own files) is ONE video: archive.org lists it once. Keep the most widely playable one
 * as the row and treat the others as its copies, so they become alternative files, not rows.
 */
function oneRowPerVideo(videos: VideoFile[]): VideoFile[] {
  const prefer = (f: VideoFile) => {
    const ext = extOf(f.name);
    return ext === 'mp4' || ext === 'm4v' ? 0 : ext === 'webm' ? 1 : ext in PLAYABLE ? 2 : 3;
  };
  const keep = new Map<string, VideoFile>();
  for (const f of videos) {
    if (f.source !== 'original') continue;
    const stem = stemOf(f.name);
    const have = keep.get(stem);
    if (!have || prefer(f) < prefer(have)) keep.set(stem, f);
  }
  return videos.map((f) => {
    if (f.source !== 'original') return f;
    const row = keep.get(stemOf(f.name))!;
    return row === f ? f : { ...f, source: 'derivative', original: row.name };
  });
}

/**
 * Build the playlist from an item's files: one row per original video, each with its playable
 * files (best first) and its poster. Rows with nothing a browser can play are left out. Ordered by
 * track number when present, then by name (natural order, as archive.org lists them).
 */
export function pickVideoTracks(files: VideoFile[]): VideoTrack[] {
  const videos = oneRowPerVideo(files.filter((f) => isVideoFile(f.name)));
  const byName = new Map(videos.map((f) => [f.name, f]));

  // Rows: the originals. Copies join a row below; a copy with no row becomes one itself.
  const rows = videos.filter((f) => f.source === 'original');
  const copies = new Map<string, VideoFile[]>(rows.map((r) => [r.name, []]));
  const loose: VideoFile[] = [];
  for (const f of videos) {
    if (f.source === 'original') continue;
    const named = f.original ? byName.get(f.original) : undefined;
    const owner =
      named && named.name !== f.name && copies.has(named.name) ? named : ownerByName(f, rows);
    if (owner) copies.get(owner.name)!.push(f);
    else loose.push(f);
  }
  // Copies without an original still pair up among themselves (`X.ia.mp4` under `X.mp4`).
  const isIaCopy = (f: VideoFile) => stemOf(f.name).toLowerCase().endsWith('.ia');
  const looseBases = loose.filter((f) => !isIaCopy(f));
  const looseRows: VideoFile[] = [...looseBases];
  for (const f of looseBases) copies.set(f.name, []);
  for (const f of loose) {
    if (!isIaCopy(f)) continue;
    const owner = ownerByName(f, looseBases);
    if (owner) {
      copies.get(owner.name)!.push(f);
    } else {
      looseRows.push(f);
      copies.set(f.name, []);
    }
  }

  // Posters: each row's lowest-numbered still frame; the item tile as the shared fallback.
  const tile = files.find((f) => f.name === ITEM_TILE)?.name;
  const thumbs = files
    .map((f) => ({ file: f, thumb: parseThumb(f.name) }))
    .filter((t): t is { file: VideoFile; thumb: { base: string; n: number } } => t.thumb !== null)
    .sort((a, b) => a.thumb.n - b.thumb.n || a.file.name.localeCompare(b.file.name));
  const posterFor = (row: VideoFile): string | undefined => {
    const leaf = leafOf(row.name);
    const stem = leafOf(stemOf(row.name));
    const named = thumbs.find((t) => t.file.original === row.name);
    if (named) return named.file.name;
    const byBase = thumbs.find(
      (t) => !t.file.original && (t.thumb.base === stem || t.thumb.base === leaf),
    );
    return byBase?.file.name ?? tile;
  };

  return [...rows, ...looseRows]
    .sort((a, b) => {
      const ta = trackNum(a.track);
      const tb = trackNum(b.track);
      if (ta !== tb) return ta - tb;
      return archiveOrder(a.name, b.name);
    })
    .flatMap((row) => {
      const mine = copies.get(row.name) ?? [];
      const sources = [row, ...mine]
        .filter((f) => isPlayableVideo(f.name))
        .map((f) => ({ f, rank: sourceRank(f, f === row) }))
        .sort((a, b) => a.rank - b.rank || a.f.name.localeCompare(b.f.name))
        .map(({ f }) => {
          const type = videoMimeType(f.name);
          return type ? { name: f.name, type } : { name: f.name };
        });
      if (sources.length === 0) return [];
      const track: VideoTrack = {
        name: row.name,
        label: (row.title ?? '').trim() || prettifyLabel(row.name),
        sources,
      };
      const length = [row, ...mine].map((f) => (f.length ?? '').trim()).find(Boolean);
      if (length) track.length = length;
      const poster = posterFor(row);
      if (poster) track.poster = poster;
      return [track];
    });
}

/**
 * Whether an item filed as audio is shown with the video player instead.
 *
 * What an item is filed as is its uploader's choice and is sometimes wrong: a collection of several
 * hundred television clips filed as audio because it also holds three MP3s. archive.org shows such
 * an item's videos, so it is decided by what the item mostly holds: more videos than sound
 * recordings means the video player. An item of music with one video among it stays an album.
 */
export function audioItemPlaysAsVideo(audioTracks: number, videoTracks: number): boolean {
  return videoTracks > 0 && videoTracks > audioTracks;
}

/**
 * Which row a link to a specific file opens: the row that IS that file, else the row that plays it
 * (a link to `X.ia.mp4` selects the `X.mp4` row), else the row it is the poster of. Anything else —
 * no file asked for, or one the viewer cannot see — opens the first row.
 */
export function selectVideoTrack(tracks: VideoTrack[], file: unknown): number {
  // `unknown`: a query value may arrive missing, or as a list when the parameter is repeated.
  const wanted = typeof file === 'string' ? file.replace(/^\/+/, '') : '';
  if (!wanted) return 0;
  const own = tracks.findIndex((t) => t.name === wanted);
  if (own >= 0) return own;
  const played = tracks.findIndex((t) => t.sources.some((s) => s.name === wanted));
  if (played >= 0) return played;
  // The item tile is every row's fallback poster, so it singles none of them out.
  const poster =
    wanted === ITEM_TILE ? -1 : tracks.findIndex((t) => t.poster === wanted);
  return poster >= 0 ? poster : 0;
}

/** A playlist row with every file name turned into an address, ready for the player. */
export interface ResolvedVideoTrack {
  /** Item-relative name of the row's file: the row's key and its deep-link value. */
  name: string;
  label: string;
  length?: string;
  /** Addresses the browser may play, best candidate first. */
  sources: { src: string; type?: string }[];
  /** Address of the still shown before playback, when the item has one. */
  poster?: string;
}

/**
 * Turn file names into addresses with the page's own resolver (download origin + any signed token),
 * so the client component receives plain data and never needs the server's URL helpers.
 */
export function resolveVideoTracks(
  tracks: VideoTrack[],
  urlOf: (name: string) => string,
): ResolvedVideoTrack[] {
  return tracks.map((t) => {
    const out: ResolvedVideoTrack = {
      name: t.name,
      label: t.label,
      sources: t.sources.map((s) =>
        s.type ? { src: urlOf(s.name), type: s.type } : { src: urlOf(s.name) },
      ),
    };
    if (t.length) out.length = t.length;
    if (t.poster) out.poster = urlOf(t.poster);
    return out;
  });
}

/**
 * A duration for the playlist, always as a zero-padded clock (`03:25`, `1:02:03`) the way
 * archive.org prints it: from seconds (a number, or the bare-seconds string `/metadata` may carry)
 * or from an existing clock string. '' when there is nothing usable to show.
 */
export function videoClock(length: string | number | undefined): string {
  if (length === undefined || length === null) return '';
  let seconds: number;
  if (typeof length === 'number') {
    seconds = length;
  } else {
    const raw = length.trim();
    if (!raw) return '';
    const parts = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(raw);
    seconds = parts
      ? Number(parts[1] ?? 0) * 3600 + Number(parts[2]) * 60 + Number(parts[3])
      : Number(raw);
  }
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

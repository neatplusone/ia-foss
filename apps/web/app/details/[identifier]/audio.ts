/**
 * Pure helpers for the audio-item playlist player.
 *
 * archive.org presents an `audio` item as a player with a track list, not a lone `<audio>` tag.
 * Tracks are built straight from the item's files: filter to audio by extension, fold every
 * recording's copies (the uploaded FLAC/WAV and the MP3 made from it) into ONE track, pick which
 * copy plays (archive.org plays the MP3; see `AudioPreference`), order by track number when
 * present (else by name), and label each with its `title` when present, otherwise a prettified
 * filename.
 */

/** Audio file extensions we can play with a native `<audio>` element. */
const AUDIO_EXTS = new Set([
  'mp3',
  'm4a',
  'm4b',
  'ogg',
  'oga',
  'opus',
  'flac',
  'wav',
  'aac',
  'wma',
]);

/** The file fields the playlist needs (a structural subset of lib/api `ItemFileEntry`). */
/**
 * archive.org's file order: plain character-code order, as in its file listing. Digits come before
 * capitals, capitals before small letters, and symbols such as emoji last ("2009 …", "BALTCOM …",
 * "Baltcom …", "🎄 …"). Compared by code point so emoji sort as one character.
 */
export function archiveOrder(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

export interface AudioSource {
  name: string;
  source?: string;
  format?: string;
  length?: string;
  title?: string;
  track?: string | number;
  /** For a made copy with recorded lineage: the file it was made from (archive.org's `original`). */
  original?: string;
  /** Who performs the track, as its file states it (archive.org's `artist`, else `creator`). */
  artist?: string;
  creator?: string;
}

/**
 * Which copy of a recording plays when an item holds several: `smaller` = the MP3 made from the
 * upload when there is one (what archive.org's player does: a FLAC album is 100-220 MB a track),
 * `original` = the uploaded file itself.
 */
export type AudioPreference = 'smaller' | 'original';

/** One ordered, labelled track (no URL — the page adds `src` via `downloadUrl`, keeping this pure). */
export interface PlaylistTrack {
  /** Full item-relative file path (key + download source). */
  name: string;
  /** Display label: the file's `title`, else a prettified filename. */
  label: string;
  /** Raw `length` passed through for an optional duration readout. */
  length?: string;
  /** Who performs it, when a file of the recording says so; shown after the label. */
  artist?: string;
  /** The picture of the track's waveform archive.org made for its player's progress bar. */
  waveform?: string;
}

/** Lowercased extension of a file path's leaf, or '' when it has none. */
function extOf(name: string): string {
  const base = name.split('/').pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

export function isAudioFile(name: string): boolean {
  return AUDIO_EXTS.has(extOf(name));
}

/** Turn a filename into a readable label: leaf, extension stripped, underscores → spaces. */
export function prettifyLabel(name: string): string {
  const base = name.split('/').pop() ?? name;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const spaced = stem.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  return spaced || base;
}

/** Leading integer of a `track` value (`"1"`, `"1/30"`, `3` → 1,1,3), else +Infinity. */
function trackNum(track: string | number | undefined): number {
  if (track === undefined || track === null) return Number.POSITIVE_INFINITY;
  const m = /^\d+/.exec(String(track).trim());
  return m ? Number(m[0]) : Number.POSITIVE_INFINITY;
}

/** A path without its extension (`A01 Song.flac` → `A01 Song`). */
function stemOf(name: string): string {
  const ext = extOf(name);
  return ext ? name.slice(0, name.length - ext.length - 1) : name;
}

/** The stem a made copy is matched on when it has no recorded lineage: copies made on this archive
 *  sit in `derivatives/`, archive.org's sit beside the upload. */
function matchStem(name: string): string {
  return stemOf(name).replace(/^derivatives\//, '');
}

function isMp3(f: AudioSource): boolean {
  return extOf(f.name) === 'mp3';
}

/** The MP3 archive.org's player would take: its "VBR MP3", else an uploaded MP3, else any other. */
function mp3Rank(f: AudioSource): number {
  if (/vbr\s*mp3/i.test(f.format ?? '')) return 0;
  return f.source === 'original' ? 1 : 2;
}

/** One recording: the uploaded file (when the item has it) and the copies made from it. */
interface Recording {
  lead?: AudioSource;
  copies: AudioSource[];
  /** No sound upload leads it, but its copies name the upload they were made from (a MIDI file). */
  sourced?: boolean;
}

/**
 * Fold the audio files into recordings. An uploaded (`original`) file leads its own recording; a
 * made copy joins the upload its `original` field names (followed through a copy of a copy), else
 * the upload with the same path and stem, else the other copies sharing its stem.
 *
 * `allNames` is every file of the item: an MP3 archive.org made from an upload that is not itself a
 * sound file we play (`tune.mid` → `tune.mp3`) is a recording of its own, as in archive.org's player.
 */
function groupRecordings(audio: AudioSource[], allNames: Set<string>): Recording[] {
  const byName = new Map(audio.map((f) => [f.name, f]));
  const recordings = new Map<string, Recording>();
  const leadByStem = new Map<string, AudioSource>();
  for (const f of audio) {
    if (f.source !== 'original') continue;
    recordings.set(`o:${f.name}`, { lead: f, copies: [] });
    const stem = matchStem(f.name);
    // Two uploads with one stem (`a.flac` + `a.wav`): a copy without lineage goes with the first.
    if (!leadByStem.has(stem)) leadByStem.set(stem, f);
  }
  for (const f of audio) {
    if (f.source === 'original') continue;
    let from: AudioSource | undefined = f;
    for (let hop = 0; hop < 4 && from && from.source !== 'original'; hop += 1) {
      from = from.original ? byName.get(from.original) : undefined;
    }
    const lead = from?.source === 'original' ? from : leadByStem.get(matchStem(f.name));
    // Made from a file the item holds that is not one of its sound files.
    const madeFrom = !lead && f.original && !byName.has(f.original) && allNames.has(f.original) ? f.original : undefined;
    const key = lead ? `o:${lead.name}` : madeFrom ? `x:${madeFrom}` : `s:${matchStem(f.name)}`;
    const rec = recordings.get(key);
    if (rec) rec.copies.push(f);
    else recordings.set(key, { copies: [f], sourced: madeFrom !== undefined || undefined });
  }
  const all = [...recordings.values()];
  // Copies of something that is not one of the item's uploads (a sample, a leftover) only make
  // tracks when the item has no uploaded audio at all.
  const led = all.filter((r) => r.lead || r.sourced);
  return led.length > 0 ? led : all;
}

/**
 * The waveform picture of a recording, by name. archive.org draws one `{track}.png` per uploaded
 * sound file (format "PNG", `original` naming the upload) next to the `{track}_spectrogram.png` it
 * calls "Spectrogram". Found by that lineage, else by the name alone, so an item brought over
 * before lineage was kept still gets its waveforms.
 */
function waveformOf(members: AudioSource[], pictures: AudioSource[]): string | undefined {
  const names = new Set(members.map((f) => f.name));
  const byLineage = pictures.find((p) => p.original !== undefined && names.has(p.original));
  if (byLineage) return byLineage.name;
  for (const f of members) {
    const beside = `${stemOf(f.name)}.png`;
    if (pictures.some((p) => p.name === beside)) return beside;
  }
  return undefined;
}

/** The file of a recording that plays, by preference. */
function playedFile(rec: Recording, prefer: AudioPreference): AudioSource {
  const members = rec.lead ? [rec.lead, ...rec.copies] : rec.copies;
  const mp3 = members
    .filter(isMp3)
    .sort((a, b) => mp3Rank(a) - mp3Rank(b) || archiveOrder(a.name, b.name))[0];
  if (prefer === 'original' && rec.lead) return rec.lead;
  return mp3 ?? rec.lead ?? [...rec.copies].sort((a, b) => archiveOrder(a.name, b.name))[0]!;
}

/**
 * Build the ordered playlist from an item's files: ONE track per recording, however many copies
 * of it the item holds. With `smaller` (the default, as on archive.org) the track plays the MP3
 * copy when there is one, else the uploaded file; with `original` the uploaded file. The title,
 * track number and length come from whichever copy states them (archive.org puts `title` on the
 * uploaded FLAC and `length: "04:07"` on the MP3). Sorted by track number, then by name.
 */
export function pickAudioTracks(
  files: AudioSource[],
  prefer: AudioPreference = 'smaller',
  /** The item came from archive.org: list what its player lists there (see below). */
  asOnArchiveOrg = false,
  /** What a track is called: the title its file states (archive.org), or the file's own name. */
  names: 'title' | 'file' = 'title',
): PlaylistTrack[] {
  const audio = files.filter((f) => isAudioFile(f.name));
  const allNames = new Set(files.map((f) => f.name));
  // Waveform candidates: made PNGs that are not spectrograms.
  const pictures = files.filter(
    (f) =>
      extOf(f.name) === 'png' &&
      f.source !== 'original' &&
      !/spectrogram/i.test(f.format ?? '') &&
      !/_spectrogram\.png$/i.test(f.name),
  );
  const folderOf = (name: string) => (name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '');
  const picked = groupRecordings(audio, allNames)
    .map((rec) => {
      const played = playedFile(rec, prefer);
      // What the played file says first, then the upload, then the other copies.
      const members = [played, ...(rec.lead ? [rec.lead] : []), ...rec.copies];
      const title = members.map((f) => (f.title ?? '').trim()).find(Boolean);
      const length = members.map((f) => (f.length ?? '').trim()).find(Boolean);
      const artist = members.map((f) => (f.artist ?? f.creator ?? '').trim()).find(Boolean);
      const waveform = waveformOf(rec.lead ? [rec.lead, ...members] : members, pictures);
      const track = Math.min(...members.map((f) => trackNum(f.track)));
      // Ordered and named after the upload, so the list reads the same whichever copy plays.
      const sortName = (rec.lead ?? played).name;
      return { played, title, length, artist, waveform, track, sortName };
    })
    // An item can hold several albums, each in its own folder with its own track 1: folder first,
    // then the track number, then the name.
    .sort(
      (a, b) =>
        archiveOrder(folderOf(a.sortName), folderOf(b.sortName)) ||
        (a.track !== b.track ? a.track - b.track : archiveOrder(a.sortName, b.sortName)),
    );
  // archive.org's player lists the MP3s and nothing else: an item that also holds the same music
  // as WAV and FLAC, and loose sound files besides, would otherwise list everything several times.
  // Only for an item brought over from there (an upload made here has no MP3 made for it, so its
  // WAVs must stay listed), only when playing the smaller copies, and only when it has MP3s.
  const mp3Only = asOnArchiveOrg && prefer === 'smaller' ? picked.filter((t) => isMp3(t.played)) : [];
  return (mp3Only.length > 0 ? mp3Only : picked)
    .map((t) => ({
      name: t.played.name,
      label: (names === 'title' && t.title) || prettifyLabel(t.sortName),
      length: t.length,
      // The performer goes with the stated title; a list named after its files stays just that.
      artist: names === 'title' ? t.artist : undefined,
      waveform: t.waveform,
    }));
}

/**
 * The tracks of the item's MP3 playlist (archive.org's "VBR M3U"): the MP3 of each recording, in
 * track order. An item without any MP3 lists the playable tracks it has.
 */
export function pickPlaylistTracks(files: AudioSource[]): PlaylistTrack[] {
  const tracks = pickAudioTracks(files, 'smaller');
  const mp3 = tracks.filter((t) => extOf(t.name) === 'mp3');
  return mp3.length > 0 ? mp3 : tracks;
}

/** Whole seconds of a `length` (`"04:07"`, `"1:02:03"`, `"246.86"`), or -1 when it states none. */
export function lengthSeconds(length: string | undefined): number {
  const raw = (length ?? '').trim();
  if (!raw) return -1;
  if (/^\d{1,3}(:\d{2}){1,2}$/.test(raw)) {
    return raw.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : -1;
}

/**
 * The playlist file itself: extended M3U, one `#EXTINF:<seconds>,<title>` line and one absolute
 * address per track. `-1` is the format's own "length unknown".
 */
export function buildM3u(tracks: { label: string; length?: string; url: string }[]): string {
  const lines = ['#EXTM3U'];
  for (const t of tracks) {
    const title = t.label.replace(/[\r\n]+/g, ' ').trim();
    lines.push(`#EXTINF:${lengthSeconds(t.length)},${title}`, t.url.replace(/[\r\n]/g, ''));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * A track's duration as archive.org's track list prints it: zero-padded `mm:ss` (or `h:mm:ss`),
 * rounded to the NEAREST second. archive.org's own files show the rule: the same recording is
 * `length: "246.86"` on the uploaded FLAC and `length: "04:07"` on the MP3 made from it.
 */
export function clockRounded(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * Format a `length` for display. archive.org stores it either as a clock string (`04:07`,
 * `1:02:03`) or as bare seconds (`246.86`); both print the same way (see clockRounded). Returns ''
 * when there is nothing usable to show.
 */
export function formatDuration(length: string | undefined): string {
  if (!length) return '';
  const raw = length.trim();
  if (!raw) return '';
  if (/^\d{1,2}(:\d{2}){1,2}$/.test(raw)) {
    const parts = raw.split(':');
    // `4:07` → `04:07`; an hours figure keeps its own width (`1:02:03`).
    if (parts.length === 2) parts[0] = parts[0]!.padStart(2, '0');
    return parts.join(':');
  }
  return clockRounded(Number(raw));
}

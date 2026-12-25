/** Chooses an inline preview for an item's files — archive.org's item pages render the media
 *  in place (image/audio/video/pdf), not just a file list. The image/audio/video bytes come from
 *  the download origin; `Content-Disposition: attachment` there does NOT block subresource loads
 *  (<img>/<audio>/<video>), only top-level navigations, so these render fine.
 *
 *  PDFs are different: the attachment header makes a `<iframe src=downloadUrl>` DOWNLOAD rather than
 *  render (D29). So a `pdf` preview is served by the in-browser document viewer (PdfViewer), which
 *  fetches the bytes SAME-ORIGIN from the `/serve/{id}/{file}` proxy (route handler) and renders them
 *  with pdf.js — the D29 download boundary stays intact (the proxy only ever serves inline `.pdf`
 *  bytes, under `nosniff` + a strict CSP). This is the archive.org BookReader-equivalent reader. */

export type PreviewKind = 'image' | 'audio' | 'video' | 'pdf';

export interface ItemFile {
  name: string;
  format?: string;
  size?: string;
}

export interface Preview {
  kind: PreviewKind;
  file: ItemFile;
}

const EXT_KIND: Record<string, PreviewKind> = {
  jpg: 'image',
  jpeg: 'image',
  png: 'image',
  gif: 'image',
  webp: 'image',
  svg: 'image',
  mp3: 'audio',
  ogg: 'audio',
  oga: 'audio',
  wav: 'audio',
  flac: 'audio',
  m4a: 'audio',
  mp4: 'video',
  webm: 'video',
  ogv: 'video',
  mkv: 'video',
  pdf: 'pdf',
};

function extOf(name: string): string {
  const base = name.split('/').pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * The first file that both renders inline and matches the item's mediatype — so an `image`
 * item previews an image, `audio` an audio file, `movies` a video. A `.pdf` file is previewable
 * regardless of mediatype (typically a `texts` item): it is picked as a `pdf` preview only AFTER
 * the mediatype-driven media, so an image/audio/movies item still previews its own media first and
 * a texts/data item (no mediatype match) falls through to its PDF. Returns null when nothing fits.
 */
export function pickPreview(
  mediatype: string | undefined,
  files: ItemFile[] | undefined,
): Preview | null {
  if (!files) return null;
  const want: PreviewKind | null =
    mediatype === 'image'
      ? 'image'
      : mediatype === 'audio'
        ? 'audio'
        : mediatype === 'movies'
          ? 'video'
          : null;
  if (want) {
    for (const file of files) {
      if (EXT_KIND[extOf(file.name)] === want) return { kind: want, file };
    }
  }
  // PDF fallback — any item with a `.pdf` file gets the in-browser document viewer (served via the
  // same-origin /serve proxy, not the attachment-forced download origin). Kept last so it never
  // pre-empts a mediatype-appropriate image/audio/video preview.
  const pdf = pickPdf(files);
  if (pdf) return { kind: 'pdf', file: pdf };
  // Image fallback — archive.org shows an item's own pictures (screenshots, box art, scans) in the
  // theater carousel whatever its mediatype (e.g. a `software` item with screenshots). Audio and
  // movies are excluded: an audio item uses its image as the player's cover art, and neither should
  // ever be reduced to a picture when its media file is merely in a format we can't play inline.
  if (mediatype !== 'audio' && mediatype !== 'movies') {
    const image = pickImages(files)[0];
    if (image) return { kind: 'image', file: image };
  }
  return null;
}

/** archive.org's searchable copy of a scanned book: `{name}_text.pdf`, made from `{name}.pdf`. */
const TEXT_COPY = /_text\.pdf$/i;

function isMadeCopy(file: ItemFile): boolean {
  return (file as { source?: string }).source === 'derivative' || TEXT_COPY.test(file.name);
}

/**
 * The PDF the reader shows. An item brought over from archive.org holds the PDF someone uploaded
 * AND a much smaller searchable copy made from it, whose pictures are squeezed hard (about a sixth
 * of the size): opened in the reader, its pages are a blur. So the uploaded one is shown, and the
 * copy is used only when it is all there is.
 */
export function pickPdf<T extends ItemFile>(files: T[] | undefined): T | null {
  const pdfs = (files ?? []).filter((f) => EXT_KIND[extOf(f.name)] === 'pdf');
  return pdfs.find((f) => !isMadeCopy(f)) ?? pdfs[0] ?? null;
}

/**
 * The searchable copy that goes with the PDF being shown (`book.pdf` → `book_text.pdf`), when the
 * item has one. The reader shows the sharp pages of the first and takes the words (for selecting
 * and for searching inside) from the second.
 */
export function pickPdfText<T extends ItemFile>(files: T[] | undefined, shown: ItemFile): T | null {
  if (TEXT_COPY.test(shown.name) || !/\.pdf$/i.test(shown.name)) return null;
  const want = shown.name.replace(/\.pdf$/i, '_text.pdf').toLowerCase();
  return (files ?? []).find((f) => f.name.toLowerCase() === want) ?? null;
}

export interface ReaderDownload<T extends ItemFile> {
  file: T;
  label: string;
  note: string;
}

/**
 * What the book reader's own Download panel offers: the book as a file, in the forms the item has
 * (archive.org's "Get PDF" / "Get ePub"), not every file of the item. The full list stays in the
 * download box beside the page.
 */
export function readerDownloads<T extends ItemFile>(files: T[] | undefined, shown: T): ReaderDownload<T>[] {
  const out: ReaderDownload<T>[] = [
    { file: shown, label: 'PDF', note: 'The pages at full quality.' },
  ];
  const text = pickPdfText(files, shown);
  if (text) out.push({ file: text, label: 'PDF with text', note: 'Smaller, with words you can search and select.' });
  const stem = shown.name.replace(/(_text)?\.pdf$/i, '').toLowerCase();
  const epubs = (files ?? []).filter((f) => /\.epub$/i.test(f.name));
  const epub = epubs.find((f) => f.name.toLowerCase() === `${stem}.epub`) ?? epubs[0];
  if (epub) out.push({ file: epub, label: 'EPUB', note: 'Smaller in size, but may contain errors.' });
  return out;
}

/** Smaller than this, a picture inside an item with other pictures is taken for an icon. */
const ICON_BYTES = 4096;

/**
 * Every image file an item can show in the theater carousel, in file order. Engine-generated
 * derivatives (`__ia_thumb.jpg` and friends) are skipped — they are downscaled copies of a picture
 * that is already in the list, not content of their own.
 */
export function pickImages<T extends ItemFile>(files: T[] | undefined): T[] {
  if (!files) return [];
  // File-name order (natural: `2.png` before `10.png`), as archive.org's carousel shows them — the
  // engine lists files in storage order, which is not meaningful to a reader.
  const images = files.filter((f) => {
    const leaf = f.name.split('/').pop() ?? f.name;
    return EXT_KIND[extOf(f.name)] === 'image' && !leaf.startsWith('__ia_');
  });
  // Smaller copies made from a picture (archive.org's `X_thumb.jpg`, stills under `.thumbs/`) are
  // not pictures of their own: with them the carousel showed every image twice. They are shown only
  // when the item has no picture that someone actually uploaded.
  const own = images.filter(
    (f) => (f as { source?: string }).source !== 'derivative' && !/(^|\/)[^/]*\.thumbs\//i.test(f.name),
  );
  // Icons of a saved web page (a 148-byte `blank.gif`, a folder symbol) are not pictures anyone
  // comes to look at. Left out when the item has real pictures; a file of unknown size stays.
  const pictures = (own.length > 0 ? own : images);
  const real = pictures.filter((f) => {
    const size = Number((f as { size?: string | number | null }).size);
    return !(size > 0 && size < ICON_BYTES);
  });
  return (real.length > 0 ? real : pictures)
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }));
}

/**
 * The pictures an audio item shows beside its player: its covers, never the working pictures
 * archive.org makes of each track (the waveform for the progress bar, the spectrogram). Without
 * this an album with no cover showed two charts per track as its art. `waveforms` is the set
 * `waveformPictures` (details/download-options) finds.
 */
export function pickAudioCovers<T extends ItemFile>(files: T[] | undefined, waveforms: Set<T>): T[] {
  if (!files) return [];
  return pickImages(
    files.filter(
      (f) =>
        !waveforms.has(f) &&
        !/spectrogram/i.test(f.format ?? '') &&
        !/_spectrogram\.png$/i.test(f.name),
    ),
  );
}

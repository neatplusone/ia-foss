'use client';

import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  Maximize,
  Minimize,
  Square,
  BookOpen,
  LayoutGrid,
  MoveHorizontal,
  List,
  Search,
  Download,
  SlidersHorizontal,
  RotateCcw,
  MoreHorizontal,
  X,
} from 'lucide-react';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import { parseReaderAddress, readerAddress } from '../../lib/reader-address';
import { fitJoins, imageJoins, type Joins } from './pdf-joins';

/**
 * A lean, jQuery-free in-browser document reader for PDF items — the IA-FOSS equivalent of
 * archive.org's BookReader PDF plugin, built on the SAME engine (pdf.js / `pdfjs-dist`) and styled
 * with our own dark-theater tokens. It renders inside the full-bleed details theater.
 *
 * Loading model (mirrors WebampPlayer): `pdfjs-dist` is ~browser-only and large, so it is
 * DYNAMICALLY imported inside an effect — it never touches the server bundle and is only fetched
 * when a viewer actually opens a PDF item. The bytes come SAME-ORIGIN from `src` (the `/serve/{id}/
 * {file}` proxy), because the real download origin forces `Content-Disposition: attachment` (D29) and
 * would download rather than render. The `files` prop, by contrast, carries REAL download-origin
 * URLs (the server already resolved + attachment-stamped them) — the Downloads panel links straight
 * to those and deliberately does NOT route them through /serve (that proxy is render-only).
 *
 * Worker (Next 16 / Turbopack): `GlobalWorkerOptions.workerSrc` is set to `/pdf.worker.min.mjs`, a
 * copy of `pdfjs-dist/build/pdf.worker.min.mjs` placed in `apps/web/public/` (the pinned 4.10.38
 * build — same version as the API, so worker↔API never skew). This is the deterministic choice:
 * it avoids depending on Turbopack's `new URL(<pkg>, import.meta.url)` asset
 * resolution, which cannot be verified without a browser. NOT verified in a browser here.
 *
 * Layout (archive.org BookReader parity): the control toolbar lives at the BOTTOM; a thin vertical
 * ICON MENU on the left opens tool panels (table of contents, search-inside, thumbnails, downloads,
 * visual adjustments); the page stage is a near-black "theater" with the page(s) floating centered;
 * two-page spreads sit flush at a shadowed spine so they read like an open book; and paging forward/
 * back animates a hand-rolled CSS 3D page TURN (no external flip library — those are stale and not
 * React-19-safe). All existing capabilities are preserved: zoom/fit, one-/two-page, lazy thumbnails,
 * fullscreen, ←/→ keys, go-to-page, and the scrubber.
 */

const MIN_SCALE = 0.25;
const MAX_SCALE = 5;
const ZOOM_STEP = 1.25;
/** Horizontal padding inside the scroll stage (both sides) used when fitting to width. */
const STAGE_PAD = 24;
/** Gap between the two pages in a two-page spread (single-page mode uses the full width). */
const SPREAD_GAP = 16;

/**
 * Two-page (open-book) pairing — archive.org BookReader's recto/verso model, de-jQuery'd. Odd pages
 * are right-hand pages (recto), even pages left-hand (verso), so the book opens on {blank | p1} and a
 * trailing even page shows as {pLast | blank}. `spreadLeft(p)` returns the EVEN left-hand page of the
 * spread that contains page `p` — 0 means the cover's blank verso. The right-hand page is spreadLeft+1
 * (which may exceed numPages ⇒ a blank trailing recto). This keeps the flip face maths (L, L+1, L+2,
 * L+3) unchanged; blank faces just render empty.
 */
function spreadLeft(p: number): number {
  return p % 2 === 1 ? p - 1 : p; // 1→0 (cover), 2→2, 3→2, 4→4, 5→4, …
}
/** Thumbnail render width (CSS px); the rail canvases render at this width. */
const THUMB_WIDTH = 108;
/** Page-turn duration (ms). Must match `--pdf-flip-ms` in globals.css so JS fallbacks line up. */
const FLIP_MS = 560;
/** Lone-last-page recentre slide (ms). Passed to CSS as `--pdf-lone-ms`, so the two can't drift. */
const LONE_SLIDE_MS = 340;
/** Search-inside caps: total hits, and per-page hits, so a pathological doc can't run away. */
const SEARCH_MAX_HITS = 200;
const SEARCH_MAX_PER_PAGE = 20;

type Status = 'loading' | 'ready' | 'error';
type Panel = 'toc' | 'search' | 'thumbs' | 'downloads' | 'adjust' | null;

/** A download-origin file for the Downloads panel (structurally the page's `DownloadFile`). */
export interface PdfFile {
  name: string;
  format?: string;
  /** What the file is, in a word or two ("PDF", "EPUB"); shown in place of the file name. */
  label?: string;
  /** One line on what this form is good for. */
  note?: string;
  /** Real download-origin URL (attachment), precomputed server-side — NOT a /serve URL. */
  href: string;
  /** Human-readable size (e.g. `108K`), or '' when unknown. */
  sizeLabel: string;
}

/** A pdf.js outline (table-of-contents) node — the subset we render + resolve. */
interface OutlineNode {
  title: string;
  dest: string | unknown[] | null;
  items: OutlineNode[];
}

/** Which faces/slots a page-turn is animating, and where it lands. */
type FlipPhase = 'prep' | 'run' | 'settle';
interface FlipState {
  dir: 'next' | 'prev';
  /** The left page of the spread we are turning FROM (so face maths is unambiguous). */
  from: number;
  /** The page we commit to once the turn finishes. */
  to: number;
  phase: FlipPhase;
  /** True when "next" on the last page turns over to the first. */
  wrap?: boolean;
}

function clampScale(s: number): number {
  if (!Number.isFinite(s) || s <= 0) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

/**
 * The pages shown for the current view, plus the two-up layout flags. Cover-offset (BookReader
 * recto/verso): the spread's LEFT leaf is spreadLeft(page) — even, or 0 ⇒ the cover's blank verso —
 * and the RIGHT leaf is the next odd page. A TRAILING LONE page (an even last page with no facing
 * recto) is still rendered as a {page | blank} spread, so the page-turn lands it on the left at the
 * spine exactly as a normal turn would; it is then CENTRED by a CSS slide of its page slot
 * (data-lone-centered + --lone-shift) once the turn overlay drops — not by a layout swap, which would
 * jump. A turn back out of it first slides the page back to the spine, then turns the leaf. The
 * cover (blank verso on the LEFT) keeps page 1 offset on the right, matching archive.org.
 */
function spreadLayout(
  page: number,
  numPages: number,
  spread: 1 | 2,
): { twoUp: boolean; lone: 'cover' | 'tail' | null; shown: number[] } {
  const twoUp = spread === 2 && numPages > 1;
  const L = spreadLeft(page);
  // A spread with one blank side: the cover {blank|1} or a trailing even last page {N|blank}. Both
  // are slid to the centre of the stage once at rest (a deliberate departure from archive.org for the
  // cover — the first page mirrors the last).
  const lone: 'cover' | 'tail' | null = !twoUp ? null : L === 0 ? 'cover' : L + 1 > numPages ? 'tail' : null;
  const shown = twoUp ? [L, L + 1] : [page];
  return { twoUp, lone, shown };
}

/**
 * Fit the page to the viewport (CONTAIN): in fit mode the scale is the SMALLER of the width fit and
 * the height fit, so the WHOLE open book is visible with no vertical scrolling — archive.org's 2up
 * default. Outside fit mode the user's manual zoom scale is used verbatim. One scale drives both the
 * canvases and the text layer, so they can never drift apart on mixed-size pages.
 */
function fitScale(
  baseW: number,
  baseH: number,
  perPage: number,
  stageHeight: number,
  fitWidth: boolean,
  scale: number,
): number {
  if (!fitWidth) return scale;
  const sw = perPage > 0 ? perPage / baseW : scale;
  const sh = stageHeight > 0 ? stageHeight / baseH : sw;
  return clampScale(Math.min(sw, sh));
}

/**
 * Render ONE pdf page into ONE canvas at a given CSS scale — the shared helper the page-turn uses
 * for its leaf faces and the destination pages underneath the leaf. It mirrors the main render
 * path's DPR handling so a flip face is pixel-identical to the live page. `fill` controls sizing:
 * `false` sizes the canvas to its intrinsic CSS px (so it defines its slot's box); `true` stretches
 * it to 100% (so a leaf face exactly overlays the slot it floats on). Security-neutral: it only
 * paints already-fetched same-origin PDF bytes to a canvas — no DOM/HTML is ever constructed.
 */
async function renderFace(
  doc: PDFDocumentProxy,
  pageNo: number,
  canvas: HTMLCanvasElement | null,
  cssScale: number,
  dpr: number,
  fill = false,
  tasks?: RenderTask[],
): Promise<void> {
  if (!canvas) return;
  if (pageNo < 1 || pageNo > doc.numPages) {
    // No such page (a boundary / odd-tail leaf or under-face). CLEAR the canvas rather than returning —
    // otherwise the previous turn's image stays painted and bleeds through as a ghost page. Draw
    // nothing (transparent → the dark stage shows as a blank page), but SIZE the face to a real page
    // so the spread stays full-width THROUGH the turn: without this the overlay collapses to one page
    // mid-flip and the layout snaps when it settles (the "rigid becoming two-page" cover turn). Page 1
    // is the size reference (book pages are uniform).
    canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    canvas.height = 0;
    canvas.dataset.blank = 'true';
    if (fill) {
      canvas.style.width = '100%';
      canvas.style.height = '100%';
    } else {
      try {
        const refPage = await doc.getPage(1);
        if (!canvas.isConnected) return; // torn down while loading the size reference — see above
        const rvp = refPage.getViewport({ scale: cssScale });
        canvas.style.width = `${Math.floor(rvp.width)}px`;
        canvas.style.height = `${Math.floor(rvp.height)}px`;
      } catch {
        /* no reference page available — leave the face collapsed */
      }
    }
    return;
  }
  const page = await doc.getPage(pageNo);
  // The turn may have been torn down while this page loaded (a jump/spread-toggle/watchdog set flip to
  // null, unmounting the overlay — turns always pass through null, so a superseded prep's face canvas
  // is now detached). Don't paint a stale face into a node a newer turn may have reused.
  if (!canvas.isConnected) return;
  const viewport = page.getViewport({ scale: cssScale });
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  // Drawn off screen and put in place in one step (see drawPageOffscreen): the face never shows a
  // cleared or half-drawn page. The RenderTask is exposed so a torn-down flip can HARD-cancel it.
  const drawn = await drawPageOffscreen(page, viewport, dpr, tasks);
  if (!drawn || !canvas.isConnected) return;
  delete canvas.dataset.blank;
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  if (fill) {
    canvas.style.width = '100%';
    canvas.style.height = '100%';
  } else {
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
  }
  putDrawn(ctx, drawn, canvas);
}

/** The most pixels one page is drawn with before it is scaled to the screen (about 16 megapixels). */
const MAX_DRAW_PIXELS = 16_000_000;

/** Put a finished off-screen drawing into the canvas on show, scaled to fit it, and let it go. */
function putDrawn(ctx: CanvasRenderingContext2D, drawn: DrawnPage, canvas: HTMLCanvasElement): void {
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const [x, y, w, h] = drawn.page;
  ctx.drawImage(drawn.canvas, x, y, w, h, 0, 0, canvas.width, canvas.height);
  dropDrawn(drawn);
}

function dropDrawn(drawn: DrawnPage): void {
  drawn.canvas.width = 0;
  drawn.canvas.height = 0;
}

/** A finished off-screen drawing, and where on it the page lies (x, y, width, height). */
interface DrawnPage {
  canvas: HTMLCanvasElement;
  page: [number, number, number, number];
}

/** Where each page's pictures meet (measured at scale 1), worked out once per page. */
const pageJoins = new WeakMap<PDFPageProxy, Promise<Joins>>();

function joinsOf(page: PDFPageProxy): Promise<Joins> {
  let known = pageJoins.get(page);
  if (!known) {
    known = (async () => {
      try {
        const [{ OPS }, list] = await Promise.all([import('pdfjs-dist'), page.getOperatorList()]);
        return imageJoins(list.fnArray, list.argsArray, OPS, page.getViewport({ scale: 1 }).transform);
      } catch {
        return { x: [], y: [] }; // not knowable: the page is drawn as it always was
      }
    })();
    pageJoins.set(page, known);
  }
  return known;
}

/**
 * Draw a page on a canvas that is NOT on screen and hand it back finished.
 *
 * Sizing a canvas empties it, and pdf.js then fills it white before drawing the page a piece at a
 * time. Done on the canvas the reader is showing, that is a frame or more of an empty box and then a
 * white one where the page was: a flash on the dark stage at every turn, zoom or resize. So the page
 * is drawn here first, and the visible canvas gets it whole, in one step, when it is complete; until
 * then it keeps showing what it showed. Throws, as pdf.js does, when the drawing is cancelled.
 */
async function drawPageOffscreen(
  page: PDFPageProxy,
  viewport: ReturnType<PDFPageProxy['getViewport']>,
  dpr: number,
  tasks?: RenderTask[],
  /** Draw finer than the screen (the page that stays on show); a turning leaf does not need it. */
  finer = false,
): Promise<DrawnPage | null> {
  // Drawn finer than the screen and scaled down when put in place, which keeps small print clean.
  // Bounded, so a large page on a dense screen does not ask for an enormous picture.
  const want = finer ? Math.max(dpr, Math.min(dpr * 2, 3)) : dpr;
  const most = Math.sqrt(MAX_DRAW_PIXELS / Math.max(1, viewport.width * viewport.height));
  const fine = Math.max(dpr, Math.min(want, most));
  // A page made of several pictures laid edge to edge shows a thin light line where two meet
  // unless that edge falls exactly on a pixel boundary (see pdf-joins). So the drawing is sized,
  // and nudged by under a pixel, to put every such edge on one, across and down separately.
  const joins = await joinsOf(page);
  const k = viewport.scale;
  const across = fitJoins(joins.x.map((v) => v * k), fine, Math.max(fine, most));
  const down = fitJoins(joins.y.map((v) => v * k), fine, Math.max(fine, most));
  const off = document.createElement('canvas');
  off.width = Math.ceil(viewport.width * across.scale + across.shift);
  off.height = Math.ceil(viewport.height * down.scale + down.shift);
  const ctx = off.getContext('2d');
  if (!ctx) return null;
  const task = page.render({
    canvasContext: ctx,
    viewport,
    transform: [across.scale, 0, 0, down.scale, across.shift, down.shift],
  });
  tasks?.push(task);
  const drawn: DrawnPage = {
    canvas: off,
    page: [across.shift, down.shift, viewport.width * across.scale, viewport.height * down.scale],
  };
  try {
    await task.promise;
  } catch (err) {
    dropDrawn(drawn);
    throw err; // cancelled, or the page could not be drawn: the caller decides what that means
  }
  return drawn;
}

// --- In-page search highlighting (ported from pdf.js web/pdf_viewer.mjs `TextHighlighter`) -------
// We re-use the SAME engine's match-mapping + span-splitting technique rather than hand-rolling it,
// so highlights land on exactly the right glyphs. We keep a leaner substring matcher (no regex /
// diacritic folding), but the offset→span mapping and the DOM splitting mirror pdf.js 1:1.

/**
 * One match expressed as begin/end (text-div index, char-offset) pairs — the exact shape pdf.js
 * `TextHighlighter._convertMatches` (pdf_viewer.mjs) produces. `divIdx` indexes into the TextLayer's
 * `textDivs` / `textContentItemsStr` arrays; `offset` is a char offset WITHIN that item's string.
 */
/**
 * Case-insensitive indexOf that returns an index valid in the ORIGINAL `hay`. `toLowerCase()` changes
 * the length of a handful of code points (e.g. Turkish İ → "i̇"), which would shift every offset after
 * it and mis-place a highlight. When either side isn't length-preserving under folding, fall back to a
 * case-SENSITIVE match so an offset is never wrong — at worst a rare case variant is missed, never
 * mis-highlighted. A matched run is therefore always exactly `needle.length` chars in the original.
 */
function ciIndexOf(hay: string, needle: string, from = 0): number {
  const hl = hay.toLowerCase();
  const nl = needle.toLowerCase();
  if (hl.length === hay.length && nl.length === needle.length) return hl.indexOf(nl, from);
  return hay.indexOf(needle, from);
}

/**
 * Render a Search-inside result snippet with every occurrence of the query wrapped in <mark>, so the
 * matched word stands out in the results list (archive.org bolds the hit in-line). Case-insensitive;
 * the surrounding snippet text is preserved verbatim.
 */
function highlightSnippet(snippet: string, q: string): ReactNode {
  // The snippet's whitespace was collapsed when it was built (readable()), so collapse the query's too
  // — otherwise a query with runs of spaces (e.g. "foo  bar") would never match its own snippet.
  const needle = q.trim().replace(/\s+/g, ' ');
  if (!needle) return snippet;
  const out: ReactNode[] = [];
  let i = 0;
  let k = 0;
  let idx = ciIndexOf(snippet, needle);
  while (idx !== -1) {
    if (idx > i) out.push(snippet.slice(i, idx));
    out.push(
      <mark key={k} className="pdf-result-mark">
        {snippet.slice(idx, idx + needle.length)}
      </mark>,
    );
    k += 1;
    i = idx + needle.length;
    idx = ciIndexOf(snippet, needle, i);
  }
  if (i < snippet.length) out.push(snippet.slice(i));
  return out;
}

interface MatchRange {
  begin: { divIdx: number; offset: number };
  end: { divIdx: number; offset: number };
}

/** The query + which page/occurrence is currently focused, so highlights survive re-renders. */
interface ActiveMatch {
  /** The searched query (already trimmed); matching is case-insensitive. */
  query: string;
  /** 1-based page the focused ("selected") occurrence lives on. */
  page: number;
  /** 0-based index of the focused occurrence AMONG the matches on that page. */
  occurrence: number;
}

/**
 * Map character offsets in the concatenated text-content string to begin/end (divIdx, offset) pairs.
 * Faithful port of pdf.js `TextHighlighter._convertMatches`: it walks `itemsStr` accumulating a
 * running char index and, for each match, records which text item (span) the match starts and ends
 * in. The offsets MUST be computed against `itemsStr.join('')` (NO separators) — the same
 * concatenation pdf.js indexes into — or the spans won't line up with the glyphs.
 */
function convertMatches(starts: number[], lengths: number[], itemsStr: string[]): MatchRange[] {
  const result: MatchRange[] = [];
  if (starts.length === 0 || itemsStr.length === 0) return result;
  let i = 0;
  let iIndex = 0;
  const end = itemsStr.length - 1;
  for (let m = 0; m < starts.length; m += 1) {
    let matchIdx = starts[m];
    while (i !== end && matchIdx >= iIndex + itemsStr[i].length) {
      iIndex += itemsStr[i].length;
      i += 1;
    }
    const begin = { divIdx: i, offset: matchIdx - iIndex };
    matchIdx += lengths[m];
    while (i !== end && matchIdx > iIndex + itemsStr[i].length) {
      iIndex += itemsStr[i].length;
      i += 1;
    }
    result.push({ begin, end: { divIdx: i, offset: matchIdx - iIndex } });
  }
  return result;
}

/**
 * Wrap matched substrings on a page in `<span class="pdf-match…">`, splitting the affected text-layer
 * spans exactly the way pdf.js `TextHighlighter._renderMatches` does: each touched `textDiv` is
 * rebuilt as [leading text][<span.pdf-match>match</span>][trailing text]; a match that straddles
 * several items tags the first ("begin"), each whole middle item, and the last ("end"). The
 * `selectedIndex`-th match additionally gets `pdf-match-selected`. Returns the first span of the
 * selected match (for scroll-into-view), or null. Appended highlight spans carry `pdf-match-appended`
 * so CSS can reset them to static flow — mirrors pdf.js's `.appended { position: initial }`.
 */
function renderMatches(
  matches: MatchRange[],
  selectedIndex: number,
  textDivs: HTMLElement[],
  itemsStr: string[],
): HTMLElement | null {
  if (matches.length === 0) return null;
  const infinity = { divIdx: -1, offset: undefined as number | undefined };
  let selectedSpan: HTMLElement | null = null;

  // Append one text run — plain (className null) or wrapped in a highlight span — to a text div.
  // Mirrors pdf.js's inner `appendTextToDiv`; our textDivs are always <span> elements (never raw
  // text nodes), so pdf.js's text-node-rewrap branch (for its a11y layer) is unnecessary here.
  const appendTextToDiv = (
    divIdx: number,
    fromOffset: number,
    toOffset: number | undefined,
    className: string | null,
  ): HTMLElement | null => {
    const div = textDivs[divIdx];
    const node = document.createTextNode(itemsStr[divIdx].substring(fromOffset, toOffset));
    if (className) {
      const span = document.createElement('span');
      span.className = `${className} pdf-match-appended`;
      span.append(node);
      div.append(span);
      return span;
    }
    div.append(node);
    return null;
  };
  // Start rebuilding a div at a match boundary: clear it, then re-emit its leading (unmatched) text.
  const beginText = (begin: { divIdx: number; offset: number }, className: string | null) => {
    textDivs[begin.divIdx].textContent = '';
    return appendTextToDiv(begin.divIdx, 0, begin.offset, className);
  };

  let prevEnd: { divIdx: number; offset: number } | null = null;
  let lastDivIdx = -1;
  let lastOffset = -1;
  for (let i = 0; i < matches.length; i += 1) {
    const { begin, end } = matches[i];
    if (begin.divIdx === lastDivIdx && begin.offset === lastOffset) continue; // de-dupe overlaps
    lastDivIdx = begin.divIdx;
    lastOffset = begin.offset;
    const isSelected = i === selectedIndex;
    const suffix = isSelected ? ' pdf-match-selected' : '';

    if (!prevEnd || begin.divIdx !== prevEnd.divIdx) {
      if (prevEnd !== null) appendTextToDiv(prevEnd.divIdx, prevEnd.offset, infinity.offset, null);
      beginText(begin, null);
    } else {
      appendTextToDiv(prevEnd.divIdx, prevEnd.offset, begin.offset, null);
    }

    let firstSpan: HTMLElement | null;
    if (begin.divIdx === end.divIdx) {
      firstSpan = appendTextToDiv(begin.divIdx, begin.offset, end.offset, `pdf-match${suffix}`);
    } else {
      firstSpan = appendTextToDiv(
        begin.divIdx,
        begin.offset,
        infinity.offset,
        `pdf-match pdf-match-begin${suffix}`,
      );
      for (let n = begin.divIdx + 1; n < end.divIdx; n += 1) {
        textDivs[n].className = `pdf-match pdf-match-middle${suffix}`;
      }
      beginText(end, `pdf-match pdf-match-end${suffix}`);
    }
    if (isSelected && firstSpan) selectedSpan = firstSpan;
    prevEnd = end;
  }
  if (prevEnd) appendTextToDiv(prevEnd.divIdx, prevEnd.offset, infinity.offset, null);
  return selectedSpan;
}

/**
 * Restore every highlighted text-div to its original plain text (mirrors the clearing pass in pdf.js
 * `TextHighlighter._updateMatches`), so highlights can be re-applied idempotently without re-rendering
 * the whole text layer. Only divs we actually touched (a class, or a wrapped child) are reset.
 */
function resetHighlights(textDivs: HTMLElement[], itemsStr: string[]): void {
  for (let i = 0; i < textDivs.length; i += 1) {
    const div = textDivs[i];
    if (div.className !== '' || div.firstElementChild) {
      div.className = '';
      div.textContent = itemsStr[i];
    }
  }
}

/** Scroll `.pdf-stage` so a selected-match span is centred, WITHOUT scrolling the whole page. */
function scrollSpanIntoStage(stage: HTMLElement, span: HTMLElement): void {
  const sRect = stage.getBoundingClientRect();
  const eRect = span.getBoundingClientRect();
  const top = stage.scrollTop + (eRect.top - sRect.top) - stage.clientHeight / 2 + eRect.height / 2;
  const left = stage.scrollLeft + (eRect.left - sRect.left) - stage.clientWidth / 2 + eRect.width / 2;
  try {
    stage.scrollTo({ top: Math.max(0, top), left: Math.max(0, left), behavior: 'smooth' });
  } catch {
    // Older engines without scroll options: fall back to an instant jump.
    stage.scrollTop = Math.max(0, top);
    stage.scrollLeft = Math.max(0, left);
  }
}

export function PdfViewer({
  src,
  textSrc,
  title,
  files = [],
}: {
  src: string;
  /**
   * A second PDF of the same book that carries its words (archive.org's searchable copy). When it
   * has the same number of pages, selecting text and searching inside read from it, while the pages
   * themselves are drawn from `src`, which is the sharper file.
   */
  textSrc?: string;
  title?: string;
  files?: PdfFile[];
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasARef = useRef<HTMLCanvasElement>(null);
  const canvasBRef = useRef<HTMLCanvasElement>(null);
  // Selectable text-layer overlays, one per shown page (A = left/single, B = right-of-spread). Each
  // sits exactly over its canvas inside a .pdf-page-slot and is (re)rendered by the text-layer effect.
  const textLayerARef = useRef<HTMLDivElement>(null);
  const textLayerBRef = useRef<HTMLDivElement>(null);
  // Authoritative per-slot mapping (the TextLayer's own spans + their strings) that the highlighter
  // splits; index 0 = slot A, 1 = slot B. Null when a slot is unused (single-page view) or cleared.
  const layerStateRef = useRef<Array<{ page: number; textDivs: HTMLElement[]; itemsStr: string[] } | null>>(
    [null, null],
  );
  // Bumped when the visible text layers finish (re)rendering, so the highlight effect re-applies.
  const [textLayerNonce, setTextLayerNonce] = useState(0);

  const docRef = useRef<PDFDocumentProxy | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  /** The words of the book, when they live in a second file (see `textSrc`). */
  const [textDoc, setTextDoc] = useState<PDFDocumentProxy | null>(null);
  const textDocRef = useRef<PDFDocumentProxy | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [numPages, setNumPages] = useState(0);
  const [page, setPage] = useState(1);
  const [spread, setSpread] = useState<1 | 2>(2); // two-page (open-book) by default, like archive.org
  const spreadRef = useRef(spread);
  spreadRef.current = spread;
  const [fitWidth, setFitWidth] = useState(true);
  const [scale, setScale] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [isFullscreen, setIsFullscreen] = useState(false);
  /** Bumped by the ResizeObserver so the render effect re-fits on container resize. */
  const [resizeTick, setResizeTick] = useState(0);
  /** The scale actually used in the last render — so "zoom" starting from fit-width is continuous. */
  const renderedScaleRef = useRef(1);

  // Left-menu tool panels (one open at a time).
  const [panel, setPanel] = useState<Panel>(null);
  /** A phone-width screen: the tools float over the page and one page at a time is a scroll. */
  const [narrow, setNarrow] = useState(false);
  /** On a phone, whether the rest of the tool buttons are showing (search always is). */
  const [railOpen, setRailOpen] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 720px)');
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  /**
   * One page at a time on a phone is a column of pages to scroll through, as on archive.org:
   * "next" moves down a page and a finger scrolls freely. No page-turn animation there.
   */
  const scrollMode = narrow && spread === 1;

  // Visual adjustments (CSS filter on the page stage only). Defaults = identity.
  const [brightness, setBrightness] = useState(100);
  const [contrast, setContrast] = useState(100);
  // Center "book crease" (spine gutter) on two-page spreads — user-toggleable (some prefer it off).
  const [showCrease, setShowCrease] = useState(false); // center spine crease OFF by default
  // Lone last page: it renders as a {page|blank} spread (so a turn lands it on the left at the spine),
  // then its slot slides to centre. `loneShift` is how far right to translate it (half a page — the
  // two slots are flush). `loneCentered` gates the slide so it only runs AFTER the turn overlay drops
  // AND the page is painted. `loneInstant` centres with no slide (direct jump / load / resize — only a
  // page-turn arrival slides). `loneLeaving` slides it back to the spine before a prev turn starts, so
  // the turn overlay (which is never shifted) mounts exactly where the page is.
  const [loneShift, setLoneShift] = useState(0);
  const [loneCentered, setLoneCentered] = useState(false);
  const [loneInstant, setLoneInstant] = useState(false);
  const [loneLeaving, setLoneLeaving] = useState(false);
  /** The page a page-turn just committed (so its arrival slides); cleared once consumed. */
  const loneArrivedByFlipRef = useRef<number | null>(null);
  /** Pending "slide back, then turn" timer + a token that invalidates it on jump / mode change. */
  const loneLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Table of contents (lazy: fetched the first time the TOC panel opens).
  const [tocState, setTocState] = useState<'idle' | 'loading' | 'ready'>('idle');
  const [toc, setToc] = useState<OutlineNode[] | null>(null);

  // Search inside (born-digital text extraction; no OCR).
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  // `occurrence` = this hit's 0-based index among matches on its page, so a result click can focus
  // that exact occurrence in the page's text layer (see runSearch — it counts in the SAME `join('')`
  // space the highlighter uses, so the index lines up).
  const [results, setResults] = useState<{ page: number; snippet: string; occurrence: number }[] | null>(
    null,
  );
  const searchTokenRef = useRef(0);
  // In-page highlighting: the query/page/occurrence currently focused, plus the query that was
  // actually searched (so a result click highlights the searched term, not a since-edited input).
  const [activeMatch, setActiveMatch] = useState<ActiveMatch | null>(null);
  const [searchedQuery, setSearchedQuery] = useState('');

  // --- Page-turn (flip) state -------------------------------------------------------------------
  const [flip, setFlip] = useState<FlipState | null>(null);
  /** True while ANY turn is in flight — the overlap guard (ignore new turns mid-animation). */
  const flipRef = useRef(false);
  // The flip overlay's own canvases: the two destination pages shown UNDER the leaf, plus the
  // leaf's two faces (front = page leaving, back = page revealed on the other side of the leaf).
  const uLeftRef = useRef<HTMLCanvasElement>(null);
  const uRightRef = useRef<HTMLCanvasElement>(null);
  const uSingleRef = useRef<HTMLCanvasElement>(null);
  const leafFrontRef = useRef<HTMLCanvasElement>(null);
  const leafBackRef = useRef<HTMLCanvasElement>(null);
  // Signal from the MAIN render effect so a settling flip only lifts its overlay once the real
  // page canvases have repainted the new spread — no flash on commit.
  const [paintNonce, setPaintNonce] = useState(0);
  const paintedRef = useRef<{ page: number; spread: number }>({ page: 1, spread: 1 });

  // --- Load the document (dynamic import; disposed on unmount / src change) ---------------------
  useEffect(() => {
    let cancelled = false;
    let loadingTask: { promise: Promise<PDFDocumentProxy>; destroy: () => Promise<void> } | null =
      null;
    setStatus('loading');
    setDoc(null);
    docRef.current = null;
    // A new document invalidates everything tied to the previous one, so a stale async completion (an
    // old outline / search scan / page-turn) can never publish into the new doc, and no out-of-range
    // page or result survives the swap.
    searchTokenRef.current += 1;
    setSearching(false); // the superseded scan returns early on the token, so clear its spinner here
    setResults(null);
    setActiveMatch(null);
    setSearchedQuery('');
    setQuery('');
    setToc(null);
    setTocState('idle');
    setFlip(null);
    flipRef.current = false;
    if (loneLeaveTimerRef.current) clearTimeout(loneLeaveTimerRef.current);
    loneLeaveTimerRef.current = null;
    setLoneLeaving(false);
    setPage(1);
    setPanel(null);

    void (async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        if (cancelled) return;
        // Same-origin worker from public/ (pinned build). Set once per module load.
        pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';
        loadingTask = pdfjs.getDocument({ url: src });
        const pdf = await loadingTask.promise;
        if (cancelled) {
          void pdf.destroy();
          return;
        }
        docRef.current = pdf;
        setNumPages(pdf.numPages);
        // Open where the address says (`…/page/n15/mode/2up`), as archive.org does.
        const at = parseReaderAddress(window.location.pathname);
        // On a phone two pages side by side are too small to read: one page, as archive.org
        // opens there, unless the address asks for two.
        const narrow = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 720px)').matches;
        const openSpread = at?.spread ?? (narrow ? 1 : spreadRef.current);
        const asked = Math.max(1, Math.min(at?.page ?? 1, pdf.numPages));
        const first = openSpread === 2 ? Math.max(1, spreadLeft(asked)) : asked;
        if (openSpread !== spreadRef.current) setSpread(openSpread);
        setPage(first);
        setPageInput(String(first));
        setDoc(pdf);
        setStatus('ready');
      } catch {
        if (!cancelled) setStatus('error');
      }
    })();

    return () => {
      cancelled = true;
      const current = docRef.current;
      docRef.current = null;
      try {
        current?.destroy();
      } catch {
        /* destroying a half-initialised document is best-effort */
      }
      try {
        void loadingTask?.destroy();
      } catch {
        /* best-effort */
      }
    };
  }, [src]);

  // --- The words, from the searchable copy --------------------------------------------------
  // Fetched after the book itself is on screen. Used only when it has the same number of pages;
  // anything else (missing, unreadable, a different book) leaves the reader as it was.
  useEffect(() => {
    // Where the words come from is changing: a search in flight, its results and its highlight
    // belong to the file they were read from.
    const forgetSearch = () => {
      searchTokenRef.current += 1;
      setSearching(false);
      setResults(null);
      setActiveMatch(null);
    };
    setTextDoc(null);
    textDocRef.current = null;
    forgetSearch();
    if (!doc || !textSrc) return;
    let cancelled = false;
    let task: { promise: Promise<PDFDocumentProxy>; destroy: () => Promise<void> } | null = null;
    let loaded: PDFDocumentProxy | null = null;
    void (async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        if (cancelled) return;
        task = pdfjs.getDocument({ url: textSrc });
        const pdf = await task.promise;
        if (cancelled || pdf.numPages !== doc.numPages) {
          void pdf.destroy();
          return;
        }
        loaded = pdf;
        textDocRef.current = pdf;
        forgetSearch();
        setTextDoc(pdf);
      } catch {
        /* no words: the pages still show */
      }
    })();
    return () => {
      cancelled = true;
      textDocRef.current = null;
      try {
        if (loaded) void loaded.destroy();
        else void task?.destroy();
      } catch {
        /* best-effort */
      }
    };
  }, [doc, textSrc]);

  // --- Keep the address on the page being read -------------------------------------------------
  // archive.org's form, so a copied address opens the same pages. Written in place (no navigation,
  // nothing is re-rendered). An item opened at its plain address keeps it until a page is turned.
  useEffect(() => {
    if (status !== 'ready' || !numPages) return;
    const at = parseReaderAddress(window.location.pathname);
    if (!at) return;
    // Opened at the start in the view this screen opens in: the address stays as it was.
    if (at.page === undefined && at.spread === undefined && page === 1 && spread === (narrow ? 1 : 2)) return;
    const next = readerAddress(at.base, page, spread);
    if (next === window.location.pathname) return;
    try {
      window.history.replaceState(window.history.state, '', next + window.location.search + window.location.hash);
    } catch {
      /* the address just stays as it was */
    }
  }, [status, numPages, page, spread, narrow]);

  // --- Re-fit on container resize --------------------------------------------------------------
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setResizeTick((t) => t + 1));
    ro.observe(stage);
    return () => ro.disconnect();
  }, []);

  // --- Render the current page(s) --------------------------------------------------------------
  // Unchanged render path (proven), with ONE addition: on a clean completion it records the painted
  // spread + bumps `paintNonce`, which lets a settling page-turn drop its overlay without a flash.
  useEffect(() => {
    if (!doc || scrollMode) return; // the scrolling view draws its own pages
    const stage = stageRef.current;
    let cancelled = false;
    const tasks: RenderTask[] = [];

    void (async () => {
      // Cover-offset pairing + trailing-lone centring (see spreadLayout). A 0 or > numPages slot is a
      // BLANK facing page that still occupies a page-width, so the real page sits on its correct side
      // (page 1 alone on the right); the trailing lone last page is centred instead.
      const { twoUp, lone, shown } = spreadLayout(page, numPages, spread);
      const canvases = [canvasARef.current, canvasBRef.current];
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      // Width available to each page: the stage inner width; a real spread splits it across two with a
      // gap, a single/lone page gets the whole width. Height is the stage inner height — the fit CONTAINS
      // the page in BOTH, so the whole open book shows without scrolling.
      const stageWidth = stage ? stage.clientWidth - STAGE_PAD : 0;
      // Subtract the stage's FULL vertical padding (14px top + 14px bottom) plus a 2px rounding guard,
      // so the contained page + its paddings never exceed clientHeight — i.e. zero vertical scroll.
      const stageHeight = stage ? stage.clientHeight - 30 : 0;
      const perPage = twoUp ? (stageWidth - SPREAD_GAP) / 2 : stageWidth;

      // One scale for the whole spread, measured from a REAL page, so both leaves (and any blank
      // placeholder, which copies these dimensions) are identical in size.
      const realNo = shown.find((n) => typeof n === 'number' && n >= 1 && n <= numPages) ?? page;
      let effectiveScale = scale;
      let refCssW = 0;
      let refCssH = 0;
      try {
        const refPage = await doc.getPage(realNo);
        if (cancelled) return;
        const rbase = refPage.getViewport({ scale: 1 });
        effectiveScale = fitScale(rbase.width, rbase.height, perPage, stageHeight, fitWidth, scale);
        renderedScaleRef.current = effectiveScale;
        const rvp = refPage.getViewport({ scale: effectiveScale });
        refCssW = Math.floor(rvp.width);
        refCssH = Math.floor(rvp.height);
      } catch {
        return;
      }
      // How far to slide a lone page to centre it: half a page-width. The row is flush and centred, so
      // the last page (LEFT slot) moves right and the cover (RIGHT slot) moves left by that much.
      if (lone) setLoneShift(refCssW / 2); // magnitude; the sign is applied per kind at render

      for (let i = 0; i < canvases.length; i += 1) {
        const canvas = canvases[i];
        if (!canvas) continue;
        const pageNo = shown[i];
        if (pageNo === undefined) {
          // No second page at all (single-page view): collapse the slot entirely.
          canvas.width = 0;
          canvas.height = 0;
          canvas.style.width = '0px';
          canvas.style.height = '0px';
          delete canvas.dataset.blank;
          continue;
        }
        if (pageNo < 1 || pageNo > numPages) {
          // BLANK facing page (cover verso / trailing recto): occupy the facing page's box but draw
          // nothing, so the dark stage shows through as a blank page (archive.org's open-book cover).
          canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
          canvas.width = 0;
          canvas.height = 0;
          canvas.style.width = `${refCssW}px`;
          canvas.style.height = `${refCssH}px`;
          canvas.dataset.blank = 'true';
          continue;
        }
        let pdfPage: PDFPageProxy;
        try {
          pdfPage = await doc.getPage(pageNo);
        } catch {
          return;
        }
        if (cancelled) return;
        const viewport = pdfPage.getViewport({ scale: effectiveScale });
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        // Off screen first, then in place whole: the page on show never blinks empty or white.
        // A cancelled drawing (page/zoom/spread changed mid-flight) throws — expected.
        let drawn: Awaited<ReturnType<typeof drawPageOffscreen>>;
        try {
          drawn = await drawPageOffscreen(pdfPage, viewport, dpr, tasks, true);
        } catch {
          return;
        }
        if (!drawn) return;
        if (cancelled) {
          dropDrawn(drawn);
          return;
        }
        delete canvas.dataset.blank;
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        putDrawn(ctx, drawn, canvas);
      }
      // Clean completion: record what we painted so a settling flip knows the real pages are ready.
      if (!cancelled) {
        paintedRef.current = { page, spread };
        setPaintNonce((n) => n + 1);
      }
    })();

    return () => {
      cancelled = true;
      for (const task of tasks) {
        try {
          task.cancel();
        } catch {
          /* best-effort */
        }
      }
    };
  }, [doc, numPages, page, spread, fitWidth, scale, resizeTick, scrollMode]);

  // --- Selectable text layer over each live page canvas ----------------------------------------
  // For each currently-shown page we render a pdf.js `TextLayer` (build/pdf.mjs, the exported class)
  // into an absolutely-positioned overlay sized to, and sitting exactly on, that page's canvas. We
  // re-use the SAME viewport (same page + same effective scale) the canvas was painted with, so the
  // invisible, selectable glyph spans line up with the rasterised glyphs. Keyed to the SAME deps as
  // the main render effect, so it tracks page / scale / spread / fit / resize identically. The flip
  // overlay is a separate subtree and never gets a text layer; while a turn runs the text layers are
  // hidden with the pages via `.pdf-pages[data-flipping]{visibility:hidden}`.
  useEffect(() => {
    if (!doc || scrollMode) return;
    const stage = stageRef.current;
    const containers = [textLayerARef.current, textLayerBRef.current];
    let cancelled = false;
    // Live TextLayer tasks so a superseding render (page/zoom/spread change) can cancel the stream.
    const tasks: Array<{ cancel: () => void } | null> = [null, null];

    // Clear previous overlay content + inline sizing up front (nothing stale during the async gap).
    for (const c of containers) {
      if (c) {
        c.replaceChildren();
        c.removeAttribute('style');
      }
    }
    layerStateRef.current = [null, null];

    // Compute the fit width from the SAME pre-resize layout the main render effect reads, up front
    // and synchronously, so a scrollbar that appears mid-cycle can't make the two diverge (any
    // transient drift is corrected by the ResizeObserver → resizeTick re-run, same as the canvas).
    const { twoUp, shown } = spreadLayout(page, numPages, spread);
    const stageWidth = stage ? stage.clientWidth - STAGE_PAD : 0;
    const stageHeight = stage ? stage.clientHeight - 30 : 0; // full vertical padding + rounding guard
    const perPage = twoUp ? (stageWidth - SPREAD_GAP) / 2 : stageWidth;

    void (async () => {
      const pdfjs = await import('pdfjs-dist'); // module-cached; gives us the exported TextLayer class
      if (cancelled) return;

      // One scale for the whole spread, measured from a REAL page — IDENTICAL to the canvas render
      // effect's fitScale — so each text layer aligns to its own canvas even on mixed-size pages.
      const realNo = shown.find((n) => typeof n === 'number' && n >= 1 && n <= numPages) ?? page;
      let sharedScale = scale;
      try {
        const refPage = await doc.getPage(realNo);
        if (cancelled) return;
        const rbase = refPage.getViewport({ scale: 1 });
        sharedScale = fitScale(rbase.width, rbase.height, perPage, stageHeight, fitWidth, scale);
      } catch {
        return;
      }

      for (let i = 0; i < containers.length; i += 1) {
        const container = containers[i];
        const pageNo = shown[i];
        // Skip an unused slot (single-page view) AND a blank facing page (cover verso / trailing
        // recto): a blank has no text to select or highlight.
        if (!container || !pageNo || pageNo < 1 || pageNo > numPages) continue;
        let pdfPage: PDFPageProxy;
        let textContent: Awaited<ReturnType<PDFPageProxy['getTextContent']>>;
        // The words may come from the searchable copy: the same page of another file, which need
        // not be the same size on paper. Its layer is scaled to the WIDTH the drawn page has on
        // screen, so the words sit on the picture either way.
        let layerScale = sharedScale;
        try {
          pdfPage = await doc.getPage(pageNo);
          if (cancelled) return;
          if (textDoc) {
            const drawnWidth = pdfPage.getViewport({ scale: sharedScale }).width;
            pdfPage = await textDoc.getPage(pageNo);
            if (cancelled) return;
            const own = pdfPage.getViewport({ scale: 1 }).width;
            if (own > 0) layerScale = drawnWidth / own;
          }
          textContent = await pdfPage.getTextContent();
        } catch {
          continue; // a page whose text can't be read just gets no overlay (never breaks the reader)
        }
        if (cancelled) return;
        const viewport = pdfPage.getViewport({ scale: layerScale });
        // pdf.js positions every span with calc(var(--scale-factor)*…px) and sizes the container as
        // calc(var(--scale-factor)*pageWidth px) inside `setLayerDimensions` (called by the TextLayer
        // ctor). We mirror the viewer by setting --scale-factor to the SAME css scale the canvas used
        // — NOT ×DPR: the layer aligns to the canvas's CSS px, not its device-pixel bitmap.
        container.style.setProperty('--scale-factor', String(layerScale));
        const textLayer = new pdfjs.TextLayer({
          textContentSource: textContent,
          container,
          viewport,
        });
        tasks[i] = textLayer;
        try {
          await textLayer.render();
        } catch {
          continue; // a cancelled stream (superseded render) rejects here — expected
        }
        if (cancelled) return;
        // Expose the authoritative span↔string mapping for the highlighter — the very same arrays
        // pdf.js `TextLayerBuilder` hands its `TextHighlighter` (textDivs / textContentItemsStr).
        layerStateRef.current[i] = {
          page: pageNo,
          textDivs: textLayer.textDivs,
          itemsStr: textLayer.textContentItemsStr,
        };
      }
      if (!cancelled) setTextLayerNonce((n) => n + 1);
    })();

    return () => {
      cancelled = true;
      for (const t of tasks) {
        try {
          t?.cancel();
        } catch {
          /* best-effort */
        }
      }
    };
  }, [doc, textDoc, numPages, page, spread, fitWidth, scale, resizeTick]);

  // --- Apply in-page highlights after each text-layer render / when the focused match changes -----
  // Runs on every text-layer (re)render (via textLayerNonce) AND whenever the active match changes, so
  // highlights survive zoom / spread / fit re-renders and a result click re-focuses the right
  // occurrence. The match-offset→span mapping + span-splitting are the ported pdf.js `TextHighlighter`
  // helpers above. The selected match is scrolled to the centre of `.pdf-stage`.
  useEffect(() => {
    const slots = layerStateRef.current;
    const stage = stageRef.current;
    let selectedSpan: HTMLElement | null = null;
    const needle = activeMatch ? activeMatch.query.trim() : '';
    for (const slot of slots) {
      if (!slot) continue;
      resetHighlights(slot.textDivs, slot.itemsStr); // clear any prior highlight run first
      if (!activeMatch || !needle) continue;
      // Match against the SAME concatenation pdf.js indexes into: items joined WITHOUT separators. Use
      // the ORIGINAL (un-lowercased) string via ciIndexOf, so match offsets stay valid even when case
      // folding would change the string's length (otherwise the on-page highlight lands on wrong chars).
      const hay = slot.itemsStr.join('');
      const starts: number[] = [];
      let idx = ciIndexOf(hay, needle);
      while (idx !== -1) {
        starts.push(idx);
        idx = ciIndexOf(hay, needle, idx + needle.length);
      }
      if (starts.length === 0) continue;
      const ranges = convertMatches(
        starts,
        starts.map(() => needle.length),
        slot.itemsStr,
      );
      // Only the focused page's chosen occurrence is "selected"; other visible pages just get the
      // softer highlight-all treatment (no selected match, no scroll).
      const selectedIndex = slot.page === activeMatch.page ? activeMatch.occurrence : -1;
      const span = renderMatches(ranges, selectedIndex, slot.textDivs, slot.itemsStr);
      if (span && slot.page === activeMatch.page) selectedSpan = span;
    }
    if (selectedSpan && stage) scrollSpanIntoStage(stage, selectedSpan);
  }, [activeMatch, textLayerNonce]);

  // Clear highlights when the query is emptied (pdf.js clears its find state the same way).
  useEffect(() => {
    if (!query.trim()) {
      searchTokenRef.current += 1; // supersede any in-flight scan so it can't restore stale results
      setActiveMatch(null);
      setResults(null);
    }
  }, [query]);
  // Closing the search panel drops the active highlight (the results list is kept for re-opening).
  useEffect(() => {
    if (panel !== 'search') setActiveMatch(null);
  }, [panel]);

  // --- Fullscreen state tracking ---------------------------------------------------------------
  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement === containerRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  // (two-up pages turn by a whole spread; see jumpTo / startFlip, which step via spreadLeft)

  // Keep the go-to input in sync when the page changes via buttons / keyboard / thumbnails.
  useEffect(() => {
    setPageInput(String(page));
  }, [page]);

  // Abort a pending "slide the lone page back, then turn" (see startFlip). Idempotent.
  const cancelLoneLeave = useCallback(() => {
    if (loneLeaveTimerRef.current) {
      clearTimeout(loneLeaveTimerRef.current);
      loneLeaveTimerRef.current = null;
    }
    setLoneLeaving(false);
  }, []);
  useEffect(() => cancelLoneLeave, [cancelLoneLeave]); // and on unmount

  const jumpTo = useCallback(
    (n: number) => {
      // A direct jump (slider / thumbnail / search result / page box) SUPERSEDES any running turn, so
      // the turn's settle can't later overwrite us with its own destination.
      if (flipRef.current) {
        flipRef.current = false;
        setFlip(null);
      }
      cancelLoneLeave();
      const target = Math.max(1, Math.min(n, numPages || 1)); // clamp stale / out-of-range targets
      // Two-up: snap to the spread that CONTAINS the target — anchor = its even left leaf, or 1 for the
      // cover (page 1 sits alone on the right). spreadLeft: 1→0→1, 5→4, 8→8.
      setPage(spread === 2 ? Math.max(1, spreadLeft(target)) : target);
    },
    [spread, numPages, cancelLoneLeave],
  );

  // Toggling one-/two-page mid-turn changes the overlay geometry; cancel any running turn first so a
  // stale settle can't fight the new layout.
  const setSpreadMode = useCallback((s: 1 | 2) => {
    if (flipRef.current) {
      flipRef.current = false;
      setFlip(null);
    }
    cancelLoneLeave();
    setSpread(s);
  }, [cancelLoneLeave]);

  // --- Page-turn orchestration -----------------------------------------------------------------
  // A turn runs as a tiny state machine: prep (render the leaf faces + destination pages while the
  // leaf sits flat), run (CSS animates the leaf rotating about the spine), settle (commit the new
  // page; hold the overlay until the real canvases repaint; then drop it). Buttons and ←/→ call this.
  const startFlip = useCallback(
    (dir: 'next' | 'prev') => {
      if (!docRef.current || status !== 'ready') return;
      if (flipRef.current) return; // overlap guard: ignore a new turn while one is animating
      // Move by one SPREAD. The current spread's left leaf is spreadLeft(page) (even, or 0 for the
      // cover); the adjacent spread's left leaf is L±2. If that even leaf is out of range there is no
      // spread that way, so don't turn. The new anchor is that left leaf (clamped to 1 = the cover).
      const L = spreadLeft(page);
      let to: number;
      let wrap = false;
      if (spread === 2) {
        const nextL = dir === 'next' ? L + 2 : L - 2;
        if (nextL < 0) return; // nothing before the cover
        to = Math.max(1, nextL); // nextL 0 ⇒ the cover (anchor page 1)
        if (nextL > numPages) wrap = true;
      } else {
        to = dir === 'next' ? page + 1 : page - 1;
        if (to < 1) return;
        if (to > numPages) wrap = true;
      }
      // archive.org: "next" on the last page turns over to the first, so the book can be read
      // again from the start. "Previous" on the first page still does nothing.
      if (wrap) {
        if (numPages <= 1) return;
        to = 1;
      }
      // Honour reduced-motion (and any non-DOM env): skip the animation, just swap pages. The lone
      // last page turns like any other spread (the leaf lands it on the left at the spine); it is then
      // slid to centre by a CSS transform once the overlay drops — see the data-lone-centered effect.
      const mq =
        typeof window !== 'undefined' && window.matchMedia
          ? window.matchMedia('(prefers-reduced-motion: reduce)')
          : null;
      if ((mq && mq.matches) || scrollMode) {
        setPage(to);
        return;
      }
      flipRef.current = true;
      const next: FlipState = { dir, to, from: page, phase: 'prep', wrap };
      // Turning back out of the CENTRED lone last page: the turn overlay is laid out as a plain
      // spread, so first slide the page back to the spine (the reverse of its arrival), then turn.
      // flipRef is already held, so further turns are ignored while it slides.
      if (loneCentered && spreadLayout(page, numPages, spread).lone) {
        setLoneInstant(false);
        setLoneLeaving(true);
        loneLeaveTimerRef.current = setTimeout(() => {
          loneLeaveTimerRef.current = null;
          setLoneCentered(false);
          setLoneLeaving(false);
          setFlip(next);
        }, LONE_SLIDE_MS + 30);
        return;
      }
      setFlip(next);
    },
    [status, numPages, page, spread, loneCentered, scrollMode],
  );

  const goPrev = useCallback(() => startFlip('prev'), [startFlip]);
  const goNext = useCallback(() => startFlip('next'), [startFlip]);

  // Whether the turn we're setting up is a true two-page spread turn (vs a single-leaf flip at the
  // tail of an odd document or in one-page mode). Drives both the face maths and the overlay JSX.
  const flipSpread = Boolean(flip && spread === 2 && numPages > 1);

  // prep → render the overlay canvases, then kick the animation on the next frame.
  useEffect(() => {
    if (!flip || flip.phase !== 'prep') return;
    const d = docRef.current;
    if (!d) {
      setFlip(null);
      flipRef.current = false;
      return;
    }
    let cancelled = false;
    const faceTasks: RenderTask[] = []; // in-flight face renders, cancelled if this turn is torn down
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const s = renderedScaleRef.current; // the live page scale, so faces match the real pages
    // The spread's LEFT leaf (even, or 0 for the cover). The face maths below are relative to it, so
    // p, p+1, p+2, p+3 address under-left / old-right / new-left / new-right; any out-of-range value
    // (cover verso = 0, trailing recto > numPages) renders as a cleared blank face.
    const p = spreadLeft(flip.from);

    void (async () => {
      try {
        if (flipSpread) {
          if (flip.dir === 'next') {
            // [p, p+1] -> [p+2, p+3]; the RIGHT leaf turns leftward across the spine.
            //   under-left  = p   (old left, stays put until the leaf lands on it)
            //   under-right = p+3 (new right, revealed as the leaf lifts)
            //   leaf front  = p+1 (old right, leaving)   leaf back = p+2 (new left, arriving)
            await renderFace(d, p, uLeftRef.current, s, dpr, false, faceTasks);
            // Turning over from the last page to the first: the new spread is the cover,
            // [blank | 1], not the (non-existent) pages after the end.
            const newLeft = flip.wrap ? 0 : p + 2;
            const newRight = flip.wrap ? 1 : p + 3;
            await renderFace(d, newRight, uRightRef.current, s, dpr, false, faceTasks);
            await renderFace(d, p + 1, leafFrontRef.current, s, dpr, true, faceTasks);
            await renderFace(d, newLeft, leafBackRef.current, s, dpr, true, faceTasks);
          } else {
            // [p, p+1] -> [p-2, p-1]; the LEFT leaf turns rightward across the spine.
            //   under-left  = p-2 (new left, revealed)   under-right = p+1 (old right, stays)
            //   leaf front  = p   (old left, leaving)    leaf back   = p-1 (new right, arriving)
            await renderFace(d, p - 2, uLeftRef.current, s, dpr, false, faceTasks);
            await renderFace(d, p + 1, uRightRef.current, s, dpr, false, faceTasks);
            await renderFace(d, p, leafFrontRef.current, s, dpr, true, faceTasks);
            await renderFace(d, p - 1, leafBackRef.current, s, dpr, true, faceTasks);
          }
        } else {
          // Single-leaf flip (one-page mode / odd tail): a card-style turn in place.
          //   under = destination page; leaf front = page leaving; leaf back = destination.
          await renderFace(d, flip.to, uSingleRef.current, s, dpr, false, faceTasks);
          await renderFace(d, flip.from, leafFrontRef.current, s, dpr, true, faceTasks);
          await renderFace(d, flip.to, leafBackRef.current, s, dpr, true, faceTasks);
        }
        if (cancelled) return;
        // Next frame: flip the leaf. (A frame of "flat" first makes the CSS animation reliable.)
        requestAnimationFrame(() => {
          if (!cancelled) setFlip((f) => (f && f.phase === 'prep' ? { ...f, phase: 'run' } : f));
        });
      } catch {
        // If a face can't render, don't trap the reader — commit the page and drop the overlay.
        if (!cancelled) {
          flipRef.current = false;
          setFlip(null);
          setPage(flip.to);
        }
      }
    })();

    return () => {
      cancelled = true;
      for (const t of faceTasks) {
        try {
          t.cancel();
        } catch {
          /* already settled — nothing to cancel */
        }
      }
    };
  }, [flip, flipSpread]);

  // When the leaf's own transform animation ends, move to settle (commit the page).
  const onLeafAnimEnd = useCallback((e: React.AnimationEvent) => {
    // The shade overlay animates too and bubbles here — only react to the leaf's OWN animation.
    if (e.target !== e.currentTarget) return;
    setFlip((f) => (f && f.phase === 'run' ? { ...f, phase: 'settle' } : f));
  }, []);

  // settle → commit the page; a safety timer drops the overlay even if the paint signal is missed.
  useEffect(() => {
    if (!flip || flip.phase !== 'settle') return;
    loneArrivedByFlipRef.current = flip.to; // a turn INTO the lone last page slides it to centre
    setPage(flip.to);
    const t = setTimeout(() => {
      flipRef.current = false;
      setFlip(null);
    }, FLIP_MS);
    return () => clearTimeout(t);
  }, [flip]);

  // settle → the moment the real canvases have repainted the destination spread, drop the overlay.
  useEffect(() => {
    if (!flip || flip.phase !== 'settle') return;
    if (paintedRef.current.page === flip.to) {
      flipRef.current = false;
      setFlip(null);
    }
  }, [flip, paintNonce]);

  // Watchdog: a turn interrupted mid-flight (reduced-motion toggled during `run`, so the leaf
  // animation is removed and `animationend` never fires; or a face render that hangs in `prep`) would
  // otherwise leave the overlay up and `flipRef` stuck, blocking every future turn. If a flip is still
  // live a few animation-lengths later, force it to commit and drop the overlay. Re-armed each phase.
  useEffect(() => {
    if (!flip) return;
    const t = setTimeout(() => {
      setPage(flip.to);
      flipRef.current = false;
      setFlip(null);
    }, FLIP_MS * 3);
    return () => clearTimeout(t);
  }, [flip]);

  // Centre a lone page (cover or trailing last page) whenever no turn overlay is up.
  // Reached by a page-turn → the overlay only drops once the page is painted, and the slot sat
  // un-shifted beneath it, so switching the transform on now makes the CSS transition slide it from
  // the spine to centre. Reached any other way (slider, page box, search hit, thumbnail, load, mode
  // toggle) or re-fitted by a resize → centred instantly, in the same commit as the page change (a
  // layout effect), so the new page is painted straight into its centred position.
  const loneKind = spreadLayout(page, numPages, spread).lone;
  const isLone = loneKind !== null;
  useLayoutEffect(() => {
    if (!isLone) {
      loneArrivedByFlipRef.current = null;
      setLoneCentered(false);
      setLoneInstant(false);
      return;
    }
    if (flip || loneLeaving) return; // hold position under the overlay / while sliding back out
    setLoneInstant(loneArrivedByFlipRef.current !== page);
    loneArrivedByFlipRef.current = null;
    setLoneCentered(true);
  }, [isLone, page, spread, flip, loneLeaving, paintNonce]);

  // --- Keyboard paging (←/→), ignoring typing in form fields -----------------------------------
  useEffect(() => {
    if (!doc) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPrev();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        goNext();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [doc, goPrev, goNext]);

  const zoomIn = () => {
    setFitWidth(false);
    setScale((s) => clampScale((fitWidth ? renderedScaleRef.current : s) * ZOOM_STEP));
  };
  const zoomOut = () => {
    setFitWidth(false);
    setScale((s) => clampScale((fitWidth ? renderedScaleRef.current : s) / ZOOM_STEP));
  };

  const submitPage = (e: React.FormEvent) => {
    e.preventDefault();
    const n = Number.parseInt(pageInput, 10);
    if (Number.isFinite(n) && n >= 1 && n <= numPages) jumpTo(n);
    else setPageInput(String(page));
  };

  const toggleFullscreen = () => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.();
  };

  // --- Table of contents: fetch the outline the first time the TOC panel opens -----------------
  useEffect(() => {
    if (panel !== 'toc' || tocState !== 'idle') return;
    const d = docRef.current;
    if (!d) return;
    setTocState('loading');
    void (async () => {
      try {
        const outline = (await d.getOutline()) as OutlineNode[] | null;
        setToc(outline && outline.length ? outline : []);
      } catch {
        setToc([]);
      }
      setTocState('ready');
    })();
  }, [panel, tocState]);

  // Resolve an outline destination to a page number and jump there. A dest is either a named string
  // (resolve via getDestination) or an explicit array whose [0] is a page REF (resolve via
  // getPageIndex). Anything unexpected is ignored rather than throwing.
  const openDest = useCallback(
    async (dest: string | unknown[] | null) => {
      const d = docRef.current;
      if (!d || !dest) return;
      try {
        const explicit = typeof dest === 'string' ? await d.getDestination(dest) : dest;
        if (!Array.isArray(explicit) || explicit[0] == null) return;
        // getPageIndex expects a RefProxy ({ num, gen }); the explicit dest's first entry is one.
        const idx = await d.getPageIndex(explicit[0] as { num: number; gen: number });
        jumpTo(idx + 1);
      } catch {
        /* an unresolvable bookmark just does nothing */
      }
    },
    [jumpTo],
  );

  // --- Search inside: scan born-digital text (no OCR), capped so it can't run away --------------
  const runSearch = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const d = textDocRef.current ?? docRef.current; // the words, wherever they live
      const q = query.trim();
      if (!d || !q) {
        setResults(null);
        return;
      }
      const token = ++searchTokenRef.current; // supersede any in-flight search
      setSearching(true);
      setResults([]);
      setActiveMatch(null); // a fresh search drops any prior in-page highlight until a result is picked
      void (async () => {
        const found: { page: number; snippet: string; occurrence: number }[] = [];
        const needle = q; // matched case-insensitively via ciIndexOf against the ORIGINAL page text,
        // so hit offsets (and per-page occurrence indices) stay valid even for length-changing casefold
        for (let p = 1; p <= d.numPages; p += 1) {
          if (token !== searchTokenRef.current) return; // cancelled / superseded
          let text = '';
          let items: string[] = [];
          try {
            const pg = await d.getPage(p);
            const tc = await pg.getTextContent();
            // TextMarkedContent items have no `str`; keep only real text runs. We join WITHOUT a
            // separator for MATCHING — the SAME concatenation the text-layer highlighter indexes
            // into — so each hit's per-page `occurrence` index lines up with the span the
            // highlighter will select.
            items = tc.items.map((it) => ('str' in it ? it.str : ''));
            text = items.join('');
          } catch {
            continue;
          }
          // Offsets (in join('') space) where one text run ends and the next begins. pdf.js runs
          // often break at word/line edges with NO trailing space, so a raw slice fuses words
          // ("ran" + "close" → "ranclose"). For the DISPLAY snippet only we re-insert a single
          // space at any run boundary inside the window where neither side is already whitespace —
          // leaving the matched word itself intact — while match offsets stay in join('') space.
          const boundaries = new Set<number>();
          let acc = 0;
          for (const s of items) {
            acc += s.length;
            boundaries.add(acc);
          }
          const readable = (from: number, to: number, matchStart: number, matchLen: number): string => {
            let out = '';
            for (let k = from; k < to; k += 1) {
              const insideMatch = k > matchStart && k < matchStart + matchLen;
              if (
                k > from &&
                boundaries.has(k) &&
                !insideMatch &&
                !/\s$/.test(out) &&
                !/\s/.test(text[k])
              ) {
                out += ' ';
              }
              out += text[k];
            }
            return out.replace(/\s+/g, ' ').trim();
          };
          let idx = ciIndexOf(text, needle);
          let perPage = 0;
          while (idx !== -1 && found.length < SEARCH_MAX_HITS && perPage < SEARCH_MAX_PER_PAGE) {
            const start = Math.max(0, idx - 30);
            const end = Math.min(text.length, idx + needle.length + 30);
            const snippet =
              (start > 0 ? '… ' : '') +
              readable(start, end, idx, needle.length) +
              (end < text.length ? ' …' : '');
            found.push({ page: p, snippet, occurrence: perPage });
            perPage += 1;
            idx = ciIndexOf(text, needle, idx + needle.length);
          }
          if (found.length >= SEARCH_MAX_HITS) break;
        }
        if (token === searchTokenRef.current) {
          setSearchedQuery(q); // the term a result click will highlight
          setResults(found);
          setSearching(false);
        }
      })();
    },
    [query],
  );

  const togglePanel = (p: Exclude<Panel, null>) => setPanel((cur) => (cur === p ? null : p));

  const atStart = spread === 2 ? spreadLeft(page) <= 0 : page <= 1;
  const atEnd = spread === 2 ? spreadLeft(page) + 2 > numPages : page >= numPages;
  const spreadView = spread === 2 && numPages > 1;
  // Visual-adjustment filter, applied to the page stage ONLY (not the chrome).
  const pageFilter =
    brightness !== 100 || contrast !== 100
      ? `brightness(${brightness}%) contrast(${contrast}%)`
      : undefined;

  // The turning leaf (rendered once, inside whichever slot is turning). Its two faces are the pages
  // either side of the sheet; `data-run` holds through settle so the leaf keeps its landed frame
  // (back face) visible until the real canvases catch up — no flicker on commit.
  // Accessible name for a live page slot: the page it actually shows (a spread's left leaf is
  // spreadLeft(page), not the anchor), or "blank page" for the cover verso / trailing recto.
  const slotLabel = (n: number, withTitle: boolean) =>
    n < 1 || n > numPages
      ? 'blank page'
      : `${withTitle && title ? `${title} — ` : ''}page ${n}`;

  const leafEl = (
    <div
      className="pdf-leaf"
      data-run={flip?.phase === 'run' || flip?.phase === 'settle' || undefined}
      onAnimationEnd={onLeafAnimEnd}
    >
      <canvas ref={leafFrontRef} className="pdf-leaf-face pdf-leaf-front" />
      <canvas ref={leafBackRef} className="pdf-leaf-face pdf-leaf-back" />
      <div className="pdf-leaf-shade" aria-hidden />
    </div>
  );

  return (
    <div className="pdf-viewer" ref={containerRef} data-fullscreen={isFullscreen || undefined}>
      {/* Body: left icon menu + (optional) tool panel + the page stage. Toolbar comes AFTER. */}
      <div className="pdf-body">
        <nav className="pdf-leftmenu" aria-label="Reader tools" data-open={railOpen || undefined}>
          <button
            type="button"
            className="pdf-ico"
            data-more
            onClick={() => togglePanel('toc')}
            disabled={status !== 'ready'}
            aria-pressed={panel === 'toc'}
            aria-label="Table of contents"
            title="Table of contents"
          >
            <List size={19} aria-hidden />
          </button>
          <button
            type="button"
            className="pdf-ico"
            onClick={() => togglePanel('search')}
            disabled={status !== 'ready'}
            aria-pressed={panel === 'search'}
            aria-label="Search inside"
            title="Search inside"
          >
            <Search size={19} aria-hidden />
          </button>
          <button
            type="button"
            className="pdf-ico"
            data-more
            onClick={() => togglePanel('thumbs')}
            disabled={status !== 'ready'}
            aria-pressed={panel === 'thumbs'}
            aria-label="Thumbnails"
            title="Thumbnails"
          >
            <LayoutGrid size={19} aria-hidden />
          </button>
          <button
            type="button"
            className="pdf-ico"
            data-more
            onClick={() => togglePanel('downloads')}
            disabled={files.length === 0}
            aria-pressed={panel === 'downloads'}
            aria-label="Downloadable files"
            title="Downloadable files"
          >
            <Download size={19} aria-hidden />
          </button>
          <button
            type="button"
            className="pdf-ico"
            data-more
            onClick={() => togglePanel('adjust')}
            disabled={status !== 'ready'}
            aria-pressed={panel === 'adjust'}
            aria-label="Visual adjustments"
            title="Visual adjustments"
          >
            <SlidersHorizontal size={19} aria-hidden />
          </button>
          <button
            type="button"
            className="pdf-ico pdf-rail-more"
            onClick={() => setRailOpen((o) => !o)}
            aria-expanded={railOpen}
            aria-label={railOpen ? 'Fewer tools' : 'More tools'}
            title={railOpen ? 'Fewer tools' : 'More tools'}
          >
            <MoreHorizontal size={19} aria-hidden />
          </button>
        </nav>

        {panel && (
          <aside className="pdf-panel" data-panel={panel} aria-label="Tool panel">
            <div className="pdf-panel-head">
              <span className="pdf-panel-title">
                {panel === 'toc' && 'Table of contents'}
                {panel === 'search' && 'Search inside'}
                {panel === 'thumbs' && 'Thumbnails'}
                {panel === 'downloads' && 'Download'}
                {panel === 'adjust' && 'Visual adjustments'}
              </span>
              <button
                type="button"
                className="pdf-ico pdf-ico-sm"
                onClick={() => setPanel(null)}
                aria-label="Close panel"
                title="Close"
              >
                <X size={16} aria-hidden />
              </button>
            </div>
            <div className="pdf-panel-body">
              {panel === 'toc' && (
                <>
                  {tocState !== 'ready' && <p className="pdf-panel-note">Loading…</p>}
                  {tocState === 'ready' && (!toc || toc.length === 0) && (
                    <p className="pdf-panel-note">No table of contents.</p>
                  )}
                  {tocState === 'ready' && toc && toc.length > 0 && (
                    <TocTree items={toc} onPick={openDest} />
                  )}
                </>
              )}

              {panel === 'search' && (
                <>
                  <form className="pdf-search-form" onSubmit={runSearch}>
                    <input
                      className="pdf-search-input"
                      type="search"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Search this document…"
                      aria-label="Search inside the document"
                    />
                    <button type="submit" className="pdf-ico pdf-ico-sm" aria-label="Search" title="Search">
                      <Search size={16} aria-hidden />
                    </button>
                  </form>
                  {searching && <p className="pdf-panel-note">Searching…</p>}
                  {!searching && results && results.length === 0 && (
                    <p className="pdf-panel-note">No matches.</p>
                  )}
                  {results && results.length > 0 && (
                    <ul className="pdf-result-list">
                      {results.map((r, i) => (
                        <li key={`${r.page}-${i}`}>
                          <button
                            type="button"
                            className="pdf-result"
                            data-active={
                              (activeMatch &&
                                activeMatch.page === r.page &&
                                activeMatch.occurrence === r.occurrence) ||
                              undefined
                            }
                            onClick={() => {
                              // Focus this exact occurrence on its page, then navigate there; the
                              // text-layer + highlight effects paint it once the page is shown.
                              setActiveMatch({
                                query: searchedQuery,
                                page: r.page,
                                occurrence: r.occurrence,
                              });
                              jumpTo(r.page);
                            }}
                          >
                            <span className="pdf-result-page">p.{r.page}</span>
                            <span className="pdf-result-snippet">
                              {highlightSnippet(r.snippet, searchedQuery)}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}

              {panel === 'thumbs' && doc && numPages > 0 && (
                <div className="pdf-thumb-grid">
                  {Array.from({ length: numPages }, (_, i) => i + 1).map((n) => (
                    <PdfThumb key={n} pdf={doc} pageNumber={n} active={n === page} onSelect={jumpTo} />
                  ))}
                </div>
              )}

              {panel === 'downloads' && (
                <ul className="pdf-file-list">
                  {files.length === 0 && <li className="pdf-panel-note">No files.</li>}
                  {files.map((f) => (
                    <li key={f.name}>
                      {/* Real download origin (attachment) — intentionally NOT proxied via /serve. */}
                      <a className="pdf-file" href={f.href} download>
                        <span className="pdf-file-name">{f.label ?? f.name}</span>
                        <span className="pdf-file-meta">
                          {[f.label ? undefined : f.format, f.sizeLabel].filter(Boolean).join(' · ')}
                        </span>
                        {f.note && <span className="pdf-file-meta">{f.note}</span>}
                      </a>
                    </li>
                  ))}
                </ul>
              )}

              {panel === 'adjust' && (
                <div className="pdf-adjust">
                  <label className="pdf-adjust-row">
                    <span>Brightness</span>
                    <input
                      type="range"
                      min={50}
                      max={150}
                      value={brightness}
                      onChange={(e) => setBrightness(Number(e.target.value))}
                      aria-label="Brightness"
                    />
                    <span className="pdf-adjust-val">{brightness}%</span>
                  </label>
                  <label className="pdf-adjust-row">
                    <span>Contrast</span>
                    <input
                      type="range"
                      min={50}
                      max={150}
                      value={contrast}
                      onChange={(e) => setContrast(Number(e.target.value))}
                      aria-label="Contrast"
                    />
                    <span className="pdf-adjust-val">{contrast}%</span>
                  </label>
                  <label className="pdf-adjust-check">
                    <input
                      type="checkbox"
                      checked={showCrease}
                      onChange={(e) => setShowCrease(e.target.checked)}
                    />
                    <span>Center crease (two-page spread)</span>
                  </label>
                  <button
                    type="button"
                    className="pdf-reset"
                    onClick={() => {
                      setBrightness(100);
                      setContrast(100);
                      setShowCrease(false);
                    }}
                  >
                    <RotateCcw size={15} aria-hidden /> Reset
                  </button>
                </div>
              )}
            </div>
          </aside>
        )}

        <div className="pdf-stage" ref={stageRef} data-scroll={scrollMode || undefined}>
          {status === 'loading' && <p className="pdf-note">Loading document…</p>}
          {status === 'error' && (
            <p className="pdf-note pdf-error">
              This document could not be loaded. You can still download the file below.
            </p>
          )}

          {scrollMode && status === 'ready' && doc && (
            <PdfScrollPages
              pdf={doc}
              numPages={numPages}
              page={page}
              onPage={setPage}
              stageRef={stageRef}
              filter={pageFilter}
              title={title}
            />
          )}

          {/* The live page(s). Hidden (but still painted) while a turn's overlay is on top. */}
          <div
            className="pdf-pages"
            data-hidden={status !== 'ready' || scrollMode || undefined}
            data-spread={spreadView ? 'true' : undefined}
            data-crease={spreadView && showCrease ? 'true' : undefined}
            // Not while the turn is still being prepared: the pages stay on show until the overlay
            // has every face drawn, then the two change places in one step.
            data-flipping={flip && flip.phase !== 'prep' ? 'true' : undefined}
            data-lone={loneKind ?? undefined}
            data-lone-centered={isLone && loneCentered && !loneLeaving ? 'true' : undefined}
            data-lone-instant={isLone && loneInstant ? 'true' : undefined}
            style={
              {
                filter: pageFilter || undefined,
                '--lone-shift': `${loneKind === 'cover' ? -loneShift : loneShift}px`,
                '--pdf-lone-ms': `${LONE_SLIDE_MS}ms`,
              } as CSSProperties
            }
          >
            {/* Each page = a positioning slot wrapping its canvas + its selectable text overlay, so
                the text layer (absolute, inset:0) lands exactly on the canvas. */}
            <div className="pdf-page-slot">
              <canvas
                className="pdf-canvas"
                ref={canvasARef}
                role="img"
                aria-label={slotLabel(spreadView ? spreadLeft(page) : page, true)}
              />
              <div className="pdf-textlayer" ref={textLayerARef} />
            </div>
            <div className="pdf-page-slot" data-spread={spreadView ? 'true' : undefined}>
              <canvas
                className="pdf-canvas"
                ref={canvasBRef}
                role="img"
                aria-label={spreadView ? slotLabel(spreadLeft(page) + 1, false) : ''}
                data-spread={spreadView ? 'true' : undefined}
              />
              <div className="pdf-textlayer" ref={textLayerBRef} />
            </div>
          </div>

          {/* Page-turn overlay (only while a turn runs). The destination pages sit underneath; the
              leaf floats over the turning side and rotates about the spine. */}
          {flip && (
            <div
              className={`pdf-flip ${flipSpread ? 'pdf-flip-spread' : 'pdf-flip-single'}`}
              data-dir={flip.dir}
              data-phase={flip.phase}
              data-crease={flipSpread && showCrease ? 'true' : undefined}
              style={pageFilter ? { filter: pageFilter } : undefined}
              aria-hidden
            >
              {flipSpread ? (
                <>
                  <div className="pdf-flip-slot" data-slot="left">
                    <canvas ref={uLeftRef} className="pdf-flip-under" />
                    {flip.dir === 'prev' && leafEl}
                  </div>
                  <div className="pdf-flip-slot" data-slot="right">
                    <canvas ref={uRightRef} className="pdf-flip-under" />
                    {flip.dir === 'next' && leafEl}
                  </div>
                </>
              ) : (
                <div className="pdf-flip-slot" data-slot="single">
                  <canvas ref={uSingleRef} className="pdf-flip-under" />
                  {leafEl}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Toolbar at the BOTTOM (BookReader-style): scrubber + go-to on the left; paging / spread /
          zoom / fullscreen on the right. */}
      <div className="pdf-toolbar" role="toolbar" aria-label="Document controls">
        <div className="pdf-scrub">
          <form className="pdf-pageform" onSubmit={submitPage}>
            <input
              className="pdf-pageinput"
              type="text"
              inputMode="numeric"
              value={pageInput}
              onChange={(e) => setPageInput(e.target.value.replace(/[^\d]/g, ''))}
              aria-label="Page number"
              disabled={status !== 'ready'}
            />
            <span className="pdf-pagecount">{status === 'ready' ? `/ ${numPages}` : '/ …'}</span>
          </form>
          <input
            className="pdf-slider"
            type="range"
            min={1}
            max={Math.max(1, numPages)}
            value={Math.min(page, numPages || 1)}
            onChange={(e) => jumpTo(Number(e.target.value))}
            disabled={status !== 'ready' || numPages <= 1}
            aria-label="Page slider"
            style={
              {
                // Filled portion of the track, left of the dot (progress to the current page).
                '--pct': `${
                  numPages > 1 ? ((Math.min(page, numPages) - 1) / (numPages - 1)) * 100 : 0
                }%`,
              } as CSSProperties
            }
          />
        </div>

        <div className="pdf-tools">
          <div className="pdf-tool-group">
            <button
              type="button"
              className="pdf-ico"
              onClick={goPrev}
              disabled={status !== 'ready' || atStart}
              aria-label="Previous page"
              title="Previous page"
            >
              <ChevronLeft size={19} aria-hidden />
            </button>
            <button
              type="button"
              className="pdf-ico"
              onClick={goNext}
              disabled={status !== 'ready' || numPages <= 1}
              aria-label={atEnd ? 'Back to the first page' : 'Next page'}
              title={atEnd ? 'Back to the first page' : 'Next page'}
            >
              <ChevronRight size={19} aria-hidden />
            </button>
          </div>

          <span className="pdf-sep" aria-hidden />

          <div className="pdf-tool-group">
            <button
              type="button"
              className="pdf-ico"
              onClick={() => setSpreadMode(1)}
              disabled={status !== 'ready'}
              aria-pressed={spread === 1}
              aria-label="One page"
              title="One page"
            >
              <Square size={18} aria-hidden />
            </button>
            <button
              type="button"
              className="pdf-ico"
              onClick={() => setSpreadMode(2)}
              disabled={status !== 'ready'}
              aria-pressed={spread === 2}
              aria-label="Two-page spread"
              title="Two-page spread"
            >
              <BookOpen size={18} aria-hidden />
            </button>
          </div>

          <span className="pdf-sep" aria-hidden data-zoom />

          <div className="pdf-tool-group" data-zoom>
            <button
              type="button"
              className="pdf-ico"
              onClick={zoomOut}
              disabled={status !== 'ready'}
              aria-label="Zoom out"
              title="Zoom out"
            >
              <ZoomOut size={18} aria-hidden />
            </button>
            <button
              type="button"
              className="pdf-ico"
              onClick={() => setFitWidth(true)}
              disabled={status !== 'ready'}
              aria-pressed={fitWidth}
              aria-label="Fit width"
              title="Fit width"
            >
              <MoveHorizontal size={18} aria-hidden />
            </button>
            <button
              type="button"
              className="pdf-ico"
              onClick={zoomIn}
              disabled={status !== 'ready'}
              aria-label="Zoom in"
              title="Zoom in"
            >
              <ZoomIn size={18} aria-hidden />
            </button>
          </div>

          <span className="pdf-sep" aria-hidden />

          <button
            type="button"
            className="pdf-ico"
            onClick={toggleFullscreen}
            disabled={status !== 'ready'}
            aria-pressed={isFullscreen}
            aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
            title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
          >
            {isFullscreen ? <Minimize size={18} aria-hidden /> : <Maximize size={18} aria-hidden />}
          </button>
        </div>
      </div>
    </div>
  );
}

/** How far beyond the visible part of the column pages are kept drawn, in screens. */
const SCROLL_KEEP_SCREENS = 1.5;

/**
 * Every page in one column, to scroll through (one page at a time on a phone).
 *
 * Each page has its place from the start, at the document's page shape, so the column's length and
 * every page's position are known before anything is drawn. Pages are drawn as they come near the
 * visible part and let go once well past it, so a long book costs no more than a short one. The
 * page counted as current is the one under a line a third of the way down; moving it from outside
 * (next, previous, the page box, a search result) scrolls the column there.
 */
function PdfScrollPages({
  pdf,
  numPages,
  page,
  onPage,
  stageRef,
  filter,
  title,
}: {
  pdf: PDFDocumentProxy;
  numPages: number;
  page: number;
  onPage: (n: number) => void;
  stageRef: React.RefObject<HTMLDivElement | null>;
  filter?: string;
  title?: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  /** Width over height of a page, from the first one, for places not yet drawn. */
  const [shape, setShape] = useState<number | null>(null);
  const [near, setNear] = useState<Set<number>>(() => new Set([page]));
  const [width, setWidth] = useState(0);
  /** The page this column last said it was on, so a change from outside can be told apart. */
  const saidRef = useRef(0);
  /** While a scroll we started is under way: its destination. Nothing is reported until it arrives. */
  const headingRef = useRef<{ page: number; until: number } | null>(null);

  useEffect(() => {
    let off = false;
    void pdf
      .getPage(1)
      .then((p) => {
        const v = p.getViewport({ scale: 1 });
        if (!off) setShape(v.width / v.height);
      })
      .catch(() => {
        if (!off) setShape(0.7);
      });
    return () => {
      off = true;
    };
  }, [pdf]);

  // The column's width, kept current (turning the phone, the address bar sliding away).
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () => setWidth(Math.floor(list.clientWidth));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(list);
    return () => ro.disconnect();
  }, [shape]);

  // Which pages are near the visible part, and which one is current.
  useEffect(() => {
    const stage = stageRef.current;
    const list = listRef.current;
    if (!stage || !list || shape === null) return;
    let frame = 0;
    const look = () => {
      frame = 0;
      const slots = list.children;
      const top = stage.scrollTop;
      const tall = stage.clientHeight;
      const from = top - tall * SCROLL_KEEP_SCREENS;
      const to = top + tall * (1 + SCROLL_KEEP_SCREENS);
      const line = top + tall / 3;
      const next = new Set<number>();
      let current = 1;
      for (let i = 0; i < slots.length; i += 1) {
        const el = slots[i] as HTMLElement;
        const a = el.offsetTop;
        const b = a + el.offsetHeight;
        if (b >= from && a <= to) next.add(i + 1);
        if (a <= line) current = i + 1;
        if (a > to) break;
      }
      setNear((old) => (old.size === next.size && [...next].every((n) => old.has(n)) ? old : next));
      const heading = headingRef.current;
      if (heading) {
        if (current === heading.page || Date.now() > heading.until) headingRef.current = null;
        else return;
      }
      if (current !== saidRef.current) {
        saidRef.current = current;
        onPage(current);
      }
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(look);
    };
    stage.addEventListener('scroll', onScroll, { passive: true });
    look();
    return () => {
      stage.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [stageRef, shape, width, numPages, onPage]);

  // The page was changed from outside: go there. One page away glides; further jumps straight.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const list = listRef.current;
    if (!stage || !list || shape === null || !width) return;
    if (page === saidRef.current) return;
    const el = list.children[page - 1] as HTMLElement | undefined;
    if (!el) return;
    const first = saidRef.current === 0;
    const still =
      typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const glide = !first && !still && Math.abs(page - saidRef.current) === 1;
    saidRef.current = page;
    headingRef.current = { page, until: Date.now() + (glide ? 1200 : 200) };
    stage.scrollTo({ top: page === 1 ? 0 : el.offsetTop - 4, behavior: glide ? 'smooth' : 'auto' });
  }, [page, stageRef, shape, width]);

  return (
    <div className="pdf-scroll" ref={listRef} style={filter ? { filter } : undefined}>
      {shape !== null &&
        Array.from({ length: numPages }, (_, i) => i + 1).map((n) => (
          <PdfScrollPage
            key={n}
            pdf={pdf}
            pageNumber={n}
            shape={shape}
            width={width}
            draw={near.has(n)}
            label={`${title ? `${title} — ` : ''}page ${n}`}
          />
        ))}
    </div>
  );
}

/** One page's place in the scrolling column; drawn while `draw` is set. */
function PdfScrollPage({
  pdf,
  pageNumber,
  shape,
  width,
  draw,
  label,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  shape: number;
  width: number;
  draw: boolean;
  label: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  /** This page's own shape once it has been opened (pages of one book can differ). */
  const [own, setOwn] = useState<number | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!draw || !width) {
      // Well out of sight: give the picture back. Its place keeps its size.
      canvas.width = 0;
      canvas.height = 0;
      delete canvas.dataset.drawn;
      return;
    }
    let cancelled = false;
    const tasks: RenderTask[] = [];
    void (async () => {
      try {
        const pg = await pdf.getPage(pageNumber);
        if (cancelled) return;
        const base = pg.getViewport({ scale: 1 });
        setOwn(base.width / base.height);
        const viewport = pg.getViewport({ scale: width / base.width });
        const dpr = window.devicePixelRatio || 1;
        const drawn = await drawPageOffscreen(pg, viewport, dpr, tasks, true);
        if (!drawn) return;
        const ctx = canvas.getContext('2d');
        if (cancelled || !ctx) {
          dropDrawn(drawn);
          return;
        }
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        putDrawn(ctx, drawn, canvas);
        canvas.dataset.drawn = 'true';
      } catch {
        /* cancelled, or a page that cannot be drawn: its place stays empty */
      }
    })();
    return () => {
      cancelled = true;
      for (const t of tasks) {
        try {
          t.cancel();
        } catch {
          /* already finished */
        }
      }
    };
  }, [pdf, pageNumber, draw, width]);

  return (
    <div className="pdf-scroll-page" style={{ aspectRatio: String(own ?? shape) }}>
      <canvas ref={canvasRef} role="img" aria-label={label} />
    </div>
  );
}

/**
 * The table-of-contents tree. Recurses through nested outline items, indenting each level; a click
 * resolves the item's destination to a page and jumps there.
 */
function TocTree({
  items,
  onPick,
  depth = 0,
}: {
  items: OutlineNode[];
  onPick: (dest: string | unknown[] | null) => void;
  depth?: number;
}) {
  return (
    <ul className="pdf-toc" data-depth={depth}>
      {items.map((it, i) => (
        <li key={`${depth}-${i}`}>
          <button
            type="button"
            className="pdf-toc-item"
            style={{ paddingLeft: `${8 + depth * 12}px` }}
            onClick={() => onPick(it.dest)}
          >
            {it.title || 'Untitled'}
          </button>
          {it.items && it.items.length > 0 && (
            <TocTree items={it.items} onPick={onPick} depth={depth + 1} />
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * One thumbnail in the page rail. LAZY: the page is only rendered once the thumbnail scrolls near
 * the viewport (IntersectionObserver), so a long document doesn't render every page up front.
 */
function PdfThumb({
  pdf,
  pageNumber,
  active,
  onSelect,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  active: boolean;
  onSelect: (n: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || rendered) return;
    let cancelled = false;
    let task: RenderTask | null = null;

    const render = () => {
      void (async () => {
        try {
          const page = await pdf.getPage(pageNumber);
          if (cancelled) return;
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: THUMB_WIDTH / base.width });
          const ctx = canvas.getContext('2d');
          if (!ctx) return;
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          task = page.render({ canvasContext: ctx, viewport });
          await task.promise;
          if (!cancelled) setRendered(true);
        } catch {
          /* a thumbnail that fails to render just stays blank — never breaks the reader */
        }
      })();
    };

    if (typeof IntersectionObserver === 'undefined') {
      render();
      return () => {
        cancelled = true;
      };
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          render();
        }
      },
      { rootMargin: '300px' },
    );
    io.observe(canvas);
    return () => {
      cancelled = true;
      io.disconnect();
      try {
        task?.cancel();
      } catch {
        /* best-effort */
      }
    };
  }, [pdf, pageNumber, rendered]);

  return (
    <button
      type="button"
      className="pdf-thumb"
      data-active={active || undefined}
      aria-current={active ? 'page' : undefined}
      aria-label={`Go to page ${pageNumber}`}
      onClick={() => onSelect(pageNumber)}
    >
      <canvas className="pdf-thumb-canvas" ref={canvasRef} />
      <span className="pdf-thumb-num">{pageNumber}</span>
    </button>
  );
}

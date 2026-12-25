/**
 * Where a page's pictures meet, and how to draw the page so the meeting does not show.
 *
 * Many PDFs store a page as several pictures laid edge to edge (strips of a scan, tiles of an
 * export). Each is drawn on its own. When the edge two of them share falls part-way through a
 * pixel, each covers only part of that pixel row and the white paper underneath shows between
 * them: a thin light line across the page that is not in the document. The cure is to draw the
 * page at a size, and with a nudge, that puts every shared edge exactly on a pixel boundary, and
 * then scale the finished drawing to the screen.
 *
 * Pure functions: no pdf.js import, so they can be tested without a browser.
 */

/** A 2D transform as PDF writes it: [a, b, c, d, e, f]. */
export type Matrix = readonly number[];

/** The drawing-step codes this module needs, as pdf.js numbers them (`pdfjs.OPS`). */
export interface JoinOps {
  save: number;
  restore: number;
  transform: number;
  paintFormXObjectBegin: number;
  paintFormXObjectEnd: number;
  paintImageXObject: number;
  paintInlineImageXObject: number;
  paintImageMaskXObject: number;
}

/** Shared picture edges, in the units of the transform they were measured with. */
export interface Joins {
  /** Positions across the page of edges two pictures share side by side. */
  x: number[];
  /** Positions down the page of edges two pictures share one above the other. */
  y: number[];
}

/** How close two edges must be to count as shared, and how much the pictures must run alongside. */
const TOUCH = 0.5;
const ALONGSIDE = 4;
/** Pages with more pictures than this are not examined (pairing them all would be slow). */
const MAX_PICTURES = 400;

function mul(m: Matrix, n: Matrix): number[] {
  return [
    m[0]! * n[0]! + m[2]! * n[1]!,
    m[1]! * n[0]! + m[3]! * n[1]!,
    m[0]! * n[2]! + m[2]! * n[3]!,
    m[1]! * n[2]! + m[3]! * n[3]!,
    m[0]! * n[4]! + m[2]! * n[5]! + m[4]!,
    m[1]! * n[4]! + m[3]! * n[5]! + m[5]!,
  ];
}

function isMatrix(v: unknown): v is Matrix {
  return (
    (Array.isArray(v) || ArrayBuffer.isView(v)) &&
    (v as ArrayLike<unknown>).length >= 6 &&
    Array.from(v as ArrayLike<unknown>)
      .slice(0, 6)
      .every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

/**
 * The edges pictures share on a page, from the page's list of drawing steps.
 *
 * `base` is the page-to-screen transform the positions are wanted in (a viewport's `transform`).
 * Only upright pictures count: a rotated one has no pixel row to line up with.
 */
export function imageJoins(
  fnArray: ArrayLike<number>,
  argsArray: ArrayLike<unknown>,
  ops: JoinOps,
  base: Matrix,
): Joins {
  let ctm: number[] = Array.from(base).slice(0, 6);
  const stack: number[][] = [];
  const rects: [number, number, number, number][] = [];
  for (let i = 0; i < fnArray.length; i += 1) {
    const fn = fnArray[i];
    const args = argsArray[i] as unknown[] | null | undefined;
    if (fn === ops.save) {
      stack.push(ctm);
    } else if (fn === ops.restore || fn === ops.paintFormXObjectEnd) {
      ctm = stack.pop() ?? ctm;
    } else if (fn === ops.transform) {
      if (isMatrix(args)) ctm = mul(ctm, args);
    } else if (fn === ops.paintFormXObjectBegin) {
      stack.push(ctm);
      const m = args?.[0];
      if (isMatrix(m)) ctm = mul(ctm, m);
    } else if (
      fn === ops.paintImageXObject ||
      fn === ops.paintInlineImageXObject ||
      fn === ops.paintImageMaskXObject
    ) {
      const [a, b, c, d, e, f] = ctm as [number, number, number, number, number, number];
      const upright =
        (Math.abs(b) < 1e-6 && Math.abs(c) < 1e-6) || (Math.abs(a) < 1e-6 && Math.abs(d) < 1e-6);
      if (!upright) continue;
      // A picture fills the unit square; its far corner is the transform of (1, 1).
      const x2 = a + c + e;
      const y2 = b + d + f;
      rects.push([Math.min(e, x2), Math.min(f, y2), Math.max(e, x2), Math.max(f, y2)]);
      if (rects.length > MAX_PICTURES) return { x: [], y: [] };
    }
  }
  const x: number[] = [];
  const y: number[] = [];
  for (const A of rects) {
    for (const B of rects) {
      if (A === B) continue;
      // B directly below A, the two running alongside for a real stretch.
      if (Math.abs(A[3] - B[1]) < TOUCH && Math.min(A[2], B[2]) - Math.max(A[0], B[0]) > ALONGSIDE) {
        y.push(A[3], B[1]);
      }
      if (Math.abs(A[2] - B[0]) < TOUCH && Math.min(A[3], B[3]) - Math.max(A[1], B[1]) > ALONGSIDE) {
        x.push(A[2], B[0]);
      }
    }
  }
  return { x, y };
}

/** A scale and a nudge for one direction, and how far off a pixel boundary the worst edge is left. */
export interface JoinFit {
  scale: number;
  shift: number;
  miss: number;
}

/**
 * The scale at or a little above `want` (never above `most`, unless `want` already is), with a
 * nudge of under one pixel, that puts every edge in `edges` nearest a pixel boundary. With no
 * edges: `want`, no nudge.
 */
export function fitJoins(edges: readonly number[], want: number, most = want * 1.35): JoinFit {
  if (edges.length === 0 || !(want > 0)) return { scale: want, shift: 0, miss: 0 };
  const top = Math.max(want, Math.min(want * 1.35, most));
  const STEPS = 3000;
  let best: JoinFit | null = null;
  for (let k = 0; k <= STEPS; k += 1) {
    const scale = want + ((top - want) * k) / STEPS;
    const first = edges[0]! * scale;
    const shift = Math.ceil(first) - first;
    let miss = 0;
    for (const e of edges) {
      const v = e * scale + shift;
      miss = Math.max(miss, Math.abs(v - Math.round(v)));
    }
    if (!best || miss < best.miss - 1e-9) best = { scale, shift, miss };
    if (miss < 0.002 || top === want) break;
  }
  return best!;
}

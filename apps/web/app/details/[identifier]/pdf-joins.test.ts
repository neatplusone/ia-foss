import { describe, expect, it } from 'vitest';
import { fitJoins, imageJoins, type JoinOps } from './pdf-joins';

const OPS: JoinOps = {
  save: 1,
  restore: 2,
  transform: 3,
  paintFormXObjectBegin: 4,
  paintFormXObjectEnd: 5,
  paintImageXObject: 6,
  paintInlineImageXObject: 7,
  paintImageMaskXObject: 8,
};
/** A page 600 x 800 with the origin at the bottom left, as PDF has it, shown top down. */
const BASE = [1, 0, 0, -1, 0, 800];

/** `q  w 0 0 h x y cm  Do  Q` for each picture. */
function page(pictures: [number, number, number, number][]) {
  const fn: number[] = [];
  const args: unknown[] = [];
  for (const [x, y, w, h] of pictures) {
    fn.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
    args.push(null, [w, 0, 0, h, x, y], ['img'], null);
  }
  return { fn, args };
}

describe('imageJoins', () => {
  it('finds the edges stacked strips share, measured down the page', () => {
    const { fn, args } = page([
      [0, 400.3, 600, 399.7],
      [0, 0.6, 600, 399.7],
      [0, 0, 600, 0.6],
    ]);
    const j = imageJoins(fn, args, OPS, BASE);
    expect(j.x).toEqual([]);
    expect([...new Set(j.y.map((v) => v.toFixed(1)))].sort()).toEqual(['399.7', '799.4']);
  });

  it('finds side-by-side edges, and ignores pictures that do not touch or are turned', () => {
    const side = page([
      [0, 0, 300, 800],
      [300, 0, 300, 800],
    ]);
    expect(new Set(imageJoins(side.fn, side.args, OPS, BASE).x)).toEqual(new Set([300]));
    const apart = page([
      [0, 0, 600, 300],
      [0, 500, 600, 300],
    ]);
    expect(imageJoins(apart.fn, apart.args, OPS, BASE)).toEqual({ x: [], y: [] });
    const turned = imageJoins(
      [OPS.transform, OPS.paintImageXObject, OPS.transform, OPS.paintImageXObject],
      [[300, 300, -300, 300, 0, 0], [], [1, 0, 0, 1, 0, 1], []],
      OPS,
      BASE,
    );
    expect(turned).toEqual({ x: [], y: [] });
  });

  it('follows nested groups and survives odd input', () => {
    const j = imageJoins(
      [OPS.paintFormXObjectBegin, OPS.transform, OPS.paintImageXObject, OPS.paintFormXObjectEnd, OPS.transform, OPS.paintImageXObject, OPS.restore],
      [[[1, 0, 0, 1, 0, 400], [0, 0, 1, 1]], [600, 0, 0, 400, 0, 0], [], null, [600, 0, 0, 400, 0, 0], [], null],
      OPS,
      BASE,
    );
    expect(new Set(j.y)).toEqual(new Set([400]));
    expect(imageJoins([OPS.transform, OPS.paintImageXObject], [['x'], null], OPS, BASE)).toEqual({ x: [], y: [] });
  });
});

describe('fitJoins', () => {
  it('leaves the scale alone when there is nothing to line up', () => {
    expect(fitJoins([], 2)).toEqual({ scale: 2, shift: 0, miss: 0 });
  });

  it('puts every shared edge on a pixel boundary, at or just above the wanted scale', () => {
    for (const want of [1, 1.25, 2, 3]) {
      for (const edges of [[428.449, 856.898], [428.449, 854.021], [681.37], [100.2, 333.9, 512.45]]) {
        const fit = fitJoins(edges, want);
        expect(fit.scale).toBeGreaterThanOrEqual(want);
        expect(fit.scale).toBeLessThanOrEqual(want * 1.35 + 1e-9);
        expect(fit.shift).toBeGreaterThanOrEqual(0);
        expect(fit.shift).toBeLessThan(1);
        for (const e of edges) {
          const v = e * fit.scale + fit.shift;
          expect(Math.abs(v - Math.round(v)), `${want} ${edges.join(',')}`).toBeLessThan(0.03);
        }
      }
    }
  });

  it('never goes above the most allowed, nudging only', () => {
    const fit = fitJoins([428.449], 2, 1.5);
    expect(fit.scale).toBe(2);
    expect(fit.miss).toBeLessThan(1e-6);
  });
});

'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import type { SiteNode } from '../lib/wayback-views';

/** Site Map tab (archive.org parity). The host's captured URLs as a path hierarchy, built over our
 *  own `/cdx` prefix feed, in two views the viewer can toggle between:
 *   - Tree: a nested, indented folder list (clear at any scale, the default).
 *   - Sunburst: archive.org's radial site map — the root at the centre, each ring a path depth, arc
 *     width by how many captures live in that subtree. Hover shows the URL; click opens its calendar.
 *  The sunburst is hand-drawn SVG (no chart library) so the self-host bundle stays lean and offline. */

const stripScheme = (u: string) => u.replace(/^https?:\/\//i, '');

/* ---------------------------------- Tree view ---------------------------------- */

function TreeNode({ node, depth }: { node: SiteNode; depth: number }) {
  const isFolder = node.children.length > 0;
  return (
    <li className="wb-tree-node">
      <div className="wb-tree-row" style={{ paddingLeft: `${depth * 18}px` }}>
        <span className={`wb-tree-seg${isFolder ? ' folder' : ''}`}>
          {isFolder ? '▸ ' : ''}
          {node.fullUrl ? (
            <Link href={`/web/*/${stripScheme(node.fullUrl)}`} title="View capture calendar">
              {node.segment}
            </Link>
          ) : (
            node.segment
          )}
        </span>
        <span className="wb-tree-n">
          {node.subtreeCaptures.toLocaleString()} capture{node.subtreeCaptures === 1 ? '' : 's'}
        </span>
      </div>
      {isFolder ? (
        <ul className="wb-tree">
          {node.children.map((c) => (
            <TreeNode key={c.segment} node={c} depth={depth + 1} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function SiteTree({ host, tree }: { host: string; tree: SiteNode }) {
  return (
    <ul className="wb-tree wb-tree-root">
      <li className="wb-tree-node">
        <div className="wb-tree-row">
          <span className="wb-tree-seg folder">
            {tree.fullUrl ? (
              <Link href={`/web/*/${stripScheme(tree.fullUrl)}`}>{host}/</Link>
            ) : (
              `${host}/`
            )}
          </span>
          <span className="wb-tree-n">{tree.subtreeCaptures.toLocaleString()} captures</span>
        </div>
        <ul className="wb-tree">
          {tree.children.map((c) => (
            <TreeNode key={c.segment} node={c} depth={1} />
          ))}
        </ul>
      </li>
    </ul>
  );
}

/* -------------------------------- Sunburst view -------------------------------- */

const MAX_DEPTH = 6; // deeper paths are folded into their ancestor ring
const CENTER_R = 46;
const RING_W = 36;
const PAD = 8;
/** Ring hues keyed by top-level branch; arcs lighten as depth grows. */
const HUES = [210, 145, 28, 350, 275, 190, 48, 320];

interface Arc {
  node: SiteNode;
  depth: number;
  a0: number; // radians, 0 = top, clockwise
  a1: number;
  branch: number; // index of the depth-1 ancestor → hue
  path: string; // host-relative display path
}

/** Point on a circle centred at (c,c), radius r, angle a (0 = 12 o'clock, clockwise). */
function pt(c: number, r: number, a: number): [number, number] {
  return [c + r * Math.sin(a), c - r * Math.cos(a)];
}

/** SVG path for an annular sector (ri→ro, a0→a1) centred at (c,c). Clamps an exactly-full ring
 *  just under 360° so the single arc command doesn't degenerate. */
function sectorPath(c: number, ri: number, ro: number, a0: number, a1: number): string {
  let span = a1 - a0;
  if (span >= 2 * Math.PI) span = 2 * Math.PI - 0.0001;
  const end = a0 + span;
  const large = span > Math.PI ? 1 : 0;
  const [xo0, yo0] = pt(c, ro, a0);
  const [xo1, yo1] = pt(c, ro, end);
  const [xi1, yi1] = pt(c, ri, end);
  const [xi0, yi0] = pt(c, ri, a0);
  return (
    `M${xo0.toFixed(2)},${yo0.toFixed(2)}` +
    `A${ro},${ro} 0 ${large} 1 ${xo1.toFixed(2)},${yo1.toFixed(2)}` +
    `L${xi1.toFixed(2)},${yi1.toFixed(2)}` +
    `A${ri},${ri} 0 ${large} 0 ${xi0.toFixed(2)},${yi0.toFixed(2)}Z`
  );
}

function layoutArcs(root: SiteNode, host: string): Arc[] {
  const arcs: Arc[] = [];
  const walk = (node: SiteNode, depth: number, a0: number, a1: number, branch: number, path: string) => {
    if (depth > 0) arcs.push({ node, depth, a0, a1, branch, path });
    if (depth >= MAX_DEPTH || node.children.length === 0) return;
    const total = node.children.reduce((s, c) => s + Math.max(c.subtreeCaptures, 1), 0) || 1;
    let a = a0;
    node.children.forEach((c, i) => {
      const span = (Math.max(c.subtreeCaptures, 1) / total) * (a1 - a0);
      walk(c, depth + 1, a, a + span, depth === 0 ? i : branch, `${path}/${c.segment}`);
      a += span;
    });
  };
  walk(root, 0, 0, 2 * Math.PI, 0, host);
  return arcs;
}

function arcFill(arc: Arc): string {
  const hue = HUES[arc.branch % HUES.length]!;
  const light = Math.min(42 + (arc.depth - 1) * 8, 74);
  return `hsl(${hue} 58% ${light}%)`;
}

function SiteSunburst({ host, tree }: { host: string; tree: SiteNode }) {
  const router = useRouter();
  const arcs = useMemo(() => layoutArcs(tree, host), [tree, host]);
  const [hover, setHover] = useState<Arc | null>(null);

  // Size the canvas to the deepest ring actually present — a shallow tree gets a small, tight
  // sunburst instead of a big square with empty margins.
  const maxDepth = arcs.reduce((m, a) => Math.max(m, a.depth), 0);
  const outerR = CENTER_R + maxDepth * RING_W;
  const size = 2 * outerR + 2 * PAD;
  const cx = size / 2;

  const open = (node: SiteNode) => {
    if (node.fullUrl) router.push(`/web/*/${stripScheme(node.fullUrl)}`);
  };

  const label = hover ?? null;

  return (
    <div className="wb-sun">
      <div className="wb-sun-label" aria-live="polite">
        {label ? (
          <>
            <span className="wb-sun-label-url">{label.path}</span>
            <span className="wb-sun-label-n">
              {label.node.subtreeCaptures.toLocaleString()} capture
              {label.node.subtreeCaptures === 1 ? '' : 's'}
              {label.node.fullUrl ? ' · click to open calendar' : ''}
            </span>
          </>
        ) : (
          <>
            <span className="wb-sun-label-url">{host}/</span>
            <span className="wb-sun-label-n">
              {tree.subtreeCaptures.toLocaleString()} captures · hover a segment
            </span>
          </>
        )}
      </div>

      <svg
        className="wb-sun-svg"
        viewBox={`0 0 ${size} ${size}`}
        style={{ maxWidth: `${Math.min(size, 560)}px` }}
        role="img"
        aria-label={`Radial site map of ${host}`}
      >
        {arcs.map((arc, i) => {
          const ri = CENTER_R + (arc.depth - 1) * RING_W;
          const ro = ri + RING_W;
          const clickable = Boolean(arc.node.fullUrl);
          return (
            <path
              key={`${arc.path}-${i}`}
              d={sectorPath(cx, ri, ro, arc.a0, arc.a1)}
              fill={arcFill(arc)}
              className={`wb-sun-arc${clickable ? ' is-url' : ''}${hover === arc ? ' is-hover' : ''}`}
              onMouseEnter={() => setHover(arc)}
              onMouseLeave={() => setHover((h) => (h === arc ? null : h))}
              onClick={() => open(arc.node)}
            >
              <title>
                {arc.path} — {arc.node.subtreeCaptures.toLocaleString()} captures
              </title>
            </path>
          );
        })}

        {/* Root hub */}
        <circle
          cx={cx}
          cy={cx}
          r={CENTER_R}
          className={`wb-sun-hub${tree.fullUrl ? ' is-url' : ''}`}
          onMouseEnter={() => setHover(null)}
          onClick={() => open(tree)}
        />
        <text x={cx} y={cx} className="wb-sun-hub-text" textAnchor="middle" dominantBaseline="central">
          {host.length > 14 ? `${host.slice(0, 13)}…` : host}
        </text>
      </svg>
    </div>
  );
}

/* --------------------------------- Container ---------------------------------- */

export function WaybackSiteMap({ host, tree }: { host: string; tree: SiteNode }) {
  const [view, setView] = useState<'tree' | 'sunburst'>('tree');
  const empty = tree.subtreeCaptures === 0;

  return (
    <div className="wb-sitemap">
      <div className="wb-sum-host" title={host}>
        <span className="k">host</span>
        <span className="v">{host}</span>
      </div>
      <p className="wb-sm-intro">
        Every captured URL under this host as a path hierarchy — the root at the centre (or top), each
        level a deeper path segment, sized by how many captures live beneath it.
      </p>

      {empty ? (
        <p className="notice">No captures found under this host.</p>
      ) : (
        <>
          <div className="wb-sm-toggle" role="tablist" aria-label="Site map view">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'tree'}
              className={view === 'tree' ? 'is-active' : ''}
              onClick={() => setView('tree')}
            >
              Tree
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'sunburst'}
              className={view === 'sunburst' ? 'is-active' : ''}
              onClick={() => setView('sunburst')}
            >
              Sunburst
            </button>
          </div>

          {view === 'tree' ? (
            <SiteTree host={host} tree={tree} />
          ) : (
            <SiteSunburst host={host} tree={tree} />
          )}
        </>
      )}
    </div>
  );
}

'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { groupByFormat } from './download-options';

/** A file ready to list: its item-relative path, format label, a precomputed download-origin URL,
 *  and a human-readable size (built server-side so the download/service origins are resolved there). */
export interface DownloadFile {
  /** Item-relative path — also the display name and the group's extension fallback. */
  name: string;
  format?: string;
  /** Download-origin URL (attachment), precomputed by the server component. */
  href: string;
  /** Human-readable size (e.g. `108K`), or '' when unknown. */
  sizeLabel: string;
}

export interface DownloadOptionsProps {
  files: DownloadFile[];
  /** Total file count — the "SHOW ALL — N Files" figure. */
  totalFiles: number;
  /** Count of original (non-derivative) files — the "· M Original" figure. */
  originalFiles: number;
  /** `/download/{identifier}` — the full browsable file list. */
  browseHref: string;
  /** `/compress/{identifier}` — present only when ZIP download is enabled AND an original exists. */
  zipHref?: string;
  /** The item's MP3 playlist (archive.org's "VBR M3U" row) — present only for an item with audio tracks. */
  playlistHref?: string;
}

/** Just the leaf of an item-relative path, for the per-file display name. */
function leafOf(name: string): string {
  return name.split('/').pop() || name;
}

/**
 * The "DOWNLOAD OPTIONS" sidebar box (archive.org-style). Collapsed, it lists the item's files
 * grouped by format — each row a button showing "FORMAT" + "{n} file(s)". Clicking a format expands
 * it IN PLACE: the header becomes "{FORMAT} FILES" with a "↰ Back" button, and each file is a direct
 * download link with its size. A persistent bottom row links to the full /download browser
 * ("SHOW ALL — N Files · M Original"), and — only when the operator enabled it — a ZIP link.
 */
export function DownloadOptions({
  files,
  totalFiles,
  originalFiles,
  browseHref,
  zipHref,
  playlistHref,
}: DownloadOptionsProps) {
  const groups = useMemo(() => groupByFormat(files), [files]);
  const [openFormat, setOpenFormat] = useState<string | null>(null);

  const active = openFormat ? groups.find((g) => g.format === openFormat) ?? null : null;

  return (
    <div className="side-box">
      <div className="dl-head">
        {active ? (
          <>
            <button type="button" className="dl-back" onClick={() => setOpenFormat(null)}>
              <span aria-hidden>↰</span> Back
            </button>
            <h4>{active.format} files</h4>
          </>
        ) : (
          <h4>Download options</h4>
        )}
      </div>

      {active ? (
        <ul className="dl-files">
          {active.files.map((f) => (
            <li key={f.href}>
              <a className="dl-file" href={f.href} title={f.name}>
                {leafOf(f.name)}
              </a>
              {f.sizeLabel && <span className="dl-size">{f.sizeLabel}</span>}
            </li>
          ))}
        </ul>
      ) : (
        <ul className="dl-groups">
          {groups.map((g) => (
            <li key={g.format}>
              <button
                type="button"
                className="dl-format"
                onClick={() => setOpenFormat(g.format)}
                aria-expanded={false}
              >
                {g.format}
              </button>
              <span className="dl-count">
                {g.files.length} {g.files.length === 1 ? 'file' : 'files'}
              </span>
            </li>
          ))}
          {/* archive.org's "VBR M3U": not a stored file but a playlist of the item's tracks, made
             when asked for, that a music player opens to play the whole item in order. */}
          {playlistHref && (
            <li>
              <a className="dl-format" href={playlistHref} title="A playlist of this item's tracks">
                VBR M3U
              </a>
              <span className="dl-count">1 file</span>
            </li>
          )}
        </ul>
      )}

      <div className="dl-showall">
        <Link className="dl-showall-link" href={browseHref}>
          Show all
        </Link>
        {/* "Show all" browses the files; the file-count link downloads them all as a .zip
           (archive.org's /compress) when the operator has ZIP enabled, else it falls back to the
           browse page. "Original" always links to the browse list (its Source column). */}
        <span className="dl-showall-counts">
          {zipHref ? (
            <a
              className="dl-showall-count"
              href={zipHref}
              title={`Download all ${totalFiles} files as a .zip`}
            >
              {totalFiles} {totalFiles === 1 ? 'File' : 'Files'}
            </a>
          ) : (
            <Link className="dl-showall-count" href={browseHref}>
              {totalFiles} {totalFiles === 1 ? 'File' : 'Files'}
            </Link>
          )}
          <Link className="dl-showall-count" href={browseHref}>
            {originalFiles} Original
          </Link>
        </span>
      </div>
    </div>
  );
}

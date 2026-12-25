'use client';

import { useEffect, useRef, useState } from 'react';
import { ColumnsLogo } from '../../components/icons';

/**
 * The small tile shown on the right of each "In collections" row (archive.org renders the
 * collection's thumbnail there). Tries the collection's `/services/img/{id}` thumbnail; if that
 * image fails to load (no representative image for the collection), it falls back to a generic
 * collection glyph rather than a broken-image icon. Decorative — the adjacent link names the
 * collection — so it is `aria-hidden`.
 *
 * The fallback must survive the server→client boundary: `onError` is only attached after
 * hydration, so an image that 404s during SSR (the common case today — we have no collection
 * thumbnails yet) would otherwise paint the browser's native broken-image glyph and never fire
 * React's handler. On mount we therefore also inspect the <img>: a `complete` image with
 * `naturalWidth === 0` finished loading before hydration and had no pixels, i.e. it errored.
 */
export function CollectionIcon({ src }: { src?: string }) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const img = imgRef.current;
    // `complete` with no intrinsic size = the load attempt finished (before hydration) and failed.
    if (img && img.complete && img.naturalWidth === 0) {
      setFailed(true);
    }
  }, []);

  if (failed || !src) {
    return (
      <span className="coll-ico coll-ico-fallback" aria-hidden>
        <ColumnsLogo />
      </span>
    );
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={imgRef}
      className="coll-ico"
      src={src}
      alt=""
      aria-hidden
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

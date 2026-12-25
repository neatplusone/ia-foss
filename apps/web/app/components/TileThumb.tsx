'use client';

import { useEffect, useRef, useState } from 'react';
import { ColumnsLogo } from './icons';

/**
 * The picture on a result tile. Every item is asked for its thumbnail (archive.org's
 * `__ia_thumb.jpg`, or the first picture among its files); an item that has none answers "not
 * found" and the tile shows the columns logo instead of a broken-image icon.
 *
 * An image can fail before React has attached `onError` (it was in the server-rendered HTML), so
 * on mount we also look at the element: finished loading with no pixels means it failed.
 */
export function TileThumb({ src }: { src: string }) {
  const ref = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const img = ref.current;
    if (img && img.complete && img.naturalWidth === 0) setFailed(true);
  }, []);
  if (failed) return <ColumnsLogo />;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={ref}
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
    />
  );
}

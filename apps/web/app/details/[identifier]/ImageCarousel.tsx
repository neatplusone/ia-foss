'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export interface CarouselImage {
  /** Download-origin URL of the image bytes (also the link target — opens the original). */
  src: string;
  /** Item-relative file name, used for the alt text. */
  name: string;
}

/**
 * The image theater (archive.org's item carousel): one image centred in the full-width black band at
 * its natural size (capped to the band), linking to the original file. An item with several images
 * gets previous / next arrows that wrap around, a "1 / N" counter, and ←/→ keys while the carousel
 * has focus. A step slides the old picture out and the new one in, in the arrow's direction. Only the
 * current image (plus the one sliding out) is in the DOM; the next one is warmed so a step is instant.
 */
/** Slide duration — keep in step with `.img-carousel-link` / `.img-carousel-leaving` in globals.css. */
const SLIDE_MS = 380;

export function ImageCarousel({
  images,
  title,
  identifier,
  initialName,
}: {
  images: CarouselImage[];
  title: string;
  /** The item: stepping writes the picture into the address as `/details/{identifier}/{file}`. */
  identifier?: string;
  /** The picture to open on (from such an address); the first one when it is not in the list. */
  initialName?: string;
}) {
  const [index, setIndex] = useState(() =>
    Math.max(0, initialName ? images.findIndex((im) => im.name === initialName) : 0),
  );
  const count = images.length;
  const i = Math.min(index, count - 1);
  const multiple = count > 1;

  // The slide: the picture being left stays mounted (absolutely placed over the stage) and slides
  // out while the new one slides in from the side the arrow points to. `leaving` is cleared when its
  // animation ends (or by the timer, should the event never fire — hidden tab, reduced motion).
  const [leaving, setLeaving] = useState<{ image: CarouselImage; dir: 'next' | 'prev' } | null>(
    null,
  );

  const step = useCallback(
    (delta: number) => {
      const from = Math.min(index, count - 1);
      const outgoing = images[from];
      if (outgoing) setLeaving({ image: outgoing, dir: delta > 0 ? 'next' : 'prev' });
      touched.current = true;
      setIndex((from + delta + count) % count);
    },
    [count, images, index],
  );

  // archive.org: the address names the picture being looked at, so it can be copied and sent on.
  // Replaced, not added: Back leaves the item instead of walking back through every picture.
  const shownName = images[Math.min(index, count - 1)]?.name;
  const touched = useRef(false);
  useEffect(() => {
    if (!identifier || !shownName || !touched.current) return;
    const path = shownName.split('/').map(encodeURIComponent).join('/');
    window.history.replaceState(null, '', `/details/${encodeURIComponent(identifier)}/${path}`);
  }, [identifier, shownName]);

  useEffect(() => {
    if (!leaving) return;
    const t = setTimeout(() => setLeaving(null), SLIDE_MS + 120);
    return () => clearTimeout(t);
  }, [leaving]);

  // Warm the next image so stepping forward doesn't flash an empty band.
  useEffect(() => {
    if (!multiple) return;
    const next = images[(i + 1) % count];
    if (!next) return;
    const img = new Image();
    img.src = next.src;
  }, [i, count, images, multiple]);

  if (count === 0) return null;
  const current = images[i]!;

  return (
    <section
      className="img-carousel"
      data-multiple={multiple || undefined}
      aria-roledescription={multiple ? 'carousel' : undefined}
      aria-label={multiple ? `${title} — images` : undefined}
      tabIndex={multiple ? 0 : undefined}
      onKeyDown={
        multiple
          ? (e) => {
              if (e.key === 'ArrowLeft') {
                e.preventDefault();
                step(-1);
              } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                step(1);
              }
            }
          : undefined
      }
    >
      {multiple && (
        <button
          type="button"
          className="img-carousel-nav"
          data-dir="prev"
          onClick={() => step(-1)}
          aria-label="Previous image"
        >
          <ChevronLeft size={34} aria-hidden />
        </button>
      )}

      <div className="img-carousel-stage">
        {leaving && leaving.image.src !== current.src && (
          <div
            className="img-carousel-leaving"
            data-dir={leaving.dir}
            aria-hidden
            key={`out-${leaving.image.src}`}
            onAnimationEnd={() => setLeaving(null)}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={leaving.image.src} alt="" />
          </div>
        )}
        <a
          className="img-carousel-link"
          data-enter={leaving ? leaving.dir : undefined}
          href={current.src}
          title={`Open ${current.name}`}
          // key: swap the element per image so a slow load never shows the previous picture.
          key={current.src}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={current.src} alt={multiple ? `${title} — ${current.name}` : title} />
        </a>
        {multiple && (
          // archive.org: "2 / 13" under the picture, at every width.
          <div className="img-carousel-count" aria-live="polite">
            {i + 1} / {count}
          </div>
        )}
      </div>

      {multiple && (
        <button
          type="button"
          className="img-carousel-nav"
          data-dir="next"
          onClick={() => step(1)}
          aria-label="Next image"
        >
          <ChevronRight size={34} aria-hidden />
        </button>
      )}
    </section>
  );
}

'use client';

import { useEffect } from 'react';

/**
 * Publishes the vertical scrollbar's width as `--sbw` on the root element. `100vw` INCLUDES the
 * scrollbar, so a band stretched with `calc(50% - 50vw)` overshoots the visible page by half its
 * width on each side (about 7px with a classic scrollbar) and its edges are clipped. The
 * full-width rules subtract `--sbw`; with overlay scrollbars it is simply 0.
 */
export function ScrollbarWidth() {
  useEffect(() => {
    const root = document.documentElement;
    const set = () => root.style.setProperty('--sbw', `${window.innerWidth - root.clientWidth}px`);
    set();
    const observer = new ResizeObserver(set);
    observer.observe(root);
    window.addEventListener('resize', set);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', set);
    };
  }, []);
  return null;
}

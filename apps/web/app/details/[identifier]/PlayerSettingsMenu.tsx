'use client';

import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { EllipsisVertical, X } from 'lucide-react';

/**
 * The speeds archive.org's player offers, in its order. From its player setup
 * (`playbackRateControls:!0,playbackRates:[.25,.5,.75,1,1.25,1.5,1.75,2,3]`); the player it wraps
 * prints each as the number followed by "x" and titles the list "Playback Rates".
 */
export const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3] as const;

/** A speed as the menu prints it: `0.25x`, `1x`, `1.5x`. */
export function rateLabel(rate: number): string {
  return `${rate}x`;
}

/**
 * The ⋮ button of the player bar and the menu it opens: the playback speeds, one of them ticked.
 * Choosing a speed sets it and closes the menu, as on archive.org.
 *
 * Keyboard: Enter / Space on the button opens the menu with the current speed focused; Up / Down
 * (Home / End) move through the speeds; Enter / Space choose; Escape closes and returns to the
 * button. Clicking elsewhere, or tabbing out, closes it too (Tab goes by way of the close button).
 */
export function PlayerSettingsMenu({ rate, onRate }: { rate: number; onRate: (rate: number) => void }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const menuId = useId();
  const headId = useId();

  // The speed in force, or 1x when it is one the menu does not list.
  const found = PLAYBACK_RATES.findIndex((r) => r === rate);
  const checked = found >= 0 ? found : PLAYBACK_RATES.indexOf(1);

  // Opening puts the keyboard on the current speed.
  useEffect(() => {
    if (open) itemsRef.current[checked]?.focus();
    // Only on opening: the speed cannot change while the menu is open without closing it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // A click or tap anywhere else closes the menu.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  const close = (returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLSpanElement>) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    const at = itemsRef.current.findIndex((el) => el === document.activeElement);
    if (at < 0) return; // on the ⋮ or the close button: only Escape means something there
    const last = PLAYBACK_RATES.length - 1;
    let to = -1;
    if (e.key === 'ArrowDown') to = at >= last ? 0 : at + 1;
    else if (e.key === 'ArrowUp') to = at <= 0 ? last : at - 1;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = last;
    if (to < 0) return;
    e.preventDefault();
    e.stopPropagation();
    itemsRef.current[to]?.focus();
  };

  return (
    <span
      className="ap-menu-wrap"
      ref={wrapRef}
      onKeyDown={onKeyDown}
      onBlur={(e) => {
        // Focus left for somewhere outside (Tab): close. A click inside moves focus within.
        const next = e.relatedTarget as Node | null;
        if (open && next && !e.currentTarget.contains(next)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="ap-btn"
        onClick={() => setOpen((o) => !o)}
        aria-label="Settings"
        title="Settings"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
      >
        <EllipsisVertical size={18} aria-hidden />
      </button>
      {open && (
        <div className="ap-menu">
          <div className="ap-menu-head">
            <span id={headId}>Playback Rates</span>
            <button
              type="button"
              className="ap-menu-close"
              onClick={() => close(true)}
              aria-label="Close"
              title="Close"
            >
              <X size={16} aria-hidden />
            </button>
          </div>
          <div className="ap-menu-items" id={menuId} role="menu" aria-labelledby={headId}>
            {PLAYBACK_RATES.map((r, i) => (
              <button
                key={r}
                ref={(el) => {
                  itemsRef.current[i] = el;
                }}
                type="button"
                className="ap-menu-item"
                role="menuitemradio"
                aria-checked={i === checked}
                // Reached with the arrow keys, not Tab: Tab leaves the menu, which closes it.
                tabIndex={-1}
                onClick={() => {
                  onRate(r);
                  close(true);
                }}
              >
                {rateLabel(r)}
              </button>
            ))}
          </div>
        </div>
      )}
    </span>
  );
}

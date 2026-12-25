'use client';

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

/**
 * Shared state for the owner's view of their own profile. The action bar (in the band) and the
 * uploads grid (below) are in different parts of the layout but must coordinate: clicking
 * "Remove items" in the bar puts the grid into a checkbox selection mode, and the grid's selection
 * drives the bar's "Remove selected (N)" count. A small client context carries that state across
 * the server-rendered DOM between them.
 */
interface OwnerContextValue {
  isOwner: boolean;
  identifiers: string[];
  /** The owner's own withdrawn (private, non-darkened) items — the ones "Publish items" can restore. */
  publishableIdentifiers: string[];
  removeMode: boolean;
  startRemove: () => void;
  cancelRemove: () => void;
  publishMode: boolean;
  startPublish: () => void;
  cancelPublish: () => void;
  selected: Set<string>;
  toggle: (id: string) => void;
  selectAll: (ids?: string[]) => void;
  unselectAll: () => void;
  editMode: boolean;
  startEdit: () => void;
  cancelEdit: () => void;
}

const OwnerContext = createContext<OwnerContextValue | null>(null);

export function ProfileOwnerProvider({
  isOwner,
  identifiers,
  publishableIdentifiers = [],
  children,
}: {
  isOwner: boolean;
  identifiers: string[];
  publishableIdentifiers?: string[];
  children: ReactNode;
}) {
  const [removeMode, setRemoveMode] = useState(false);
  const [publishMode, setPublishMode] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const value = useMemo<OwnerContextValue>(
    () => ({
      isOwner,
      identifiers,
      publishableIdentifiers,
      removeMode,
      // Remove and Publish are mutually-exclusive selection modes over one shared selection.
      startRemove: () => {
        setSelected(new Set());
        setPublishMode(false);
        setRemoveMode(true);
      },
      cancelRemove: () => {
        setRemoveMode(false);
        setSelected(new Set());
      },
      publishMode,
      startPublish: () => {
        setSelected(new Set());
        setRemoveMode(false);
        setPublishMode(true);
      },
      cancelPublish: () => {
        setPublishMode(false);
        setSelected(new Set());
      },
      selected,
      toggle: (id) =>
        setSelected((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        }),
      selectAll: (ids) => setSelected(new Set(ids ?? identifiers)),
      unselectAll: () => setSelected(new Set()),
      editMode,
      startEdit: () => setEditMode(true),
      cancelEdit: () => setEditMode(false),
    }),
    [isOwner, identifiers, publishableIdentifiers, removeMode, publishMode, selected, editMode],
  );

  return <OwnerContext.Provider value={value}>{children}</OwnerContext.Provider>;
}

/** Owner state for consumers. Returns null when not inside a provider (non-owner view). */
export function useOwner(): OwnerContextValue | null {
  return useContext(OwnerContext);
}

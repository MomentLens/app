import { useCallback } from 'react';
import { create } from 'zustand';

import { addToSelection, keepAvailable, selectAllOf } from '@/features/download/model';
import { useAuthStore } from '@/stores/auth';

// Home's selection for download (spec §2.5.2, D-184). It lives here rather than in Home's state
// because the tile that starts it and the bar that finishes it sit in different components.
// Keyed by account as well as event: the team hands phones around, and the next account must not
// open an event already selecting the last one's photos (spec §4.1).

export function selectionKey(owner: string | null, eventId: string): string {
  return `${owner ?? ''}:${eventId}`;
}

export type ToggleResult = 'added' | 'removed' | 'full';

export interface SelectionStore {
  // A key that is absent means the grid is not selecting. Present with no ids is selecting with
  // nothing chosen yet, which is what the header's Select starts.
  byKey: Record<string, string[]>;
  start: (key: string, id?: string) => void;
  toggle: (key: string, id: string) => ToggleResult;
  selectAll: (key: string, available: readonly string[]) => void;
  // Drops a selected photo that left the album (D-148).
  keep: (key: string, available: ReadonlySet<string>) => void;
  stop: (key: string) => void;
}

export const useSelectionStore = create<SelectionStore>()((set, get) => ({
  byKey: {},
  start: (key, id) =>
    set((state) => ({ byKey: { ...state.byKey, [key]: id === undefined ? [] : [id] } })),
  toggle: (key, id) => {
    const current = get().byKey[key] ?? [];
    const { ids, refused } = addToSelection(current, id);
    if (refused) return 'full';
    set((state) => ({ byKey: { ...state.byKey, [key]: ids } }));
    return current.includes(id) ? 'removed' : 'added';
  },
  selectAll: (key, available) => {
    const current = get().byKey[key];
    if (current === undefined) return;
    const next = selectAllOf(current, available);
    if (next.length === current.length) return;
    set((state) => ({ byKey: { ...state.byKey, [key]: next } }));
  },
  keep: (key, available) => {
    const current = get().byKey[key];
    if (current === undefined) return;
    const next = keepAvailable(current, available);
    if (next === current) return;
    set((state) => ({ byKey: { ...state.byKey, [key]: next } }));
  },
  stop: (key) =>
    set((state) => {
      const byKey = { ...state.byKey };
      delete byKey[key];
      return { byKey };
    }),
}));

const EMPTY: string[] = [];

// Home's selection, and the actions bound to this account and event.
export function useSelection(eventId: string) {
  const owner = useAuthStore((state) => state.userId);
  const key = selectionKey(owner, eventId);
  const ids = useSelectionStore((state) => state.byKey[key]);
  const startFor = useSelectionStore((state) => state.start);
  const toggleFor = useSelectionStore((state) => state.toggle);
  const selectAllFor = useSelectionStore((state) => state.selectAll);
  const keepFor = useSelectionStore((state) => state.keep);
  const stopFor = useSelectionStore((state) => state.stop);

  const start = useCallback((id?: string) => startFor(key, id), [startFor, key]);
  const toggle = useCallback((id: string) => toggleFor(key, id), [toggleFor, key]);
  const selectAll = useCallback(
    (available: readonly string[]) => selectAllFor(key, available),
    [selectAllFor, key],
  );
  const keep = useCallback(
    (available: ReadonlySet<string>) => keepFor(key, available),
    [keepFor, key],
  );
  const stop = useCallback(() => stopFor(key), [stopFor, key]);

  return {
    selecting: ids !== undefined,
    ids: ids ?? EMPTY,
    count: ids?.length ?? 0,
    start,
    toggle,
    selectAll,
    keep,
    stop,
  };
}

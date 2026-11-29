import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import {
  selectionKey,
  useSelectionStore,
  type SelectionStore,
} from '@/features/album/selection-store';

jest.mock('@/lib/supabase', () => ({ supabase: { auth: {} } }));

// Home's selection for download (D-184): a Zustand store of media ids, keyed by account and event
// so the next account on the same phone never opens an event already selecting.

const EVENT = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
const KEY = selectionKey('user-1', EVENT);

function ids(): string[] | undefined {
  return useSelectionStore.getState().byKey[KEY];
}

describe('the selection store', () => {
  beforeEach(() => {
    useSelectionStore.setState({ byKey: {} } as Partial<SelectionStore>);
  });

  it('starts a selection with the photo that was long-pressed', () => {
    useSelectionStore.getState().start(KEY, 'a');
    expect(ids()).toEqual(['a']);
  });

  it('starts an empty selection from the header', () => {
    useSelectionStore.getState().start(KEY);
    expect(ids()).toEqual([]);
  });

  it('adds and removes a photo on tap', () => {
    const store = useSelectionStore.getState();
    store.start(KEY);
    expect(store.toggle(KEY, 'a')).toBe('added');
    expect(store.toggle(KEY, 'b')).toBe('added');
    expect(store.toggle(KEY, 'a')).toBe('removed');
    expect(ids()).toEqual(['b']);
  });

  it('refuses the 51st photo and says why', () => {
    const store = useSelectionStore.getState();
    store.start(KEY);
    store.selectAll(
      KEY,
      Array.from({ length: 50 }, (_, index) => `m${index}`),
    );
    expect(ids()).toHaveLength(50);
    expect(store.toggle(KEY, 'm50')).toBe('full');
    expect(ids()).toHaveLength(50);
  });

  it('selects every loaded photo up to the cap', () => {
    const store = useSelectionStore.getState();
    store.start(KEY, 'a');
    store.selectAll(
      KEY,
      Array.from({ length: 60 }, (_, index) => `m${index}`),
    );
    expect(ids()).toHaveLength(50);
    expect(ids()?.[0]).toBe('a');
  });

  it('drops a photo that left the album', () => {
    const store = useSelectionStore.getState();
    store.start(KEY);
    store.toggle(KEY, 'a');
    store.toggle(KEY, 'b');
    store.keep(KEY, new Set(['b']));
    expect(ids()).toEqual(['b']);
  });

  it('ends the selection', () => {
    const store = useSelectionStore.getState();
    store.start(KEY, 'a');
    store.stop(KEY);
    expect(ids()).toBeUndefined();
  });

  it('keeps two accounts and two events apart', () => {
    const store = useSelectionStore.getState();
    store.start(selectionKey('user-1', EVENT), 'a');
    expect(useSelectionStore.getState().byKey[selectionKey('user-2', EVENT)]).toBeUndefined();
    expect(
      useSelectionStore.getState().byKey[selectionKey('user-1', 'another-event')],
    ).toBeUndefined();
  });
});

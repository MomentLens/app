import { useCallback, useEffect, useState } from 'react';
import { catalogFlag } from '@/lib/catalog-flag';
import { useAuthStore } from '@/stores/auth';
import { getQueue } from './queue';
import { queueCounts } from './store';
import type { QueueItem } from './types';

// The screen catalog's photos, left out of a release bundle as in lib/images.ts (D-198).
const catalog: typeof import('@/features/catalog/queue') | null =
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- an import cannot be left out of a release bundle
  __DEV__ || process.env.EXPO_PUBLIC_BENCH === '1' ? require('@/features/catalog/queue') : null;

const EMPTY: QueueItem[] = [];
export function useQueue(eventId: string) {
  const userId = useAuthStore((state) => state.userId);
  const [snapshot, setSnapshot] = useState<{
    userId: string | null;
    eventId: string;
    items: QueueItem[];
    error: boolean;
  }>();
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((value) => value + 1), []);
  useEffect(() => {
    let alive = true;
    let loading = false;
    let dirty = false;
    let unsubscribe: (() => void) | undefined;
    if (!userId) return undefined;
    const load = async () => {
      dirty = true;
      if (loading) return;
      loading = true;
      try {
        const store = await getQueue();
        if (!alive) return;
        if (!unsubscribe)
          unsubscribe = store.subscribe(() => {
            void load();
          });
        while (alive && dirty) {
          dirty = false;
          const items =
            catalogFlag.active && catalog
              ? catalog.catalogQueue(userId, eventId)
              : await store.listForEvent(userId, eventId);
          if (alive && !dirty) setSnapshot({ userId, eventId, items, error: false });
        }
      } catch {
        if (alive)
          setSnapshot((previous) => ({
            userId,
            eventId,
            items:
              previous?.userId === userId && previous.eventId === eventId ? previous.items : [],
            error: true,
          }));
      } finally {
        loading = false;
      }
    };
    void load();
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, [userId, eventId, version]);
  // An account switch hides the previous account's rows in the same render, before any effect.
  const current =
    snapshot?.userId === userId && snapshot.eventId === eventId ? snapshot : undefined;
  const items = current?.items ?? EMPTY;
  return {
    userId,
    items,
    counts: queueCounts(items),
    loading: userId !== null && !current,
    error: current?.error ?? false,
    reload,
  };
}

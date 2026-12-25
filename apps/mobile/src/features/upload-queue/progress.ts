import { useSyncExternalStore } from 'react';

// How much of each photo's file has been sent, for My Media's tiles. It lives in memory only: a
// write to the queue's database on every report would reload every list that watches it.
const percents = new Map<string, number>();
const listeners = new Set<() => void>();

// The percentage moves in steps, so a tile redraws 20 times an upload and not once a report.
const STEP = 5;

function set(itemId: string, percent: number): void {
  if (percents.get(itemId) === percent) return;
  percents.set(itemId, percent);
  for (const listener of listeners) listener();
}

// A photo's file is about to be sent, from the start each time (D-146).
export function uploadStarted(itemId: string): void {
  set(itemId, 0);
}

export function uploadProgressed(itemId: string, sent: number, total: number): void {
  // A phone that does not know the total reports none.
  if (!(total > 0) || !(sent >= 0)) return;
  set(itemId, Math.min(100, Math.floor((sent / total) * (100 / STEP)) * STEP));
}

// The attempt is over. The tile has another state by then, or waits for the next attempt.
export function uploadEnded(itemId: string): void {
  if (!percents.delete(itemId)) return;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// The percentage sent, or undefined while no file of this photo is being sent.
export function useUploadPercent(itemId: string): number | undefined {
  return useSyncExternalStore(subscribe, () => percents.get(itemId));
}

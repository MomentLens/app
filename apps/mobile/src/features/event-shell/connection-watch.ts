import { useSyncExternalStore } from 'react';

// What an open event does while its Realtime channel is down (rc-ux-01 in the December audit). The
// album is the only place a photo's new version or its deletion is heard of, so without the channel
// the app asks the change feed on a timer instead. Realtime takes 200 phones at once and refuses the
// rest for as long as they stay open, so the waits grow and each phone waits a different time.

// A channel often rejoins within a second or two, which nobody needs to hear about.
const SETTLE_MS = 3_000;
const FIRST_WAIT_MS = 10_000;
const MAX_WAIT_MS = 60_000;

// Up to half as long again, so 150 phones that lost one server do not come back in one second.
export function refetchDelay(attempt: number, random: number): number {
  return Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** attempt) * (1 + random / 2);
}

interface WatchDeps {
  refetch(): void;
  // False while the app is hidden or the phone is offline, when a request would tell nobody.
  useful(): boolean;
  random(): number;
  // Whether this phone had a connection and is waiting to get it back.
  onReconnecting(value: boolean): void;
}

export class ConnectionWatch {
  private joined = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private deps: WatchDeps) {}

  connected(): void {
    this.joined = true;
    this.stop();
  }

  // Each failed rejoin reports the loss again. Only the first one counts.
  lost(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      // A phone that was never let in has nothing to reconnect to.
      if (this.joined) this.deps.onReconnecting(true);
      this.wait(0);
    }, SETTLE_MS);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.deps.onReconnecting(false);
  }

  private wait(attempt: number): void {
    this.timer = setTimeout(
      () => {
        if (this.deps.useful()) this.deps.refetch();
        this.wait(attempt + 1);
      },
      refetchDelay(attempt, this.deps.random()),
    );
  }
}

const reconnecting = new Set<string>();
const listeners = new Set<() => void>();
export function setReconnecting(eventId: string, value: boolean): void {
  if (reconnecting.has(eventId) === value) return;
  if (value) reconnecting.add(eventId);
  else reconnecting.delete(eventId);
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useReconnecting(eventId: string): boolean {
  return useSyncExternalStore(subscribe, () => reconnecting.has(eventId));
}

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ConnectionWatch, refetchDelay } from '@/features/event-shell/connection-watch';

const refetch = jest.fn();
const reconnecting: boolean[] = [];
let useful = true;
let watch: ConnectionWatch;
beforeEach(() => {
  jest.useFakeTimers();
  refetch.mockClear();
  reconnecting.length = 0;
  useful = true;
  watch = new ConnectionWatch({
    refetch,
    useful: () => useful,
    random: () => 0,
    onReconnecting: (value) => {
      if (reconnecting.at(-1) !== value) reconnecting.push(value);
    },
  });
});
afterEach(() => {
  watch.stop();
  jest.useRealTimers();
});

it('waits longer each time, up to a minute, and spreads phones over half as much again', () => {
  expect([0, 1, 2, 3, 4, 30].map((attempt) => refetchDelay(attempt, 0))).toEqual([
    10_000, 20_000, 40_000, 60_000, 60_000, 60_000,
  ]);
  expect(refetchDelay(0, 1)).toBe(15_000);
  expect(refetchDelay(9, 1)).toBe(90_000);
});

describe('a channel that drops', () => {
  it('says nothing about a drop that heals within three seconds', () => {
    watch.connected();
    watch.lost();
    jest.advanceTimersByTime(2_999);
    watch.connected();
    jest.advanceTimersByTime(120_000);
    expect(reconnecting).toEqual([false]);
    expect(refetch).not.toHaveBeenCalled();
  });

  it('says so, asks for the album on its timer, and stops once the channel is back', () => {
    watch.connected();
    watch.lost();
    jest.advanceTimersByTime(3_000);
    expect(reconnecting).toEqual([false, true]);
    // Every failed rejoin reports the loss again, and none of them restarts the timer.
    watch.lost();
    jest.advanceTimersByTime(9_999);
    watch.lost();
    expect(refetch).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(refetch).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(20_000);
    expect(refetch).toHaveBeenCalledTimes(2);
    watch.connected();
    jest.advanceTimersByTime(600_000);
    expect(refetch).toHaveBeenCalledTimes(2);
    expect(reconnecting).toEqual([false, true, false]);
  });

  it('sends nothing while the app is hidden or the phone offline, and goes on after', () => {
    watch.connected();
    watch.lost();
    useful = false;
    jest.advanceTimersByTime(3_000 + 10_000);
    expect(refetch).not.toHaveBeenCalled();
    useful = true;
    jest.advanceTimersByTime(20_000);
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});

it('asks for the album without saying Reconnecting on a phone that was never let in', () => {
  watch.lost();
  jest.advanceTimersByTime(13_000);
  expect(refetch).toHaveBeenCalledTimes(1);
  expect(reconnecting).toEqual([]);
});

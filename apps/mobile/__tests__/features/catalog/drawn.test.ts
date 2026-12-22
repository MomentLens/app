import { describe, expect, it } from '@jest/globals';

import { drawnWatch, focusedRoute, type DrawnTarget } from '@/features/catalog/drawn';

const target: DrawnTarget = {
  screen: 'events',
  route: '(app)/(tabs)/(events)/index',
  state: 'loaded',
  role: 'admin',
  theme: 'light',
};

// The frame, from 1, on which the watch says the screen has drawn, or null within `limit` frames.
// `stall` is how long the app was busy before that frame, in milliseconds.
interface Frames {
  route: (frame: number) => string;
  fetching: (frame: number) => number;
  theme?: (frame: number) => string;
  keyboardComing?: (frame: number) => boolean;
  stall?: (frame: number) => number;
}
function drawnAt(probe: Frames, over: Partial<DrawnTarget> = {}, limit = 300): number | null {
  let frame = 0;
  let at = 0;
  const watch = drawnWatch(
    { ...target, ...over },
    {
      route: () => probe.route(frame),
      fetching: () => probe.fetching(frame),
      theme: () => probe.theme?.(frame) ?? 'light',
      keyboardComing: () => probe.keyboardComing?.(frame) ?? false,
    },
  );
  for (frame = 1; frame <= limit; frame += 1) {
    at += 16 + (probe.stall?.(frame) ?? 0);
    if (watch(at)) return frame;
  }
  return null;
}
const there = { route: () => target.route, fetching: () => 0 };

describe('drawnWatch', () => {
  it('waits for the route to leave the catalog and for the last request', () => {
    const at = drawnAt({
      route: (f) => (f < 10 ? 'catalog/[screen]' : target.route),
      // A second request starts two frames after the first one answers.
      fetching: (f) => (f < 20 || (f >= 22 && f < 30) ? 1 : 0),
    });
    expect(at).toBe(34);
  });

  it('never counts the catalog itself as drawn', () => {
    expect(drawnAt({ route: () => 'catalog/[screen]', fetching: () => 0 })).toBeNull();
    expect(drawnAt({ route: () => '', fetching: () => 0 })).toBeNull();
  });

  it('does not wait for requests in the loading state, where none finishes', () => {
    const probe = { route: () => target.route, fetching: () => 3 };
    expect(drawnAt(probe, { state: 'loading' })).not.toBeNull();
    expect(drawnAt(probe)).toBeNull();
  });

  it('waits until the screens are drawn in the theme that was asked for', () => {
    expect(drawnAt({ ...there, theme: (f) => (f < 20 ? 'dark' : 'light') })).toBe(24);
    expect(drawnAt({ ...there, theme: () => 'dark' })).toBeNull();
  });

  it('waits for a keyboard that is on its way, and gives up on one that never comes', () => {
    expect(drawnAt({ ...there, keyboardComing: (f) => f < 30 })).toBe(34);
    expect(drawnAt({ ...there, keyboardComing: () => true })).toBe(65);
  });

  it('starts over after a slow frame, because the app was still drawing', () => {
    expect(drawnAt(there)).toBe(6);
    expect(drawnAt({ ...there, stall: (f) => (f === 4 ? 300 : 0) })).toBe(9);
  });

  it('gives a redirect time to finish before it accepts another route', () => {
    const stays = drawnAt({ route: () => 'join-code', fetching: () => 0 });
    expect(stays).toBeGreaterThan(80);
    const moves = drawnAt({
      route: (f) => (f < 40 ? '(app)' : target.route),
      fetching: () => 0,
    });
    expect(moves).toBe(45);
  });
});

describe('focusedRoute', () => {
  it('joins the focused names below the container root', () => {
    expect(
      focusedRoute({
        key: 'root',
        routes: [
          {
            name: '__root',
            state: {
              key: 'stack',
              index: 1,
              routes: [
                { name: 'catalog/[screen]' },
                {
                  name: '(app)',
                  state: { key: 'app', index: 0, routes: [{ name: 'event/[id]' }, { name: 'x' }] },
                },
              ],
            },
          },
        ],
      }),
    ).toBe('(app)/event/[id]');
    expect(focusedRoute(undefined)).toBe('');
  });
});

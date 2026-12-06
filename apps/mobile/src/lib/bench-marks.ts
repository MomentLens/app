import { useEffect } from 'react';

// Timing marks for the benchmark build (S-32, D-196). The harness in bench/ reads them from the log:
// logcat's ReactNativeJS tag on Android, the simulator's log on iOS. React Native 0.86 writes
// console.log to both in a release build. Each mark is one line:
//
//   MLBENCH {"mark":"tile-shown","t":1765000000000,"id":"<media id>"}
//
// `t` is the phone's clock in epoch milliseconds, which the harness compares with its own launch and
// tap times on the same clock. The app only says when something happened. What a run measures,
// and what counts as a sample, is the harness's to decide.
//
// The marks exist only in a build made with EXPO_PUBLIC_BENCH=1, which app.config.ts allows only
// under the bench app id. Expo inlines the variable when it bundles, so in every other build
// BENCH_ENABLED is the constant false and the minifier drops each mark's body.
export const BENCH_ENABLED = process.env.EXPO_PUBLIC_BENCH === '1';

// The four screens a timed tap lands on. Launch to Events is timed by first-usable instead.
export type BenchScreen = 'home' | 'viewer' | 'capture' | 'my-media';

// `shutter-void` follows a `shutter` whose photo will never reach the album: it failed to save, or
// it was saved without joining the upload queue. The harness stops on it instead of waiting for a tile.
export type BenchMarkName =
  'first-usable' | 'shutter' | 'shutter-void' | 'tile-shown' | `screen-${BenchScreen}`;

// A mark carries a row id and nothing else, so no URL, token or name reaches a result file
// (invariant 3). The bench result writer rejects those shapes too.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function benchMark(mark: BenchMarkName, id?: string, at: number = Date.now()): void {
  if (!BENCH_ENABLED) return;
  if (id !== undefined && !UUID.test(id)) return;
  console.log(
    `MLBENCH ${JSON.stringify(id === undefined ? { mark, t: at } : { mark, t: at, id })}`,
  );
}

const marked = new Set<string>();

// Once per process for each mark and id: a tile scrolled away and back is shown again, and only its
// first appearance answers "when did the photo reach the album".
export function benchMarkOnce(mark: BenchMarkName, id?: string): void {
  if (!BENCH_ENABLED) return;
  const key = `${mark}:${id ?? ''}`;
  if (marked.has(key)) return;
  marked.add(key);
  benchMark(mark, id);
}

// The first usable screen is the later of two moments: the launch animation has gone, so touches
// reach the app, and Events has drawn its list or its empty state. Either can come first.
type ReadyPart = 'launch' | 'events';
const ready = new Map<ReadyPart, number>();

export function benchReady(part: ReadyPart): void {
  if (!BENCH_ENABLED || ready.has(part)) return;
  ready.set(part, Date.now());
  const launch = ready.get('launch');
  const events = ready.get('events');
  if (launch !== undefined && events !== undefined)
    benchMark('first-usable', undefined, Math.max(launch, events));
}

// Records `part` on the first frame drawn after `done` turns true. An effect runs after React
// commits, before the frame paints, so the frame callback is the nearer moment to "on screen".
export function useBenchReady(part: ReadyPart, done: boolean): void {
  useEffect(() => {
    if (!BENCH_ENABLED || !done) return;
    const frame = requestAnimationFrame(() => benchReady(part));
    return () => cancelAnimationFrame(frame);
  }, [part, done]);
}

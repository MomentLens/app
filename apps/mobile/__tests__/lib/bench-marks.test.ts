import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import type * as ReactModule from 'react';

import type * as BenchMarksModule from '@/lib/bench-marks';
import type * as BenchScreenMarkModule from '@/lib/bench-screen-mark';

type BenchMarks = typeof BenchMarksModule;
type BenchScreenMarkFile = typeof BenchScreenMarkModule;

const MEDIA_ID = '3f1c2a9e-8b7d-4e6f-a5b4-c3d2e1f0a9b8';
const OTHER_MEDIA_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

let log: jest.SpiedFunction<typeof console.log>;
let mockFocused = true;

jest.mock('expo-router', () => ({ useIsFocused: () => mockFocused }));

const RENDERER = createRequire(require.resolve('jest-expo/package.json')).resolve(
  'react-test-renderer',
);

interface Renderer {
  act(action: () => void): void;
  create(element: ReactModule.ReactElement): {
    update(element: ReactModule.ReactElement): void;
    toJSON(): unknown;
  };
}

// The module, React and the renderer from one registry, so the hook runs on the renderer's React.
interface Loaded {
  bench: BenchScreenMarkFile;
  react: typeof ReactModule;
  renderer: Renderer;
}

function loadWithRenderer(): Loaded {
  let loaded: Loaded | undefined;
  jest.isolateModules(() => {
    loaded = {
      bench: jest.requireActual<BenchScreenMarkFile>('@/lib/bench-screen-mark'),
      react: jest.requireActual<typeof ReactModule>('react'),
      renderer: jest.requireActual<Renderer>(RENDERER),
    };
  });
  return loaded!;
}

// The flag is read once, when the module loads, the way the build inlines it.
function load(): BenchMarks {
  let module: BenchMarks | undefined;
  jest.isolateModules(() => {
    module = jest.requireActual<BenchMarks>('@/lib/bench-marks');
  });
  return module!;
}

function marks(): Record<string, unknown>[] {
  return log.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith('MLBENCH '))
    .map((line) => JSON.parse(line.slice('MLBENCH '.length)) as Record<string, unknown>);
}

beforeEach(() => {
  log = jest.spyOn(console, 'log').mockImplementation(() => {});
  mockFocused = true;
  // The next frame comes at once, so a test reads the mark without waiting.
  jest.spyOn(global, 'requestAnimationFrame').mockImplementation((callback) => {
    callback(0);
    return 1;
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.EXPO_PUBLIC_BENCH;
});

describe('a build without EXPO_PUBLIC_BENCH', () => {
  it('has no marks', () => {
    const bench = load();

    expect(bench.BENCH_ENABLED).toBe(false);
    bench.benchMark('shutter');
    bench.benchMarkOnce('tile-shown', MEDIA_ID);
    bench.benchReady('launch');
    bench.benchReady('events');

    expect(log).not.toHaveBeenCalled();
  });

  it('has no screen mark on a focused screen', () => {
    const { bench, react, renderer } = loadWithRenderer();

    renderer.act(() => {
      renderer.create(react.createElement(bench.BenchScreenMark, { screen: 'viewer' }));
    });

    expect(log).not.toHaveBeenCalled();
  });

  it('has no marks with the flag set to anything but 1', () => {
    process.env.EXPO_PUBLIC_BENCH = 'true';
    const bench = load();

    bench.benchMark('shutter');

    expect(bench.BENCH_ENABLED).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });
});

describe('a bench build', () => {
  beforeEach(() => {
    process.env.EXPO_PUBLIC_BENCH = '1';
  });

  it('prints a mark with its time', () => {
    const bench = load();

    bench.benchMark('shutter', undefined, 1_765_000_000_000);

    expect(marks()).toEqual([{ mark: 'shutter', t: 1_765_000_000_000 }]);
  });

  it('marks each tile once', () => {
    const bench = load();

    bench.benchMarkOnce('tile-shown', MEDIA_ID);
    bench.benchMarkOnce('tile-shown', MEDIA_ID);
    bench.benchMarkOnce('tile-shown', OTHER_MEDIA_ID);

    expect(marks().map((mark) => mark.id)).toEqual([MEDIA_ID, OTHER_MEDIA_ID]);
  });

  // A mark carries an id and nothing else, so no URL or token can reach a result file (invariant 3).
  it('drops a mark whose id is not a UUID', () => {
    const bench = load();

    bench.benchMark('tile-shown', 'https://bucket.r2.test/a.webp?X-Amz-Signature=abc');

    expect(log).not.toHaveBeenCalled();
  });

  it('marks first usable only once the launch and the Events screen are both done', () => {
    const now = jest.spyOn(Date, 'now');
    const bench = load();

    now.mockReturnValue(1000);
    bench.benchReady('events');
    expect(marks()).toEqual([]);

    now.mockReturnValue(1500);
    bench.benchReady('launch');
    now.mockReturnValue(2000);
    bench.benchReady('events');
    bench.benchReady('launch');

    expect(marks()).toEqual([{ mark: 'first-usable', t: 1500 }]);
    now.mockRestore();
  });

  it('marks a screen on the first frame after it takes focus, each time it does', () => {
    const { bench, react, renderer } = loadWithRenderer();
    const element = () => react.createElement(bench.BenchScreenMark, { screen: 'my-media' });

    mockFocused = false;
    let tree: ReturnType<Renderer['create']> | undefined;
    renderer.act(() => {
      tree = renderer.create(element());
    });
    expect(marks()).toEqual([]);

    mockFocused = true;
    renderer.act(() => tree!.update(element()));
    mockFocused = false;
    renderer.act(() => tree!.update(element()));
    mockFocused = true;
    renderer.act(() => tree!.update(element()));

    expect(marks().map((mark) => mark.mark)).toEqual(['screen-my-media', 'screen-my-media']);
    expect(tree!.toJSON()).toBeNull();
  });
});

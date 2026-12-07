import { describe, expect, it, jest } from '@jest/globals';
import type { ExpoConfig } from 'expo/config';

import type * as AppConfigModule from '../app.config';

type AppConfig = typeof AppConfigModule;

const REAL_ID = 'me.momentlens.app';
const BENCH_ID = 'me.momentlens.app.bench';
const TEST_ID = 'me.momentlens.app.test';

function load(): AppConfig {
  let module: AppConfig | undefined;
  jest.isolateModules(() => {
    module = jest.requireActual<AppConfig>('../app.config');
  });
  return module!;
}

// The config Expo passes in: the contents of app.json's `expo` key.
function staticConfig(): ExpoConfig {
  const json = jest.requireActual<{ expo: ExpoConfig }>('../app.json');
  return structuredClone(json.expo);
}

describe('the app config', () => {
  it('leaves app.json untouched with no variant set', () => {
    const config = load().variantConfig(staticConfig(), {});

    expect(config).toEqual(staticConfig());
    expect(config.ios?.bundleIdentifier).toBe(REAL_ID);
    expect(config.android?.package).toBe(REAL_ID);
  });

  // D-189, D-196: a benchmark run must never replace or touch the real install on the Pixel.
  it('never gives the bench variant the real app id', () => {
    const config = load().variantConfig(staticConfig(), {
      APP_VARIANT: 'bench',
      EXPO_PUBLIC_BENCH: '1',
    });

    expect(config.ios?.bundleIdentifier).toBe(BENCH_ID);
    expect(config.android?.package).toBe(BENCH_ID);
    expect(config.ios?.bundleIdentifier).not.toBe(REAL_ID);
    expect(config.android?.package).not.toBe(REAL_ID);
    expect(config.name).toBe('MomentLens Bench');
    // The real install keeps momentlens:// links to itself.
    expect(config.scheme).toBe('momentlens-bench');
    // Firebase lists only the real package, so the Android build would fail on this file.
    expect(config.android?.googleServicesFile).toBeUndefined();
  });

  it('leaves the rest of the config alone for the bench variant', () => {
    const config = load().variantConfig(staticConfig(), {
      APP_VARIANT: 'bench',
      EXPO_PUBLIC_BENCH: '1',
    });

    expect(config.plugins).toEqual(staticConfig().plugins);
    expect(config.android?.adaptiveIcon).toEqual(staticConfig().android?.adaptiveIcon);
    expect(config.ios?.icon).toBe(staticConfig().ios?.icon);
  });

  it('refuses a variant the app does not have', () => {
    expect(() =>
      load().variantConfig(staticConfig(), { APP_VARIANT: 'staging', EXPO_PUBLIC_BENCH: '1' }),
    ).toThrow('APP_VARIANT');
  });

  it('refuses the bench variant without the marks', () => {
    expect(() => load().variantConfig(staticConfig(), { APP_VARIANT: 'bench' })).toThrow(
      'EXPO_PUBLIC_BENCH',
    );
  });

  it('refuses the marks without the bench variant', () => {
    expect(() => load().variantConfig(staticConfig(), { EXPO_PUBLIC_BENCH: '1' })).toThrow(
      'APP_VARIANT',
    );
  });

  // D-198: Maestro and the screen catalog run on their own install, never the real one or the
  // bench one, so a run can clear its data without touching either.
  it('never gives the test variant the real or the bench app id', () => {
    const config = load().variantConfig(staticConfig(), { APP_VARIANT: 'test' });

    for (const id of [config.ios?.bundleIdentifier, config.android?.package]) {
      expect(id).toBe(TEST_ID);
      expect(id).not.toBe(REAL_ID);
      expect(id).not.toBe(BENCH_ID);
    }
    expect(config.name).toBe('MomentLens Test');
    expect(config.scheme).toBe('momentlens-test');
    expect(config.android?.googleServicesFile).toBeUndefined();
    expect(config.plugins).toEqual([
      ...(staticConfig().plugins ?? []),
      [
        'expo-dev-client',
        {
          skipOnboarding: true,
          showMenuAtLaunch: false,
          toolsButton: false,
          defaultLaunchURL: 'http://localhost:8081',
        },
      ],
    ]);
  });

  // The bench marks belong to the bench release build only (D-196), and the test app is a
  // development build.
  it('refuses the test variant with the bench marks', () => {
    expect(() =>
      load().variantConfig(staticConfig(), { APP_VARIANT: 'test', EXPO_PUBLIC_BENCH: '1' }),
    ).toThrow('EXPO_PUBLIC_BENCH');
  });

  it('does not change the config it is given', () => {
    const input = staticConfig();
    load().variantConfig(input, { APP_VARIANT: 'bench', EXPO_PUBLIC_BENCH: '1' });
    load().variantConfig(input, { APP_VARIANT: 'test' });

    expect(input).toEqual(staticConfig());
  });
});

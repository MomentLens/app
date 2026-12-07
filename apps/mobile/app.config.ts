// Expo's dynamic config. It takes app.json as it is and changes it only for a named variant, chosen
// by APP_VARIANT when the native project and the bundle are built
// (https://docs.expo.dev/workflow/configuration/).
//
// `bench` is the benchmark build (D-196): its own app id, so a run never replaces or touches the
// real install on the Pixel (D-189), and the timing marks that `EXPO_PUBLIC_BENCH=1` compiles in
// (src/lib/bench-marks.ts). The two settings come together or not at all, so the marks never ship
// under the real id and the bench id never ships without them.
//
// `test` is the development build Maestro, the screen catalog and agents use (D-198): its own id
// and scheme, so a run can clear its data without touching the real install, and no bench marks.
import type { ConfigContext, ExpoConfig } from 'expo/config';

const VARIANTS = {
  bench: { id: 'me.momentlens.app.bench', name: 'MomentLens Bench', scheme: 'momentlens-bench' },
  test: { id: 'me.momentlens.app.test', name: 'MomentLens Test', scheme: 'momentlens-test' },
} as const;

const TEST_DEV_CLIENT_PLUGIN: [string, Record<string, unknown>] = [
  'expo-dev-client',
  {
    skipOnboarding: true,
    showMenuAtLaunch: false,
    toolsButton: false,
    defaultLaunchURL: 'http://localhost:8081',
  },
];

type Env = Record<string, string | undefined>;

export function variantConfig(config: ExpoConfig, env: Env): ExpoConfig {
  const variant = env.APP_VARIANT || undefined;
  const marks = env.EXPO_PUBLIC_BENCH === '1';

  if (variant === undefined) {
    if (marks)
      throw new Error(
        'EXPO_PUBLIC_BENCH=1 builds the timing marks in, and they ship only under the bench app id. Set APP_VARIANT=bench as well.',
      );
    return config;
  }
  if (variant !== 'bench' && variant !== 'test')
    throw new Error(
      `APP_VARIANT=${variant} is not a variant of this app. Leave it unset, or set it to bench or test.`,
    );
  if (variant === 'bench' && !marks)
    throw new Error(
      'APP_VARIANT=bench builds the benchmark app, which needs EXPO_PUBLIC_BENCH=1 for its timing marks.',
    );
  if (variant === 'test' && marks)
    throw new Error(
      'APP_VARIANT=test is a development build, and EXPO_PUBLIC_BENCH=1 builds timing marks that belong to the bench release build only. Unset EXPO_PUBLIC_BENCH.',
    );
  const { id, name, scheme } = VARIANTS[variant];

  // Firebase knows only the real package, and the Android build fails on a google-services.json
  // that does not list its own. Neither variant gets push, which the push code already survives.
  const { googleServicesFile: _firebase, ...android } = config.android ?? {};
  return {
    ...config,
    name,
    // momentlens:// invite and reset links keep opening only the real install.
    scheme,
    plugins:
      variant === 'test' ? [...(config.plugins ?? []), TEST_DEV_CLIENT_PLUGIN] : config.plugins,
    ios: { ...config.ios, bundleIdentifier: id },
    android: { ...android, package: id },
  };
}

export default ({ config }: ConfigContext): ExpoConfig =>
  variantConfig(config as ExpoConfig, process.env);

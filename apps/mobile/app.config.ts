// Expo's dynamic config. It takes app.json as it is and changes it only for a named variant, chosen
// by APP_VARIANT when the native project and the bundle are built
// (https://docs.expo.dev/workflow/configuration/).
//
// `bench` is the benchmark build (D-196): its own app id, so a run never replaces or touches the
// real install on the Pixel (D-189), and the timing marks that `EXPO_PUBLIC_BENCH=1` compiles in
// (src/lib/bench-marks.ts). The two settings come together or not at all, so the marks never ship
// under the real id and the bench id never ships without them. S-33 adds its test variant here.
import type { ConfigContext, ExpoConfig } from 'expo/config';

const BENCH_ID = 'me.momentlens.app.bench';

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
  if (variant !== 'bench')
    throw new Error(
      `APP_VARIANT=${variant} is not a variant of this app. Leave it unset, or set it to bench.`,
    );
  if (!marks)
    throw new Error(
      'APP_VARIANT=bench builds the benchmark app, which needs EXPO_PUBLIC_BENCH=1 for its timing marks.',
    );

  // Firebase knows only the real package, and the Android build fails on a google-services.json
  // that does not list its own. The bench app gets no push, which the push code already survives.
  const { googleServicesFile: _firebase, ...android } = config.android ?? {};
  return {
    ...config,
    name: 'MomentLens Bench',
    // momentlens:// invite and reset links keep opening only the real install.
    scheme: 'momentlens-bench',
    ios: { ...config.ios, bundleIdentifier: BENCH_ID },
    android: { ...android, package: BENCH_ID },
  };
}

export default ({ config }: ConfigContext): ExpoConfig =>
  variantConfig(config as ExpoConfig, process.env);

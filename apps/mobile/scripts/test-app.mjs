// Builds and installs the test app (D-198): `pnpm android:test` or `pnpm ios:test` from apps/mobile.
//
// `android/` and `ios/` are generated for one variant at a time, and a folder left by the real
// build or the bench build would build under that variant's id (hb §13.1). So this regenerates the
// platform's folder for the test variant first, then builds it. Node sets the variables rather than
// the package.json script, because `VAR=x command` does not run in PowerShell on Windows (hb §9).
// Anything after the platform passes through to `expo run`, such as `--device`.
import { spawnSync } from 'node:child_process';

const [platform, ...rest] = process.argv.slice(2);
if (platform !== 'android' && platform !== 'ios') {
  console.error('Usage: node scripts/test-app.mjs <android|ios> [expo run options]');
  process.exit(2);
}

const env = { ...process.env, APP_VARIANT: 'test' };
// The bench marks belong to the bench release build, and app.config.ts refuses them here.
delete env.EXPO_PUBLIC_BENCH;

function expo(args) {
  const result = spawnSync('pnpm', ['exec', 'expo', ...args], {
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

expo(['prebuild', '--clean', '--platform', platform]);
expo([`run:${platform}`, ...rest]);

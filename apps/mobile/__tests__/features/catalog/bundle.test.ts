import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The screen catalog never reaches a build under the real app id (D-198). This exports the
// production Android bundle as a release build makes it and looks inside for the catalog's code
// and pictures.
//
// `--clear` matters. Expo writes EXPO_PUBLIC_ variables into the code when it transforms a file,
// and Metro's cache does not key on them, so a bench export earlier on the same machine would
// otherwise hand this one its transformed files, catalog included.

const MOBILE = join(__dirname, '../../..');
const SENTINEL = 'momentlens-screen-catalog-v1';

const filesUnder = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath, d.name));

describe('the release bundle under the real app id', () => {
  it('holds no catalog code and no catalog picture', () => {
    // The string the test looks for is still in the catalog's source.
    expect(readFileSync(join(MOBILE, 'src/features/catalog/session.ts'), 'utf8')).toContain(
      SENTINEL,
    );

    const out = mkdtempSync(join(tmpdir(), 'momentlens-catalog-bundle-'));
    // No variant and no EXPO_PUBLIC_ variable, as a release build under the real id has, and not
    // Jest's NODE_ENV=test, so the export picks production itself.
    const env: NodeJS.ProcessEnv = { ...process.env, EXPO_NO_DOTENV: '1', CI: '1' };
    for (const key of Object.keys(env))
      if (key.startsWith('EXPO_PUBLIC_') || key === 'APP_VARIANT' || key === 'NODE_ENV')
        delete env[key];
    try {
      const result = spawnSync(
        'pnpm',
        ['exec', 'expo', 'export', '--platform', 'android', '--output-dir', out, '--clear'],
        {
          cwd: MOBILE,
          env,
          encoding: 'utf8',
          maxBuffer: 64e6,
          shell: process.platform === 'win32',
        },
      );
      expect({ status: result.status, stderr: result.status === 0 ? '' : result.stderr }).toEqual({
        status: 0,
        stderr: '',
      });

      const js = filesUnder(join(out, '_expo/static/js/android'));
      expect(js.length).toBeGreaterThan(0);
      for (const file of js) {
        const bytes = readFileSync(file);
        expect(bytes.includes(SENTINEL)).toBe(false);
        expect(bytes.includes('catalog.invalid')).toBe(false);
      }

      // Expo names an exported asset by the MD5 of its bytes.
      const shipped = new Set(readdirSync(join(out, 'assets')));
      const pictures = filesUnder(join(MOBILE, 'assets/catalog')).map((file) =>
        createHash('md5').update(readFileSync(file)).digest('hex'),
      );
      expect(pictures.length).toBe(20);
      expect(pictures.filter((hash) => shipped.has(hash))).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 300_000);
});

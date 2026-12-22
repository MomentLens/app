// What phone.mjs reads off a screen, and what it refuses, with a stand-in for adb.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { age, cleanLog, describe, findTarget, inputText, linkFor } from './phone.mjs';

const node = (over) => ({
  ...{ id: '', text: '', desc: '', clickable: false, enabled: true, selected: false },
  ...{ bounds: [0, 0, 100, 100] },
  ...over,
});

test('a screen reads as one line per thing a person or a test can name', () => {
  const lines = describe([
    node({ bounds: [0, 0, 1000, 2000] }),
    node({ id: 'android:id/content' }),
    node({ id: 'join', desc: 'Join event, 3 guests', clickable: true, bounds: [0, 0, 200, 100] }),
    node({ text: 'Join event', bounds: [10, 10, 100, 50] }),
    node({ text: 'Join event', bounds: [10, 500, 100, 550], enabled: false }),
    node({ clickable: true, bounds: [900, 0, 1000, 100] }),
    node({ text: '\u{F0A17}', bounds: [900, 0, 1000, 100] }),
    node({ desc: 'Mehndi, deleted, save photos by Jan 4', bounds: [0, 900, 1000, 1000] }),
    node({ text: 'Deleted · Save photos by Jan 4', bounds: [10, 950, 900, 990] }),
  ]);
  assert.deepEqual(lines, [
    '100,50     #join "Join event, 3 guests" tap',
    '55,525     "Join event" disabled',
    '950,50     tap',
    '500,950    "Mehndi, deleted, save photos by Jan 4"',
  ]);
});

test('a name is a testID, then a whole label, then part of one, and never a guess', () => {
  const album1 = node({ desc: 'Album 1', clickable: true });
  const album10 = node({ desc: 'Album 10', clickable: true, bounds: [0, 200, 100, 300] });
  const save = node({ id: 'save', text: 'Album', bounds: [0, 400, 100, 500] });
  const all = [album1, album10, save];
  assert.equal(findTarget(all, 'save').node, save);
  assert.equal(findTarget(all, '#save').node, save);
  assert.equal(findTarget(all, 'Album 1').node, album1);
  assert.equal(findTarget(all, 'album 10').node, album10);
  assert.deepEqual(findTarget(all, 'album').node, save);
  assert.deepEqual(findTarget([album1, album10], 'album').several, ['Album 1', 'Album 10']);
  assert.deepEqual(findTarget(all, 'Share'), {});
  // The text inside a button is the button.
  const button = node({ desc: 'Send', clickable: true, bounds: [0, 0, 200, 100] });
  assert.equal(
    findTarget([button, node({ text: 'Send', bounds: [10, 10, 50, 50] })], 'Send').node,
    button,
  );
});

test('links, times, typed text and logs', () => {
  assert.equal(
    linkFor('test', '/catalog/album?role=guest'),
    'momentlens-test://catalog/album?role=guest',
  );
  assert.equal(linkFor('test', 'momentlens-test://x'), 'momentlens-test://x');
  assert.match(
    linkFor('real'),
    /^momentlens:\/\/expo-development-client\/\?url=http%3A%2F%2Flocalhost%3A8081$/,
  );
  assert.equal(linkFor('bench'), null);
  assert.equal(age('5m'), 300);
  assert.equal(age('5'), null);
  assert.equal(inputText("it's $HOME"), "'it'\\''s%s$HOME'");
  assert.deepEqual(
    cleanLog('--------- beginning of main\nI ReactNativeJS: MLBENCH {}\nE crash\n'),
    ['E crash'],
  );
});

const posix = { skip: process.platform === 'win32' && 'the stand-in for adb is a shell script' };
const phone = (t, { locked = false, state = 'device', installed = true } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const xml =
    '<hierarchy><node text="" resource-id="join" content-desc="Join" clickable="true" enabled="true" bounds="[0,0][200,100]" /><node text="" resource-id="off" content-desc="Off" clickable="true" enabled="false" bounds="[0,200][200,300]" /></hierarchy>';
  writeFileSync(
    join(dir, 'adb'),
    `#!/bin/sh
echo "$*" >> '${dir}/log'
case "$*" in
  "devices -l") printf 'List of devices attached\\nABC %s model:Pixel_7_Pro\\n' '${state}' ;;
  *"window policy"*) echo 'showing=${locked}' ;;
  *push*) echo 'no reader here' >&2; exit 1 ;;
  *uiautomator*) echo '${xml}' ;;
  *"pm path"*) ${installed ? 'echo package:/x' : 'exit 1'} ;;
  *manufacturer*) echo Google ;;
esac
`,
  );
  chmodSync(join(dir, 'adb'), 0o755);
  const script = fileURLToPath(new URL('phone.mjs', import.meta.url));
  return {
    run: (...args) => {
      const r = spawnSync(process.execPath, [script, ...args], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
      });
      return { code: r.status, text: `${r.stdout}${r.stderr}` };
    },
    calls: () => readFileSync(join(dir, 'log'), 'utf8'),
  };
};

test('tap finds the thing by name, taps its middle and prints what follows', posix, (t) => {
  const p = phone(t);
  const { code, text } = p.run('tap', 'Join');
  assert.equal(code, 0, text);
  assert.match(p.calls(), /shell input tap 100 50/);
  assert.match(text, /#join "Join" tap/);
  assert.match(p.run('tap', 'Off').text, /"Off" is disabled/);
  const missing = p.run('tap', 'Share');
  assert.equal(missing.code, 1);
  assert.match(missing.text, /#join[\s\S]*nothing on this screen is "Share"/);
});

test(
  'a locked phone, one that is not allowed and a missing build stop with what to do',
  posix,
  (t) => {
    const locked = phone(t, { locked: true });
    assert.match(locked.run('see').text, /Ask the developer to unlock it/);
    assert.match(locked.calls(), /KEYCODE_WAKEUP/);
    assert.match(phone(t, { state: 'unauthorized' }).run('see').text, /Allow USB debugging/);
    assert.match(
      phone(t, { installed: false }).run('open').text,
      /pnpm --filter mobile android:test/,
    );
  },
);

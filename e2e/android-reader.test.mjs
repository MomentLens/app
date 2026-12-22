import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { frameReader, talkToReader } from './android-reader.mjs';

const frame = (head, body = '') => Buffer.concat([Buffer.from(`${head}\n`), Buffer.from(body)]);

function fakeProgram() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const asked = [];
  child.stdin.on('data', (chunk) => asked.push(...String(chunk).trim().split('\n')));
  return { child, asked, say: (...args) => child.stdout.write(frame(...args)) };
}

test('frameReader cuts frames out of any chunks and skips what Android prints around them', () => {
  // The picture holds a newline and text that looks like a frame.
  const png = Buffer.from('\x89PNG\n2 tree 3 still\n', 'latin1');
  const bytes = Buffer.concat([
    Buffer.from('WARNING: linker: something\n'),
    frame('0 ready 0 -'),
    frame('1 tree 7 still', '<node/>'),
    frame(`1 png ${png.length} abc123`, png),
    frame('2 error 4 -', 'gone'),
  ]);
  for (const size of [1, 7, bytes.length]) {
    const frames = [];
    const read = frameReader((found) => frames.push(found));
    for (let at = 0; at < bytes.length; at += size) read(bytes.subarray(at, at + size));
    assert.deepEqual(
      frames.map(({ id, kind, note }) => `${id} ${kind} ${note}`),
      ['0 ready -', '1 tree still', '1 png abc123', '2 error -'],
      `chunks of ${size}`,
    );
    assert.ok(frames[2].body.equals(png));
  }
});

test('talkToReader returns the tree first and the picture when the phone has encoded it', async () => {
  const { child, asked, say } = fakeProgram();
  const reader = talkToReader(child, { answerMs: 500 });
  say('0 ready 0 -');
  await reader.ready();

  const first = reader.snapshot({ stillMs: 4000 });
  say('1 tree 7 moving', '<node/>');
  const { xml, still, picture } = await first;
  assert.deepEqual([xml, still], ['<node/>', false]);
  const second = reader.snapshot({ stillMs: 0 });
  say('1 png 3 h1', 'one');
  say('2 tree 4 still', '<a/>');
  assert.equal((await second).still, true);
  assert.deepEqual([(await picture).png.toString(), (await picture).hash], ['one', 'h1']);
  assert.deepEqual(asked, ['snap 1 4000', 'snap 2 0']);
});

test('negative: talkToReader fails every wait when the program reports an error, stops or goes quiet', async () => {
  const failing = fakeProgram();
  const reader = talkToReader(failing.child, { answerMs: 500 });
  const refused = reader.snapshot({ stillMs: 0 });
  failing.say('1 error 9 -', 'no window');
  await assert.rejects(refused, /reader: no window/);

  const pending = reader.snapshot({ stillMs: 0 });
  failing.child.stderr.write('java.lang.SecurityException');
  await new Promise((resolve) => setImmediate(resolve));
  failing.child.emit('exit', 137);
  await assert.rejects(pending, /stopped \(137\) java\.lang\.SecurityException/);
  await assert.rejects(reader.snapshot({ stillMs: 0 }), /stopped \(137\)/);

  const quiet = talkToReader(fakeProgram().child, { answerMs: 10 });
  await assert.rejects(quiet.ready(), /no sign of life/);
  await assert.rejects(quiet.snapshot({ stillMs: 0 }), /no answer/);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { whyNoAnswer } from './database-answers.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'database-answers.mjs');
const address = (port) => `postgresql://someone:hunter2@127.0.0.1:${port}/postgres`;

// A server that does one thing with each connection, for as long as the test runs.
async function listen(t, onConnection) {
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    onConnection(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server.address().port;
}

async function closedPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

for (const letter of ['S', 'N'])
  test(`a Postgres that answers ${letter} is there`, async (t) => {
    const port = await listen(t, (s) =>
      s.once('data', (sent) => {
        assert.equal(sent.readInt32BE(0), 8);
        assert.equal(sent.readInt32BE(4), 80877103);
        s.write(letter);
      }),
    );
    assert.equal(await whyNoAnswer(address(port)), null);
  });

test('a tunnel with nothing behind it does not count', async (t) => {
  const port = await listen(t, (s) => s.once('data', () => s.end()));
  assert.equal(await whyNoAnswer(address(port)), 'the connection closed with no answer');
});

test('a server that never answers is given up on', async (t) => {
  const port = await listen(t, () => undefined);
  assert.equal(await whyNoAnswer(address(port), 50), 'no answer in 0.05 s');
});

test('another kind of server does not count', async (t) => {
  const port = await listen(t, (s) => s.write('HTTP/1.1 400 Bad Request\r\n\r\n'));
  assert.equal(await whyNoAnswer(address(port)), 'what answered is not Postgres');
});

test('a closed port says so at once, and the address is never printed', async () => {
  const r = spawnSync(process.execPath, [script, 'SOME_URL'], {
    encoding: 'utf8',
    env: { ...process.env, SOME_URL: address(await closedPort()) },
  });
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), 'ECONNREFUSED');
  assert.doesNotMatch(r.stdout + r.stderr, /hunter2/);
});

test('an address that is not one is refused without being printed', async () => {
  assert.equal(await whyNoAnswer('hunter2'), 'the address is not valid');
});

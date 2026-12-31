import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

import { expect, it } from '@jest/globals';

import { createDatabase } from '../../src/db/sql';

// The pool opens up to ten connections at once and postgres.js counts each failure as a retry, so
// one burst reaches the longest wait. On its default, 10 to 20 s, the API kept answering 500 after
// Postgres was back.
it('knocks about once a second on a database that drops every connection', async () => {
  const knocks: number[] = [];
  const server = createServer((socket) => {
    knocks.push(performance.now());
    socket.on('error', () => undefined);
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const sql = createDatabase(`postgres://api:unused@127.0.0.1:${port}/postgres`);
  try {
    const started = performance.now();
    // Requests keep arriving, as phones keep asking.
    while (performance.now() - started < 4000) {
      for (let i = 0; i < 10; i += 1) void sql`select 1`.catch(() => undefined);
      await sleep(50);
    }
    const burst = knocks.filter((at) => at - started < 500);
    const later = knocks.filter((at) => at - started >= 500);
    expect(burst.length).toBeGreaterThan(1);
    // Waits of 0.5 to 1 s fit 3 to 7 times in the 3.5 s left.
    expect(later.length).toBeGreaterThanOrEqual(2);
    expect(later.length).toBeLessThanOrEqual(8);
  } finally {
    await sql.end({ timeout: 0 });
    server.close();
  }
}, 15_000);

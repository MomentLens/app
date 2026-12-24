// The HTTP server around the app: its limits on a slow client, and a stop that finishes the
// requests it has (sys-api-08).
import { once } from 'node:events';
import type { RequestListener, Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from '@jest/globals';
import { pino } from 'pino';

import { createApiServer, stopServer } from '../../src/server';
import { silentNotifier, trackSends } from '../../src/services/push';

const logger = pino({ level: 'silent' });
const nothing = () => undefined;
const servers: Server[] = [];

async function listen(
  app: RequestListener,
  limits?: Parameters<typeof createApiServer>[1],
): Promise<{ server: Server; port: number }> {
  const server = createApiServer(app, limits);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port };
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

describe('stopServer', () => {
  it('finishes the request it has, refuses a new one, and then cleans up', async () => {
    const order: string[] = [];
    let answer: () => void = nothing;
    const { server, port } = await listen((_req, res) => {
      answer = () => {
        order.push('answered');
        res.end('done');
      };
    });
    const arrived = once(server, 'request');
    const running = fetch(`http://127.0.0.1:${port}/`);
    await arrived;
    const stopping = stopServer(
      server,
      () => {
        order.push('cleaned up');
        return Promise.resolve();
      },
      { logger },
    );
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    answer();
    await expect((await running).text()).resolves.toBe('done');
    await expect(stopping).resolves.toBe(true);
    expect(order).toEqual(['answered', 'cleaned up']);
  });

  it('gives up at the deadline on a request that never ends', async () => {
    const { server, port } = await listen(nothing);
    const arrived = once(server, 'request');
    fetch(`http://127.0.0.1:${port}/`).catch(nothing);
    await arrived;
    await expect(
      stopServer(server, () => Promise.resolve(), { logger, timeoutMs: 50 }),
    ).resolves.toBe(false);
  });
});

it('waits for a push that was sent without waiting', async () => {
  let deliver: () => void = nothing;
  const sent = trackSends({
    ...silentNotifier,
    eventDeleted: () => new Promise<void>((resolve) => (deliver = resolve)),
  });
  void sent.notifier.eventDeleted('event', 'admin');
  let settled = false;
  const waiting = sent.settled().then(() => (settled = true));
  await new Promise((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  deliver();
  await waiting;
});

it('drops a client that never finishes its headers', async () => {
  const { port } = await listen((_req, res) => res.end(), {
    headersTimeout: 100,
    requestTimeout: 100,
    connectionsCheckingInterval: 50,
  });
  const socket = connect(port, '127.0.0.1');
  socket.write('GET / HTTP/1.1\r\nHost: a\r\n');
  const [answer] = (await once(socket, 'data')) as [Buffer];
  expect(answer.toString()).toContain('408');
  await once(socket, 'close');
});

it('sets limits shorter than Node’s own', async () => {
  const { server } = await listen((_req, res) => res.end());
  expect(server.headersTimeout).toBe(10_000);
  expect(server.requestTimeout).toBe(15_000);
});

// One log line per request, so the server's log gives p50 and p95 per route (sys-api-04).
import { afterAll, beforeAll, beforeEach, expect, it } from '@jest/globals';
import { pino } from 'pino';

import { startApp, testDeps } from '../support/app';
import type { RunningApp } from '../support/app';

const lines: Record<string, unknown>[] = [];
const logger = pino(
  { base: null },
  { write: (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>) },
);
let app: RunningApp;

beforeAll(async () => {
  app = await startApp(testDeps({ logger }));
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  lines.length = 0;
});

// The line is written once the response has closed, which the client can see a moment earlier.
async function logged(): Promise<Record<string, unknown> | undefined> {
  for (let i = 0; i < 50 && lines.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return lines.find((line) => line.msg === 'request');
}

it('logs the method, route, status and time of a request', async () => {
  await (await fetch(`${app.baseUrl}/health`)).text();
  const line = await logged();
  expect(line).toMatchObject({ method: 'GET', route: '/health', status: 200 });
  expect(line?.ms).toEqual(expect.any(Number));
});

it('logs the route pattern, and never an id, a query string, a token or a user', async () => {
  const id = '2f1c7a36-8a51-4c43-9b7c-6f2a1d0e5b11';
  await (
    await fetch(`${app.baseUrl}/events/${id}/media?cursor=secret-cursor`, {
      headers: { Authorization: 'Bearer secret-token' },
    })
  ).text();
  const line = await logged();
  expect(line).toMatchObject({ method: 'GET', route: '/events/:eventId/media', status: 401 });
  expect(Object.keys(line ?? {}).sort()).toEqual(
    ['level', 'method', 'ms', 'msg', 'route', 'status', 'time'].sort(),
  );
  expect(JSON.stringify(lines)).not.toMatch(new RegExp(`${id}|secret`));
});

it('names no path for a request that matched no route, since the path is the caller’s own text', async () => {
  await (await fetch(`${app.baseUrl}/someone@example.com`)).text();
  expect(await logged()).toMatchObject({ route: 'none', status: 404 });
  expect(JSON.stringify(lines)).not.toContain('example.com');
});

import { Hono } from 'hono';

import type { AppDeps } from './app';
import { createHandlers, createRunner, OTHER_ROUTES, ROUTES } from './http';

// The six measured calls on Hono (S-62, D-219). Everything around a handler is in http.ts.
export function createHonoApp(deps: AppDeps): (request: Request) => Response | Promise<Response> {
  const handlers = createHandlers(deps);
  const run = createRunner(deps);
  const app = new Hono({ strict: false });
  for (const [method, path, name] of ROUTES)
    app.on(method, path, (c) =>
      run(path, handlers[name], { request: c.req.raw, params: c.req.param() }),
    );
  for (const route of OTHER_ROUTES) {
    const [method = '', path = ''] = route.split(' ');
    app.on(method, path, (c) => run('none', handlers.missing, { request: c.req.raw, params: {} }));
  }
  app.notFound((c) => run('none', handlers.missing, { request: c.req.raw, params: {} }));
  return app.fetch;
}

import { Elysia } from 'elysia';

import type { AppDeps } from './app';
import { createHandlers, createRunner, OTHER_ROUTES, ROUTES } from './http';

// The six measured calls on Elysia (S-62, D-219). Everything around a handler is in http.ts.
// `parse: 'none'` leaves the body to http.ts, which reads it after the token check, as Express does.
export function createElysiaApp(deps: AppDeps): (request: Request) => Response | Promise<Response> {
  const handlers = createHandlers(deps);
  const run = createRunner(deps);
  const app = new Elysia();
  for (const [method, path, name] of ROUTES) {
    app.route(
      method,
      path,
      ({ request, params }) => run(path, handlers[name], { request, params }),
      {
        parse: 'none',
      },
    );
    // Express answers HEAD on every GET route.
    if (method === 'GET')
      app.route(
        'HEAD',
        path,
        ({ request, params }) => run(path, handlers[name], { request, params }),
        {
          parse: 'none',
        },
      );
  }
  for (const route of OTHER_ROUTES) {
    const [method = '', path = ''] = route.split(' ');
    app.route(
      method,
      path,
      ({ request }) => run('none', handlers.missing, { request, params: {} }),
      {
        parse: 'none',
      },
    );
  }
  app.onError(({ request, error, code }) =>
    run(
      'none',
      code === 'NOT_FOUND' || code === 'PARSE'
        ? handlers.missing
        : () => Promise.reject(error as Error),
      {
        request,
        params: {},
      },
    ),
  );
  app.compile();
  return app.fetch;
}

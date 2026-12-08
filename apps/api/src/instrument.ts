import * as Sentry from '@sentry/node';

// Loaded before index.js with `node --import` (Handbook §13), never imported by it. ESM runs every
// import before the importing module's own code, so a Sentry.init inside index.ts would run after
// express and http had already loaded, too late to wrap them. Without that wrapping, errors still
// arrive but lose the request they came from, and two concurrent requests can share one scope.
//
// Errors only, with no tracing or profiling. Sentry 11 collects request bodies, cookies, headers,
// the caller's IP and SQL parameters unless dataCollection turns each off, so every category is
// set here, to the restrictive baseline Sentry's v10-to-v11 guide gives for keeping v10's
// behaviour. Pre-flight's GPS readings and a QR's secret are request bodies, so a body never
// enters an error event (D-89); maxRequestBodySize stops the HTTP integration reading one at all.
//
// With SENTRY_DSN unset, as in tests, CI and most local runs, the SDK starts disabled and sends
// nothing. SENTRY_ENVIRONMENT tags each event: `local`, `development`, or `production` for the
// demo stack.
const HEADER_DENYLIST = { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] };

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.SENTRY_ENVIRONMENT,
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: { request: HEADER_DENYLIST, response: HEADER_DENYLIST },
    httpBodies: [],
    urlQueryParams: HEADER_DENYLIST,
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
  },
  integrations: [Sentry.httpIntegration({ maxRequestBodySize: 'none' })],
});

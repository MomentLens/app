// S-62's load: one version of the API, the six calls in the shares the app makes them (D-219,
// D-220). bench/ab.mjs writes the request list and starts this; S-61 runs it again in May.
//
//   k6 run -e BASE_URL=http://127.0.0.1:4701 -e PLAN=<plan.json> -e OUT=<out.json> \
//     -e MODE=rate -e RATE=400 -e SECONDS=3 -e CONNECTIONS=25 loadtest/endpoints.js
//
// MODE is `rate` (a fixed number of requests a second), `flat` (as fast as the API answers) or
// `all` (every request in the list once, to warm a version up). Requests go in the list's order,
// so every version gets the same ones.
import http from 'k6/http';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';

const plan = new SharedArray('plan', () => JSON.parse(open(__ENV.PLAN)));
const wrong = new Counter('wrong_answers');
const seconds = Number(__ENV.SECONDS || 3);
const vus = Number(__ENV.CONNECTIONS || 25);
const CALLS = ['health', 'events', 'album', 'changes', 'images', 'preflight'];

const scenarios = {
  rate: {
    executor: 'constant-arrival-rate',
    rate: Number(__ENV.RATE || 400),
    timeUnit: '1s',
    duration: `${seconds}s`,
    preAllocatedVUs: vus,
    // Room for a stall to show as slow answers. With none, k6 drops the requests it cannot send,
    // and the slowest moments go missing from the numbers.
    maxVUs: vus + 400,
  },
  flat: { executor: 'constant-vus', vus, duration: `${seconds}s` },
  all: { executor: 'shared-iterations', vus, iterations: plan.length, maxDuration: '60s' },
};

export const options = {
  scenarios: { load: scenarios[__ENV.MODE || 'rate'] },
  discardResponseBodies: true,
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'count'],
  // A threshold with no limit that can fail is how k6 is told to keep a number for each call.
  thresholds: Object.fromEntries(
    CALLS.map((call) => [`http_req_duration{call:${call}}`, ['max>=0']]),
  ),
};

export default function () {
  const r = plan[exec.scenario.iterationInTest % plan.length];
  const res = http.request(r.method, `${__ENV.BASE_URL}${r.path}`, r.body, {
    headers: r.headers,
    timeout: '10s',
    tags: { call: r.call, name: r.call },
  });
  // A pre-flight sent twice answers 200 the second time.
  if (res.status !== 200 && res.status !== 201) wrong.add(1, { status: String(res.status) });
}

export function handleSummary(data) {
  const time = (name) => {
    const v = data.metrics[name]?.values;
    return v ? { count: v.count, p50: v.med, p95: v['p(95)'], p99: v['p(99)'] } : null;
  };
  return {
    [__ENV.OUT]: JSON.stringify({
      requests: data.metrics.http_reqs?.values.count ?? 0,
      wrong: data.metrics.wrong_answers?.values.count ?? 0,
      // Requests k6 could not send in time, even so.
      late: data.metrics.dropped_iterations?.values.count ?? 0,
      ms: data.state.testRunDurationMs,
      all: time('http_req_duration'),
      calls: Object.fromEntries(CALLS.map((c) => [c, time(`http_req_duration{call:${c}}`)])),
    }),
  };
}

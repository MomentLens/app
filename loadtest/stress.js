// k6 stress run: PHONES phones arrive in steps and stay, UPLOAD_SHARE of them also uploading photos
// with faces. It keeps climbing past every failure and reports how many phones each part of the
// server held. run-stress.mjs prepares and starts it. README.md, "Stress mode".

import { SharedArray } from 'k6/data';
import encoding from 'k6/encoding';
import exec from 'k6/execution';
import { Trend } from 'k6/metrics';

import { ROUTES } from './lib/api.js';
import { config, number, pick } from './lib/config.js';
import { connectionLine } from './lib/live.mjs';
import { runPhone, scriptErrors } from './lib/phone.js';
import { arrivalMs, GUESTS_PER_EVENT, seating, stepAt, totalSeconds } from './lib/plan.mjs';
import { uploadOne } from './lib/upload.js';

const phones = number('PHONES');
const guestsPerEvent = number('GUESTS_PER_EVENT', GUESTS_PER_EVENT);
const { guestsIn, isUploader, machineRange, phoneAt, uploadersIn, uploadPaceMs } =
  seating(guestsPerEvent);
const share = config.uploads ? number('UPLOAD_SHARE', 0.05) : 0;
const maxUploads = number('MAX_UPLOADS', 2000);
const perUser = number('PHONES_PER_USER', 50);
const plan = {
  steps: number('STEPS', 10),
  stepSeconds: number('STEP_SECONDS', 30),
  holdSeconds: number('HOLD', 60),
};
const [from, to] = machineRange(phones, __ENV.MACHINE || '1/1');
const mine = to - from;
if (mine < 1) throw new Error('This machine has no phones: use fewer machines');

const seed = `./.seed/${config.host}-phones`;
const readSeed = () => JSON.parse(open(`${seed}.json`));
const events = new SharedArray('events', () => readSeed().events);
// Each account's access token, signed in by seed.mjs just before the run.
const tokens = new SharedArray('tokens', () => JSON.parse(open(`${seed}-tokens.json`)));
const photos = new SharedArray('photos', () =>
  JSON.parse(open('./face-photos.json')).photos.map(({ name }) =>
    encoding.b64encode(open(`./.photos/${name}`, 'b')),
  ),
);
const thumbnail = open('./fixtures/thumb.webp', 'b');

if (!config.publishableKey) throw new Error('Set SUPABASE_PUBLISHABLE_KEY (README, "Setup")');
for (let e = phoneAt(from).event; e <= phoneAt(to - 1).event; e += 1) {
  const have = events[e] || { joined: 0, verified: 0 };
  if (have.joined < guestsIn(e, phones) || have.verified < uploadersIn(e, share)) {
    throw new Error(`Event ${e + 1} is not ready for this run. Seed it with run-stress.mjs.`);
  }
}

const paceMs = uploadPaceMs({
  from,
  to,
  share,
  maxUploads: (maxUploads * mine) / phones,
  plan,
});

// How late this machine's timers run. Above 250 ms the machine, not the server, sets the pace.
const loopDelay = new Trend('load_loop_delay', true);

// Every rule passes. k6 keeps a number per step only for the names that a rule mentions.
function thresholds() {
  const rules = { 'http_req_duration{server:api}': ['p(95)>=0'] };
  for (let step = 1; step <= plan.steps; step += 1) {
    const at = `{phase:${step}}`;
    for (const ep of parts) {
      rules[`http_req_duration{ep:${ep},phase:${step}}`] = ['p(95)>=0'];
      rules[`http_req_failed{ep:${ep},phase:${step}}`] = ['rate>=0'];
    }
    rules[`http_req_failed${at}`] = ['rate>=0'];
    rules[`http_req_duration{server:api,phase:${step}}`] = ['p(95)>=0'];
    rules[`load_loop_delay${at}`] = ['p(95)>=0'];
    for (const name of ['http_reqs', 'uploads_completed', 'upload_failures', ...liveCounts]) {
      rules[`${name}${at}`] = ['count>=0'];
    }
    rules[`realtime_join_duration${at}`] = ['p(95)>=0'];
  }
  return rules;
}
const liveCounts = [
  'realtime_sockets_opened',
  'realtime_sockets_refused',
  'realtime_server_closes',
];
const parts = ['event', 'sub_events', 'album_page', 'images'];
if (config.feed) parts.push('changes');
if (share > 0) parts.push('preflight', 'r2_put', 'complete');

export const options = {
  scenarios: {
    phones: {
      executor: 'per-vu-iterations',
      exec: 'drive',
      vus: Math.ceil(mine / perUser),
      iterations: 1,
      maxDuration: `${totalSeconds(plan) + 90}s`,
      gracefulStop: '5s',
    },
  },
  thresholds: thresholds(),
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max', 'count'],
  setupTimeout: '30s',
  // How many idle HTTP connections a k6 user keeps. A phone makes four calls at once when it opens
  // an event, and closing their connections each time runs this machine out of ports.
  batch: perUser * 4,
  batchPerHost: perUser * 4,
};

export function setup() {
  const t0 = Date.now() + 2000;
  // live.mjs reads this line, the ones each phone writes below and cleanup.mjs's from the log.
  console.log(`start ${t0}`);
  return { t0 };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

// One k6 user is up to PHONES_PER_USER phones on one event loop.
export async function drive({ t0 }) {
  const first = (exec.vu.idInInstance - 1) * perUser;
  const endAt = t0 + totalSeconds(plan) * 1000;
  const phaseNow = () => String(stepAt(Date.now() - t0, plan));
  let last = Date.now();
  const watch = setInterval(() => {
    const now = Date.now();
    if (now > t0) loopDelay.add(Math.max(0, now - last - 1000), { phase: phaseNow() });
    last = now;
  }, 1000);
  const all = [];
  for (let i = first; i < Math.min(first + perUser, mine); i += 1) {
    all.push(onePhone({ i, t0, endAt, phaseNow }));
  }
  await Promise.all(all);
  clearInterval(watch);
}

async function onePhone({ i, t0, endAt, phaseNow }) {
  await sleep(t0 + arrivalMs(i, mine, plan) - Date.now());
  const p = from + i;
  const { event, account } = phoneAt(p);
  const session = {
    accessToken: tokens[account],
    refreshToken: null,
    userId: `phone ${p}`,
    signedInAt: Date.now(),
  };
  const jobs = [
    runPhone({
      phaseNow,
      endAt,
      session,
      event: events[event],
      onConnection: (connection) => console.log(connectionLine(connection)),
      onRefused: (why) => console.log(`refused ${why}`),
    }),
  ];
  if (isUploader(p, share)) jobs.push(keepUploading({ p, account, session, endAt, phaseNow }));
  await Promise.all(jobs);
}

// One photo at a time, as the app's queue sends them. The next starts when the last one has
// finished and its turn has come (MAX_UPLOADS), whichever is later.
async function keepUploading({ p, account, session, endAt, phaseNow }) {
  const event = events[phoneAt(p).event];
  await sleep(Math.min(Math.random() * paceMs, endAt - Date.now()));
  for (let n = 0; Date.now() < endAt - 1000; n += 1) {
    const started = Date.now();
    const phase = phaseNow();
    let done = false;
    try {
      done = await uploadOne({
        token: session.accessToken,
        eventId: event.id,
        subEventId: pick(event.subEventIds),
        photo: new Uint8Array(encoding.b64decode(photos[(p + n) % photos.length], 'std')),
        thumbnail,
        nonce: `${p}-${n}-${t0Nonce}`,
        phase,
        // cleanup.mjs reads these lines back to know what to delete.
        onMedia: (id) => console.log(`media ${id} ${event.id} ${account}`),
      });
    } catch (error) {
      scriptErrors.add(1, { phase });
      console.error(`upload: ${error && error.stack ? error.stack : error}`);
    }
    // A refused phone waits before it tries again, as the app's queue does.
    const next = started + Math.max(paceMs, done ? 0 : 5000);
    await sleep(Math.min(next, endAt) - Date.now());
  }
}
// Different in every run, so a photo sent in an earlier run is never answered `duplicate`.
const t0Nonce = `${__ENV.RUN_ID || ''}-${Date.now()}`;

export function handleSummary(data) {
  const runId = __ENV.RUN_ID || `stress-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const settings = {
    target: config.baseUrl,
    phones,
    guestsPerEvent,
    machine: __ENV.MACHINE || '1/1',
    share,
    maxUploads,
    plan,
    live: config.live,
    routes: Object.fromEntries(parts.map((ep) => [ep, ROUTES[ep]])),
  };
  return { [`results/${runId}-k6.json`]: JSON.stringify({ settings, data }) };
}

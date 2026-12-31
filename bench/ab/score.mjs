// Turns S-62's turns into its scorecard and names a winner by the rule in docs/WorkSlices.md
// (D-219, D-220). No I/O, so bench/ab.test.mjs can hold every branch of the rule.

export const WIN = 0.1;
// Fewer turns than this name no winner (D-220): a trial of 8 rounds could not tell 10% from noise.
export const ROUNDS = { work: 24, time: 24, memory: 24, scaling: 12 };
// Today's API, started a second time. The gap between the two is the noise.
export const NOISE_ID = 'noise';

// What each heading is judged on. Lower is better for all four.
export const HEADINGS = {
  work: {
    what: 'server CPU for a request',
    unit: 'us',
    of: (t) => t.server?.apiUs + t.server?.dbUs,
  },
  time: { what: 'P95', unit: 'ms', of: (t) => t.server?.p95 },
  memory: { what: 'memory, loaded', unit: 'MB', of: (t) => t.server?.mb },
  scaling: { what: 'P95 with 800 connections', unit: 'ms', of: (t) => t.open?.p95 },
};
// Reported beside them and never scored.
export const API_ALONE = {
  what: 'API CPU for a request, database faked',
  unit: 'us',
  of: (t) => t.api?.apiUs,
};

export function median(list) {
  const a = [...list].sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

// The value a t-distribution stays within 95% of the time, by its series around the normal one.
// Within 1% from 5 degrees of freedom up.
export function t95(df) {
  const z = 1.959964;
  return (
    z +
    (z ** 3 + z) / (4 * df) +
    (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df ** 2) +
    (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / (384 * df ** 3)
  );
}

// How much less `head` uses than `base`, from pairs measured in the same round: the average and its
// 95% range, as fractions. 0.1 is 10% less, and a negative number is more.
export function gain(base, head) {
  const logs = [];
  for (const [round, value] of head)
    if (base.has(round)) logs.push(Math.log(value / base.get(round)));
  if (logs.length < 6) return null;
  const mean = logs.reduce((a, x) => a + x, 0) / logs.length;
  const spread = Math.sqrt(logs.reduce((a, x) => a + (x - mean) ** 2, 0) / (logs.length - 1));
  const half = (t95(logs.length - 1) * spread) / Math.sqrt(logs.length);
  const saved = (log) => 1 - Math.exp(log);
  return {
    mean: saved(mean),
    low: saved(mean + half),
    high: saved(mean - half),
    rounds: logs.length,
  };
}

export function verdict(g, noise) {
  if (g === null || noise === null) return 'not measured';
  const bar = Math.max(Math.abs(noise.low), Math.abs(noise.high));
  // A tolerance far below any real change, so rounding cannot turn exactly 10% into less.
  if (g.mean >= WIN - 1e-9 && g.low > bar) return 'wins';
  if (g.mean <= -WIN + 1e-9 && g.high < -bar) return 'loses';
  return 'same';
}

// turns: [{ id, round, server?, open?, api? }]. Rounds a version missed are left out of its pairs.
function series(turns, id, heading) {
  const out = new Map();
  for (const t of turns) {
    if (t.id !== id) continue;
    const value = heading.of(t);
    if (Number.isFinite(value) && value > 0) out.set(t.round, value);
  }
  return out;
}

export function compare(turns, today, base, head) {
  const out = {};
  for (const [name, heading] of Object.entries({ ...HEADINGS, api: API_ALONE })) {
    const noise = gain(series(turns, today, heading), series(turns, NOISE_ID, heading));
    const g = gain(series(turns, base, heading), series(turns, head, heading));
    out[name] = { ...g, verdict: verdict(g, noise) };
  }
  return out;
}

// True when `head` takes the place of the simpler version `base`.
export function replaces(comparison, gatesPassed) {
  const verdicts = Object.keys(HEADINGS).map((h) => comparison[h].verdict);
  return (
    gatesPassed &&
    !verdicts.includes('not measured') &&
    !verdicts.includes('loses') &&
    verdicts.filter((v) => v === 'wins').length >= 2
  );
}

export function decide({ turns, versions, today, failed }) {
  const passed = (id) => (failed[id] ?? ['the gates did not run']).length === 0;
  const values = {};
  for (const id of [...versions.map((v) => v.id), NOISE_ID]) {
    values[id] = {};
    for (const [name, heading] of Object.entries({ ...HEADINGS, api: API_ALONE })) {
      const list = [...series(turns, id, heading).values()];
      values[id][name] = list.length ? median(list) : null;
    }
  }
  const against = (base, id) => ({
    base,
    ...compare(turns, today, base, id),
  });
  // Each version against the one it changes a single thing in.
  const oneChange = Object.fromEntries(
    versions.filter((v) => v.simpler).map((v) => [v.id, against(v.simpler, v.id)]),
  );

  const stacks = versions.filter((v) => v.stack);
  const missing = [today, NOISE_ID, ...stacks.map((v) => v.id)].filter((id) =>
    Object.entries(ROUNDS).some(([h, least]) => series(turns, id, HEADINGS[h]).size < least),
  );
  let standing = today;
  const beat = [];
  // Better than today's API, but only by what the simpler version it builds on had gained already.
  const borrowed = [];
  let winner = null;
  let why;
  if (missing.length) why = `not measured in full: ${missing.join(', ')}`;
  else {
    // The runtime first. The rest have to beat the version they change one thing in, and also
    // whichever version stands, so none wins on a gain that is the runtime's.
    const [runtime, ...rest] = stacks;
    if (replaces(oneChange[runtime.id], passed(runtime.id))) standing = runtime.id;
    for (const v of rest) {
      const overStanding =
        v.simpler === standing || replaces(against(standing, v.id), passed(v.id));
      if (overStanding && replaces(oneChange[v.id], passed(v.id))) beat.push(v.id);
      else if (overStanding && standing !== v.simpler) borrowed.push(v.id);
    }
    if (beat.length > 1) why = `${beat.join(' and ')} both beat ${standing}, so Ukasha decides`;
    else if (beat.length === 0 && borrowed.length) {
      why = `${borrowed.join(' and ')} beat ${standing} but not ${runtime.id}, which fell short of it alone, so Ukasha decides`;
    } else {
      winner = beat[0] ?? standing;
      why =
        winner === today
          ? 'no version took two headings from it without losing one'
          : `it took two or more headings from ${beat.length ? standing : today} and lost none`;
    }
  }
  return { values, oneChange, standing, beat, winner, why };
}

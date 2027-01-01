// Judges a stress run's live updates: which each phone heard, how late, and which it never heard.
//
// A live message carries a change number and no time (D-223), so a phone alone cannot tell how late
// it is. stress.js logs one line for each connection with every number it heard, and this joins them
// with the time each photo was published, from the server. Plain JavaScript, so node --test covers it.

import { stepAt } from './plan.mjs';

// An update published this close to the end of a connection may still have been on its way.
const GRACE_MS = 5000;

// D-224's marks. S-88's runs of 1,000 and 1,500 phones in one event have to meet them too (D-225).
export const MARKS = { lagP95: 508, apiP95: 300 };

// One connection, as stress.js logs it. `heard` holds [number, ms since it opened], and null in place
// of the number for a `catch_up`.
export function connectionLine({ eventId, openedAt, closedAt, code, heard }) {
  const list = heard.map(([number, ms]) => `${number ?? 'c'}:${ms}`).join(',');
  return `live ${eventId} ${openedAt} ${closedAt} ${code} ${list || '-'}`;
}

// Reads k6's console output, `time="..." level=info msg="live ..." source=console`.
export function readLog(log) {
  const start = /msg="start (\d+)"/.exec(log);
  const connections = [];
  for (const match of log.matchAll(/msg="live (\S+) (\d+) (\d+) (\d+) ([^\s"]+)"/g)) {
    const [, eventId, openedAt, closedAt, code, list] = match;
    const connection = {
      ...{ eventId, openedAt: Number(openedAt), closedAt: Number(closedAt), code: Number(code) },
      ...{ heard: new Map(), catchUps: [] },
    };
    for (const item of list === '-' ? [] : list.split(',')) {
      const [number, ms] = item.split(':');
      const at = connection.openedAt + Number(ms);
      if (number === 'c') connection.catchUps.push(at);
      else if (!connection.heard.has(Number(number))) connection.heard.set(Number(number), at);
    }
    connections.push(connection);
  }
  const refusals = {};
  for (const [, why] of log.matchAll(/msg="refused (.*?)" source=console/g)) {
    refusals[why] = (refusals[why] ?? 0) + 1;
  }
  return { startedAt: start && Number(start[1]), connections, refusals };
}

export function p95(values) {
  if (!values.length) return null;
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

// `published` is every photo the server published in the run, { eventId, number, at }, with `at` on
// the server's clock, which runs `clockAheadMs` ahead of this machine's.
//
// An update counts as lost when a phone's connection was open as the photo was published and for 5 s
// after, and it neither heard the number nor was told to catch up later on that connection. The feed
// may still have brought the photo, so this is stricter than what a person would see.
export function judgeLive({ connections, startedAt }, published, { plan, clockAheadMs = 0 }) {
  const events = new Map(); // event id -> number -> ms on this machine's clock
  for (const { eventId, number, at } of published) {
    if (!events.has(eventId)) events.set(eventId, new Map());
    events.get(eventId).set(number, at - clockAheadMs);
  }
  // A number that some phone heard and no photo holds now was a change that a later one replaced.
  const replaced = new Map(); // event id -> number -> when the first phone heard it
  for (const { eventId, heard } of connections) {
    for (const [number, at] of heard) {
      if (events.get(eventId)?.has(number)) continue;
      if (!replaced.has(eventId)) replaced.set(eventId, new Map());
      const numbers = replaced.get(eventId);
      numbers.set(number, Math.min(at, numbers.get(number) ?? Infinity));
    }
  }

  const lags = [];
  const byStep = {};
  const closes = {};
  const counts = { expected: 0, lost: 0, caughtUp: 0, unknown: 0 };
  for (const connection of connections) {
    const { eventId, openedAt, closedAt, code, heard, catchUps } = connection;
    closes[code] = (closes[code] ?? 0) + 1;
    const known = [...(events.get(eventId) ?? []), ...(replaced.get(eventId) ?? [])];
    for (const [number, at] of known) {
      if (at < openedAt) continue;
      const arrived = heard.get(number);
      if (arrived !== undefined) {
        counts.expected += 1;
        if (events.get(eventId)?.has(number)) {
          const lag = arrived - at;
          lags.push(lag);
          (byStep[stepAt(arrived - startedAt, plan)] ??= []).push(lag);
        }
      } else if (at <= closedAt - GRACE_MS) {
        counts.expected += 1;
        if (catchUps.some((caught) => caught >= at)) counts.caughtUp += 1;
        else counts.lost += 1;
      }
    }
  }
  // The numbers of one event have no gaps (D-216). One that no photo holds and nobody heard cannot
  // be placed in time, so nobody can say who should have heard it.
  for (const eventId of new Set([...events.keys(), ...replaced.keys()])) {
    const numbers = [
      ...(events.get(eventId)?.keys() ?? []),
      ...(replaced.get(eventId)?.keys() ?? []),
    ];
    const [low, high] = numbers.reduce(
      ([a, b], n) => [Math.min(a, n), Math.max(b, n)],
      [Infinity, 0],
    );
    counts.unknown += high - low + 1 - numbers.length;
  }
  return {
    ...counts,
    heard: lags.length,
    lagP95: p95(lags),
    byStep: Object.fromEntries(
      Object.entries(byStep).map(([step, all]) => [step, { count: all.length, p95: p95(all) }]),
    ),
    closes,
  };
}

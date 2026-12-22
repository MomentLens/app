// Reads a finished stress run: what happened in each step, and at how many phones each part of the
// server broke. Plain JavaScript over k6's summary data, so node --test covers it.

import { phonesAt, stepLength } from './plan.mjs';

// The ladder's limits (README, "Pass criteria"), so "broke" means the same in both tests.
export const LIMITS = { p95: 500, errors: 0.01, joinP95: 1000, lagP95: 2000 };
// A step with fewer requests than this says nothing about a part.
const FEWEST = 20;

const pct = (value) => `${(value * 100).toFixed(value < 0.1 ? 1 : 0)}% errors`;
const ms = (value) => `P95 ${Math.round(value)} ms`;

function reader(data) {
  return (name, stat) => {
    const metric = data.metrics[name];
    return metric && metric.values[stat] !== undefined ? metric.values[stat] : 0;
  };
}

function endpointCheck(ep) {
  return (read, step) => {
    const at = `{ep:${ep},phase:${step}}`;
    if (read(`http_req_duration${at}`, 'count') < FEWEST) return null;
    const p95 = read(`http_req_duration${at}`, 'p(95)');
    const errors = read(`http_req_failed${at}`, 'rate');
    // A PUT goes to R2 over the load machine's own uplink, so only its errors count.
    const slow = ep !== 'r2_put' && p95 >= LIMITS.p95;
    const why = [errors >= LIMITS.errors && pct(errors), slow && ms(p95)].filter(Boolean);
    return { bad: why.length > 0, detail: why.length ? why.join(', ') : ms(p95) };
  };
}

function connectCheck(read, step, phones) {
  const at = `{phase:${step}}`;
  const refused = read(`realtime_sockets_refused${at}`, 'count');
  const dropped = read(`realtime_server_closes${at}`, 'count') - refused;
  const errors = read(`realtime_channel_errors${at}`, 'count');
  const total = refused + dropped + errors;
  if (total + read(`realtime_sockets_opened${at}`, 'count') < FEWEST) return null;
  const p95 = read(`realtime_join_duration${at}`, 'p(95)');
  const why = [
    refused && `${refused} connections refused`,
    dropped && `${dropped} dropped`,
    errors && `${errors} channel errors`,
  ].filter(Boolean);
  const bad = total > phones * LIMITS.errors || p95 >= LIMITS.joinP95;
  return { bad, detail: [...why, `join ${ms(p95)}`].join(', ') };
}

function deliveryCheck(read, step) {
  const at = `{phase:${step}}`;
  if (read(`realtime_delivery_lag${at}`, 'count') < FEWEST) return null;
  const p95 = read(`realtime_delivery_lag${at}`, 'p(95)');
  return { bad: p95 >= LIMITS.lagP95, detail: ms(p95) };
}

// A part broke at the first step that fails with the next judged step failing too, or with none
// after it. One slow step that recovers is noise, not a limit.
export function findBreak(results) {
  const judged = results.filter((r) => r.result !== null);
  const at = judged.findIndex(
    (r, i) => r.result.bad && (i === judged.length - 1 || judged[i + 1].result.bad),
  );
  return {
    judged: judged.length > 0,
    held: at === -1 ? judged.at(-1) : at > 0 ? judged[at - 1] : null,
    broke: at === -1 ? null : judged[at],
  };
}

export function readRun(data, { phones, plan, routes }) {
  const read = reader(data);
  const steps = Array.from({ length: plan.steps }, (_, i) => i + 1);
  const over = (check) =>
    steps.map((step) => {
      const count = phonesAt(step, phones, plan);
      return { step, phones: count, result: check(read, step, count) };
    });
  const parts = [
    ...Object.entries(routes).map(([ep, name]) => ({
      name,
      ...findBreak(over(endpointCheck(ep))),
    })),
    { name: 'Live updates: connecting', ...findBreak(over(connectCheck)) },
    { name: 'Live updates: delivery', ...findBreak(over(deliveryCheck)) },
  ].filter((part) => part.judged);
  parts.sort((a, b) => (a.broke ? a.broke.step : Infinity) - (b.broke ? b.broke.step : Infinity));

  let open = 0;
  const rows = steps.map((step) => {
    const at = `{phase:${step}}`;
    const count = (name) => read(`${name}${at}`, 'count');
    open += count('realtime_sockets_opened');
    open -= count('realtime_server_closes') - count('realtime_sockets_refused');
    const seconds = stepLength(step, plan);
    return {
      step,
      phones: phonesAt(step, phones, plan),
      requestsPerSecond: count('http_reqs') / seconds,
      errors: read(`http_req_failed${at}`, 'rate'),
      sockets: open,
      uploads: count('uploads_completed'),
      uploadFailures: count('upload_failures'),
      loopDelay: read(`load_loop_delay${at}`, 'p(95)'),
    };
  });
  return { parts, rows, loadMachineErrors: read('load_machine_errors', 'count') };
}

// `busiest` maps a step to the server process that used the most CPU in it, when the run sampled
// the server.
export function stressMarkdown({ parts, rows, loadMachineErrors }, { title, busiest = {} }) {
  const lines = [`## ${title}`, ''];
  const first = parts.find((part) => part.broke);
  lines.push(
    first
      ? `First to break: **${first.name}**, at ${first.broke.phones} phones (${first.broke.result.detail}).`
      : `Nothing broke at ${rows.at(-1).phones} phones.`,
    '',
  );
  if (loadMachineErrors) {
    lines.push(
      `**The load machine ran out of ports, files or buffers ${loadMachineErrors} times.** Some failures below are its own, not the server's. Use more machines (README, "Above one machine").`,
      '',
    );
  }
  const late = rows.find((row) => row.loopDelay >= 250);
  if (late) {
    lines.push(
      `**The load machine fell behind at ${late.phones} phones** (its timers ran ${Math.round(late.loopDelay)} ms late). Times above that count include its own delay.`,
      '',
    );
  }
  lines.push('| Part | Held at | Broke at | In that step |', '|---|---:|---:|---|');
  for (const { name, held, broke } of parts) {
    lines.push(
      `| ${name} | ${held ? held.phones : '-'} | ${broke ? broke.phones : '-'} | ${(broke ?? held).result.detail} |`,
    );
  }
  lines.push(
    '',
    '| Phones | Requests a second | Failed | Live connections open | Photos uploaded | Failed photos | Busiest on the server |',
    '|---:|---:|---:|---:|---:|---:|---|',
  );
  for (const row of rows) {
    lines.push(
      `| ${row.phones} | ${row.requestsPerSecond.toFixed(0)} | ${(row.errors * 100).toFixed(1)}% | ${row.sockets} | ${row.uploads} | ${row.uploadFailures} | ${busiest[row.step] ?? '-'} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

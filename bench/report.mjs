#!/usr/bin/env node
// Tables and charts from bench/results/ (D-188). Compares a result with the one before it on the
// same device and flags every metric that got worse by more than 10%, which a phase gate must fix
// or explain in writing. "More than": exactly 10% is not flagged (D-196).
//
//   node bench/report.mjs                          the newest result against its baseline
//   node bench/report.mjs <result.json>            that result against its baseline
//   node bench/report.mjs <result.json> --base <older.json>
//   node bench/report.mjs ... --charts <dir>        also an SVG per metric, every run on that device
//
// The baseline is the newest earlier result of the same kind on the same device that is not dirty.
// A dirty result is reported, never used as a baseline: its commit does not describe what ran.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

import { RESULTS_DIR } from './lib/result.mjs';

export const LIMIT = 0.1;

// How much `head` is worse than `base`, as a fraction of `base`, and whether that is over the limit.
// The comparison is written as a product, with a tolerance far below any real change, so that
// floating point cannot turn exactly 10% into 10.000000000000009% (0.33 against 0.3, say).
export function change(base, head, better) {
  const worseBy = better === 'higher' ? base - head : head - base;
  const fraction = base === 0 ? (worseBy > 0 ? Infinity : 0) : worseBy / Math.abs(base);
  const flagged = worseBy - LIMIT * Math.abs(base) > 1e-9 * Math.max(1, Math.abs(base));
  return { fraction, flagged };
}

export function compare(base, head) {
  const names = [...new Set([...Object.keys(head.metrics), ...Object.keys(base?.metrics ?? {})])];
  return names.sort().map((name) => {
    const h = head.metrics[name];
    const b = base?.metrics[name];
    if (!h) return { name, unit: b.unit, base: b.value, head: null, status: 'gone' };
    if (!b)
      return { name, unit: h.unit, base: null, head: h.value, samples: h.samples, status: 'new' };
    if (b.unit !== h.unit || b.better !== h.better)
      return { name, unit: h.unit, base: b.value, head: h.value, status: 'unit changed' };
    const c = change(b.value, h.value, h.better);
    return {
      name,
      unit: h.unit,
      better: h.better,
      base: b.value,
      head: h.value,
      samples: h.samples,
      fraction: c.fraction,
      status: c.flagged ? 'flagged' : 'ok',
    };
  });
}

export function loadResults(dir = RESULTS_DIR) {
  let files;
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  return files
    .map((f) => ({ path: join(dir, f), ...JSON.parse(readFileSync(join(dir, f), 'utf8')) }))
    .sort((a, b) => a.finished_at.localeCompare(b.finished_at));
}

const sameRig = (a, b) => a.kind === b.kind && a.device?.name === b.device?.name;

export function baselineFor(head, results) {
  return (
    results
      .filter((r) => r.path !== head.path && sameRig(r, head) && !r.dirty)
      .filter((r) => r.finished_at < head.finished_at)
      .at(-1) ?? null
  );
}

const num = (v) => (v === null || v === undefined ? '' : Number(v.toFixed(2)).toLocaleString('en'));
const pct = (f) => {
  if (!Number.isFinite(f)) return f === Infinity ? 'was 0' : '';
  if (f === 0) return '0%';
  return `${(Math.abs(f) * 100).toFixed(1)}% ${f > 0 ? 'worse' : 'better'}`;
};

export function markdown(base, head, rows) {
  const out = [];
  const label = (r) =>
    `${basename(r.path ?? '')} (commit ${r.commit.slice(0, 7)}${r.dirty ? ', dirty' : ''})`;
  out.push(`## ${head.kind} on ${head.device.name}`, '');
  out.push(`Head: ${label(head)}`);
  out.push(base ? `Baseline: ${label(base)}` : 'Baseline: none, so nothing is compared.');
  if (head.dirty) out.push('', `Head ran on a dirty tree: ${head.dirty_files.join(', ')}`);
  out.push(
    '',
    '| Metric | Unit | Baseline | Head | Change | Samples | |',
    '|---|---|---:|---:|---:|---:|---|',
  );
  for (const r of rows) {
    const flag = r.status === 'flagged' ? 'over 10%' : r.status === 'ok' ? '' : r.status;
    out.push(
      `| ${r.name} | ${r.unit} | ${num(r.base)} | ${num(r.head)} | ${pct(r.fraction)} | ${r.samples ?? ''} | ${flag} |`,
    );
  }
  // S-62's result compares versions with each other, which the table above cannot show (D-220).
  if (head.kind === 'ab') {
    out.push(
      '',
      '| Version | Against | Heading | Less by | 95% range | |',
      '|---|---|---|---:|---|---|',
    );
    for (const [id, { base: against, ...headings }] of Object.entries(head.conditions.compared))
      for (const [name, c] of Object.entries(headings))
        if (Number.isFinite(c.mean))
          out.push(
            `| ${id} | ${against} | ${name} | ${(c.mean * 100).toFixed(1)}% | ${(c.low * 100).toFixed(1)} to ${(c.high * 100).toFixed(1)}% | ${c.verdict} |`,
          );
    out.push('', `Winner: ${head.conditions.winner ?? 'none'}. ${head.conditions.why}.`);
  }
  const flagged = rows.filter((r) => r.status === 'flagged');
  out.push(
    '',
    flagged.length
      ? `${flagged.length} metric(s) worse by more than 10%: ${flagged.map((r) => r.name).join(', ')}.`
      : 'No metric is worse by more than 10%.',
  );
  return out.join('\n');
}

const escape = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

// One bar per run, oldest first, for one metric on one device. Plain SVG, no library.
export function chart(name, unit, history) {
  const runs = history.filter((r) => r.metrics[name]);
  const width = Math.max(320, 56 * runs.length + 80);
  const height = 240;
  const top = 32;
  const bottom = 48;
  const max = Math.max(...runs.map((r) => r.metrics[name].value), 0) || 1;
  const bars = runs
    .map((r, i) => {
      const v = r.metrics[name].value;
      const h = ((height - top - bottom) * v) / max;
      const x = 60 + i * 56;
      const y = height - bottom - h;
      return [
        `<rect x="${x}" y="${y.toFixed(1)}" width="40" height="${h.toFixed(1)}" fill="${r.dirty ? '#b8b2a7' : '#2f6f62'}"/>`,
        `<text x="${x + 20}" y="${(y - 4).toFixed(1)}" text-anchor="middle" font-size="10">${escape(num(v))}</text>`,
        `<text x="${x + 20}" y="${height - bottom + 14}" text-anchor="middle" font-size="10">${escape(r.commit.slice(0, 7))}</text>`,
        `<text x="${x + 20}" y="${height - bottom + 26}" text-anchor="middle" font-size="9" fill="#6b665e">${escape(r.finished_at.slice(5, 10))}</text>`,
      ].join('');
    })
    .join('\n  ');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="system-ui, sans-serif">
  <rect width="100%" height="100%" fill="#fbf8f3"/>
  <text x="12" y="20" font-size="13" font-weight="600">${escape(name)} (${escape(unit)}, ${runs[0]?.metrics[name].better ?? 'lower'} is better)</text>
  <line x1="52" y1="${height - bottom}" x2="${width - 12}" y2="${height - bottom}" stroke="#6b665e"/>
  ${bars}
</svg>
`;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { base: { type: 'string' }, charts: { type: 'string' }, dir: { type: 'string' } },
  });
  const results = loadResults(values.dir ? resolve(values.dir) : RESULTS_DIR);
  const read = (p) => ({ path: resolve(p), ...JSON.parse(readFileSync(resolve(p), 'utf8')) });
  const head = positionals[0] ? read(positionals[0]) : results.at(-1);
  if (!head) {
    console.log('No results in bench/results/ yet.');
    return;
  }
  const base = values.base ? read(values.base) : baselineFor(head, results);
  console.log(markdown(base, head, compare(base, head)));
  if (values.charts) {
    const dir = resolve(values.charts);
    mkdirSync(dir, { recursive: true });
    const history = results.filter((r) => sameRig(r, head));
    for (const [name, m] of Object.entries(head.metrics)) {
      const file = join(
        dir,
        `${head.kind}-${head.device.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${name}.svg`,
      );
      writeFileSync(file, chart(name, m.unit, history));
    }
    console.log(`\nCharts written to ${dir}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

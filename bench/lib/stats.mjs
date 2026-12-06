// Percentiles for the bench results (D-188, D-196). Nearest rank: the value at position
// ceil(p/100 * n) of the sorted samples, so every reported number is a time that really happened,
// never an interpolation between two runs.

export function percentile(values, p) {
  if (!values.length) throw new Error('A percentile needs at least one sample');
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}

// One metric for a result file. `stat` names the number that is the metric's value (p90 for touch
// acknowledgement, p50 for cold start); the others ride along for the report.
export function metric(values, { unit, better = 'lower', stat = 'p50' }) {
  const finite = values.filter(Number.isFinite);
  if (!finite.length) throw new Error('A metric needs at least one finite sample');
  const stats = {
    p50: percentile(finite, 50),
    p90: percentile(finite, 90),
    p95: percentile(finite, 95),
    min: Math.min(...finite),
    max: Math.max(...finite),
  };
  if (!(stat in stats)) throw new Error(`Unknown statistic ${stat}`);
  return { value: stats[stat], stat, unit, better, samples: finite.length, ...stats };
}

// A metric that is one reading, such as a file size.
export function single(value, { unit, better = 'lower' }) {
  if (!Number.isFinite(value)) throw new Error('A metric needs a finite value');
  return { value, stat: 'single', unit, better, samples: 1 };
}

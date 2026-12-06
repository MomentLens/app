// The dev server's "CPU Credits Remaining" from Azure Monitor (D-196). Throttling on the B-series
// VM shows as lost clock ticks, never as steal, so this number is the only record of whether a
// server or worker run had full CPU. AZURE_VM_ID is the VM's resource id, set in the shell that
// runs the bench (README.md); it stays out of .env.example so a teammate's check:machine passes.
import { spawnSync } from 'node:child_process';

export function vmId() {
  const id = process.env.AZURE_VM_ID;
  if (!id)
    throw new Error(
      'Set AZURE_VM_ID to the dev VM\'s resource id (README.md, "Server runs"). A server or worker result needs the VM\'s CPU credits, and none is written without them.',
    );
  return id;
}

function az(args) {
  const r = spawnSync('az', [...args, '-o', 'json'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (r.status !== 0)
    throw new Error(
      `az ${args[0]} ${args[1]} failed: ${r.stderr.trim().split('\n').at(-1)}. Is az signed in (az login)?`,
    );
  return JSON.parse(r.stdout);
}

// The newest one-minute reading in the last hour. Azure publishes it a few minutes late, so the
// reading's own time goes into the result beside it.
export function cpuCredits(id = vmId()) {
  const out = az([
    'monitor',
    'metrics',
    'list',
    '--resource',
    id,
    '--metrics',
    'CPU Credits Remaining',
    '--interval',
    'PT1M',
    '--aggregation',
    'Average',
    '--offset',
    '1h',
  ]);
  const points = (out.value?.[0]?.timeseries?.[0]?.data ?? []).filter((p) =>
    Number.isFinite(p.average),
  );
  const last = points.at(-1);
  if (!last)
    throw new Error('Azure returned no CPU credit reading for the last hour. Is the VM running?');
  return { credits: last.average, at: last.timeStamp };
}

export function vmSize(id = vmId()) {
  return az(['vm', 'show', '--ids', id, '--query', 'hardwareProfile.vmSize']);
}

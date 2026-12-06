// Where setup.mjs keeps the bench accounts and events for one server, how the run scripts read
// it, and when a bench event is too close to its end to use (card revision 4). The file holds the
// accounts' password, so git ignores bench/.state/ and nothing prints it.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bench = dirname(dirname(fileURLToPath(import.meta.url)));
const HOUR = 3600 * 1000;

// Each bench event has one sub-event, live for the whole of spec §4.17's 14-day cap (D-88).
export const EVENT_SPAN_MS = 14 * 24 * HOUR;
// setup.mjs replaces an event with less than this left, so a week of runs never meets an end.
export const REPLACE_WITHIN_MS = 2 * 24 * HOUR;
// A run refuses an event with less than this left: the longest run, ten rounds and a burst
// waiting on the worker, takes well under an hour, and a sub-event ending mid-run changes the
// status the run measures.
export const RUN_NEEDS_MS = 3 * HOUR;

export const statePath = (baseUrl) =>
  join(bench, '.state', `${new URL(baseUrl).host.replace(':', '_')}.json`);

export function readState(baseUrl) {
  try {
    return JSON.parse(readFileSync(statePath(baseUrl), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT')
      throw new Error(
        `No bench state for ${new URL(baseUrl).host}. Run node bench/setup.mjs first.`,
      );
    throw error;
  }
}

// Why setup.mjs must make a new event in place of `event`, or null when it can stay. `used` is
// the event's upload count (null when unknown); `budget` is how many more uploads the event must
// take before setup runs again, and `cap` the per-event limit. With no budget, only time counts.
export function replaceReason(event, { now, used = null, budget = 0, cap = Infinity }) {
  if (!event) return 'there is none yet';
  if (!event.endsAt) return 'the state file does not record when it ends';
  const left = Date.parse(event.endsAt) - now;
  if (left < REPLACE_WITHIN_MS)
    return `it ends at ${event.endsAt}, less than ${REPLACE_WITHIN_MS / (24 * HOUR)} days away`;
  if (budget > 0 && used === null) return 'its upload count could not be read';
  if (budget > 0 && used + budget > cap)
    return `it has ${used} uploads and ${budget} more would pass the cap of ${cap}`;
  return null;
}

// For the run scripts: stops before a run whose event could end while it runs.
export function assertLive(event, now = Date.now()) {
  const left = event?.endsAt ? Date.parse(event.endsAt) - now : -Infinity;
  if (!(left >= RUN_NEEDS_MS))
    throw new Error(
      `${event?.name ?? 'A bench event'} ends at ${event?.endsAt ?? 'an unrecorded time'}, less than ${RUN_NEEDS_MS / HOUR} hours from now. Run node bench/setup.mjs, which replaces it.`,
    );
}

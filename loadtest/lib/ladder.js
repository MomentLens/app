// guests.js's own settings, on top of config.js. Nothing here has a ceiling on load: GUESTS is
// limited only by how many accounts the seed file holds and by what one load machine can drive.

import { config as shared, number } from './config.js';
import { GUESTS_PER_EVENT } from './plan.mjs';

export { GUESTS_PER_EVENT };

export const config = {
  ...shared,
  // Guests this machine drives, and the index of its first account in the seed file. Several
  // machines split a large run by giving each its own ACCOUNT_OFFSET (README, "Above one machine").
  guests: number('GUESTS'),
  accountOffset: number('ACCOUNT_OFFSET', 0),
  // Guests that join a second. Realtime allows 100 joins a second in all (arch §7).
  // nginx lets one address sign in 60 times a minute after a burst of 30 (D-213).
  rampPerSecond: number('RAMP_PER_SEC', 1),
  settleSeconds: number('SETTLE', 30),
  holdSeconds: number('HOLD', 300),
  // Photos a minute in each event this machine drives.
  uploadsPerMinute: number('UPLOADS_PER_MIN', 10),
};

config.rampSeconds = Math.ceil(config.guests / config.rampPerSecond);
// Guests are connected and browsing from here on. Uploads start here too.
config.holdStartSeconds = config.rampSeconds + config.settleSeconds;
config.endSeconds = config.holdStartSeconds + config.holdSeconds;

if (config.accountOffset % GUESTS_PER_EVENT !== 0) {
  // Each machine must own whole events, or two machines would each upload to one event at the
  // full rate.
  throw new Error(`ACCOUNT_OFFSET must be a multiple of ${GUESTS_PER_EVENT}`);
}
// "ramp", "hold" or "end", from the run's start time in ms. Thresholds read only "hold".
export function phaseAt(t0, now = Date.now()) {
  const seconds = (now - t0) / 1000;
  if (seconds < config.holdStartSeconds) return 'ramp';
  if (seconds < config.endSeconds) return 'hold';
  return 'end';
}

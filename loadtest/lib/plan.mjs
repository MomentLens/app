// The shape of a stress run: which event, account and arrival time each phone has, which phones
// upload, and which step a moment belongs to. Plain JavaScript with no k6 import, so stress.js,
// seed.mjs and run-stress.mjs all work from the same numbers.

// Guests in one event, unless a run asks for another number. The API takes up to 1,500 (D-226).
// D-196's fixed load and every result before S-88 use 150, so a new number compares with no old one.
export const GUESTS_PER_EVENT = 150;

// One test account is the phone of five Guests, one in each of five events, so 25,000 phones need
// 5,100 sign-ups. The API sees a different membership each time, and no event holds an account twice.
// Not more than five: the API keeps 10 live connections an account and closes the oldest past that
// (apps/api/src/live/hub.ts). When a network fails, all five phones connect again before the API has
// noticed that the first five connections are gone.
export const EVENTS_PER_ACCOUNT = 5;

// Spec §4.17. The API refuses more.
export const UPLOADS_PER_EVENT = 2000;
// Photos an event keeps free, because a run sends about its number and not exactly that.
export const SPARE_UPLOADS = 50;

// Who sits where when an event holds `guestsPerEvent` Guests. Everything that depends on that number
// is in here, so no caller can leave it out and get 150 without noticing.
export function seating(guestsPerEvent = GUESTS_PER_EVENT) {
  // Phone p, counted from 0 over the whole run: its event, and the account signed in on it.
  function phoneAt(p) {
    const event = Math.floor(p / guestsPerEvent);
    const slot = p % guestsPerEvent;
    return { event, slot, account: firstAccount(event) + slot };
  }

  // Five events in a row share one block of accounts.
  function firstAccount(event) {
    return Math.floor(event / EVENTS_PER_ACCOUNT) * guestsPerEvent;
  }

  function eventCount(phones) {
    return Math.ceil(phones / guestsPerEvent);
  }

  function guestsIn(event, phones) {
    return Math.max(0, Math.min(guestsPerEvent, phones - event * guestsPerEvent));
  }

  function accountCount(phones) {
    const last = firstAccount(eventCount(phones) - 1);
    return last + Math.min(guestsPerEvent, phones - last * EVENTS_PER_ACCOUNT);
  }

  // How many of an event's Guests upload. The remainder carries from one event to the next, so 5% of
  // 150 is 7 Guests in one event and 8 in the next. The small term absorbs 0.07 * 150 = 10.500000001.
  function uploadersIn(event, share) {
    const upTo = (n) => Math.floor(n * guestsPerEvent * share + 1e-6);
    return upTo(event + 1) - upTo(event);
  }

  function isUploader(p, share) {
    const { event, slot } = phoneAt(p);
    return slot < uploadersIn(event, share);
  }

  // The phones machine "2/4" drives, as [from, to). Whole events, so two machines never drive one.
  function machineRange(phones, machine) {
    const match = /^(\d+)\/(\d+)$/.exec(machine);
    const [index, of] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
    if (index < 1 || index > of) throw new Error(`MACHINE must look like 1/4, not ${machine}`);
    const edge = (n) =>
      Math.min(phones, Math.round((eventCount(phones) * n) / of) * guestsPerEvent);
    return [edge(index - 1), edge(index)];
  }

  // Milliseconds from the start of one photo to the start of the next on an uploading phone, so that
  // this machine sends about `maxUploads` in all, spread over the run. 0 means back to back.
  function uploadPaceMs({ from, to, share, maxUploads, plan }) {
    if (!maxUploads) return 0;
    const end = totalSeconds(plan) * 1000;
    let present = 0;
    for (let p = from; p < to; p += 1) {
      if (isUploader(p, share)) present += end - arrivalMs(p - from, to - from, plan);
    }
    return present / maxUploads;
  }

  // Whether an event seeded earlier can serve as event number `event` of this run. Its accounts have
  // to be this run's, and it may not hold more Guests than the run asks for.
  function fits({ guestStart, joined }, event) {
    return guestStart === firstAccount(event) && joined <= guestsPerEvent;
  }

  return {
    ...{ phoneAt, firstAccount, eventCount, guestsIn, accountCount },
    ...{ uploadersIn, isUploader, machineRange, uploadPaceMs, fits },
  };
}

// The photos a run may send in all: `asked`, or what its events have room for when that is less.
export function photosAtMost(asked, { phones, guestsPerEvent, photosPerEvent }) {
  const room = UPLOADS_PER_EVENT - SPARE_UPLOADS - photosPerEvent;
  if (room < 1 && asked > 0) throw new Error(`${photosPerEvent} photos leave an event no room`);
  return Math.min(asked, room * seating(guestsPerEvent).eventCount(phones));
}

export function totalSeconds({ steps, stepSeconds, holdSeconds }) {
  return steps * stepSeconds + holdSeconds;
}

// When the i-th of this machine's n phones arrives, in ms from the start. Each step brings its
// share of the phones over its first third, and the rest of the step runs with all of them.
export function arrivalMs(i, n, { steps, stepSeconds }) {
  const position = (i * steps) / n;
  const step = Math.floor(position);
  return (step + (position - step) / 3) * stepSeconds * 1000;
}

// The step a moment belongs to, from 1. The hold after the last step counts as the last step.
export function stepAt(ms, { steps, stepSeconds }) {
  return Math.max(1, Math.min(steps, Math.floor(ms / 1000 / stepSeconds) + 1));
}

export function stepLength(step, { steps, stepSeconds, holdSeconds }) {
  return step === steps ? stepSeconds + holdSeconds : stepSeconds;
}

export function phonesAt(step, phones, { steps }) {
  return Math.round((phones * step) / steps);
}

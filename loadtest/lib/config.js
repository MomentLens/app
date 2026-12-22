// Settings both k6 scripts share, read from environment variables (`k6 run -e NAME=value`). The
// README lists each one. ladder.js adds guests.js's own, and plan.mjs holds stress.js's.

// What the app does, from apps/mobile. Kept in one place so a change in the app has one place to
// change here.
export const APP = {
  // use-media-realtime.ts: refetch once changes pause for 1 s, and at least every 4 s.
  quietMs: 1000,
  maxWaitMs: 4000,
  // realtime-js 2.116.0, RealtimeClient CONNECTION_TIMEOUTS.HEARTBEAT_INTERVAL.
  heartbeatMs: 25000,
  // realtime-js 2.116.0, RECONNECT_INTERVALS, then 10 s for every later try.
  reconnectMs: [1000, 2000, 5000, 10000],
  // use-album-images.ts: a signed thumbnail URL is asked for again after 45 minutes.
  renewImagesMs: 45 * 60 * 1000,
  // shared-types MAX_MEDIA_IMAGES_BATCH: the serving endpoint signs at most 50 ids a call.
  imagesBatch: 50,
  // Auth issues 3600 s access tokens (arch §7). Refresh well before that.
  refreshTokenMs: 50 * 60 * 1000,
};

export function number(name, fallback) {
  const raw = __ENV[name];
  if (raw === undefined || raw === '') {
    if (fallback === undefined) throw new Error(`Set ${name} with -e ${name}=...`);
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number, not ${raw}`);
  return value;
}

function flag(name, fallback) {
  const raw = __ENV[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === '1' || raw === 'true';
}

const baseUrl = (__ENV.BASE_URL || 'https://api.momentlens.me').replace(/\/+$/, '');

export const config = {
  baseUrl,
  wsUrl: baseUrl.replace(/^http/, 'ws'),
  // Names the seed file: api.momentlens.me, or 127.0.0.1_8787 for a local stack.
  host: baseUrl
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(':', '_'),
  publishableKey: __ENV.SUPABASE_PUBLISHABLE_KEY || '',
  thinkMinSeconds: number('THINK_MIN', 10),
  thinkMaxSeconds: number('THINK_MAX', 30),
  // Share of those actions that are a return to the app after the phone was locked. At the
  // default think time, 0.15 is about once every two minutes.
  foregroundShare: number('FOREGROUND_SHARE', 0.15),
  realtime: flag('REALTIME', true),
  uploads: flag('UPLOADS', true),
};

if (config.thinkMaxSeconds < config.thinkMinSeconds) {
  throw new Error('THINK_MAX must be at least THINK_MIN');
}

export function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

export function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

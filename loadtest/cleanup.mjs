#!/usr/bin/env node
// Deletes what stress runs left on the server: every photo they uploaded and, with --events, the
// events too. Photos go through the app's own delete endpoint, so the worker removes their files
// from R2, and a photo still waiting for the worker is dropped from its queue unread.
//
// It touches only photos that stress.js logged and events in this machine's stress seed file.
// Without --yes it prints what it would delete and stops. Deleting a photo cannot be undone.
//
// Usage: SUPABASE_PUBLISHABLE_KEY=... node loadtest/cleanup.mjs [--events] [--yes] [--base-url URL]

import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// k6 writes `time="..." level=info msg="media <id> <event id> <account>" source=console`.
export function loggedMedia(log) {
  const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
  const line = new RegExp(`media (${uuid}) (${uuid}) (\\d+)`, 'g');
  return [...log.matchAll(line)].map(([, id, eventId, account]) => ({
    id,
    eventId,
    account: Number(account),
  }));
}

// The access token a run's seed.mjs saved for an account, while it has a minute or more left. nginx
// lets one address sign in 60 times a minute, and a run of 6,000 phones has 300 uploaders.
export function savedToken(token, now = Date.now()) {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return exp * 1000 - now >= 60_000 ? token : null;
  } catch {
    return null;
  }
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      'base-url': { type: 'string', default: 'https://api.momentlens.me' },
      events: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
    },
  });
  const baseUrl = args['base-url'].replace(/\/+$/, '');
  const apikey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!apikey) throw new Error('Set SUPABASE_PUBLISHABLE_KEY (README, "Setup").');
  const folder = fileURLToPath(new URL('.seed/', import.meta.url));
  const seedFile = join(folder, `${new URL(baseUrl).host.replace(':', '_')}-phones.json`);
  const seed = JSON.parse(await readFile(seedFile, 'utf8'));
  const saved = await readFile(seedFile.replace(/\.json$/, '-tokens.json'), 'utf8')
    .then(JSON.parse)
    .catch(() => []);
  const logs = seedFile.replace(/\.json$/, '-media');
  const files = (await readdir(logs).catch(() => [])).map((name) => join(logs, name));
  const known = new Set(seed.events.map((event) => event.id));
  const media = [];
  for (const file of files) {
    for (const item of loggedMedia(await readFile(file, 'utf8'))) {
      if (known.has(item.eventId)) media.push(item);
    }
  }

  const events = args.events ? seed.events : [];
  console.log(`${media.length} photos from ${files.length} runs, ${events.length} events`);
  if (!args.yes) {
    console.log(`Nothing deleted. Run again with --yes to delete them from ${baseUrl} for good.`);
    return;
  }

  async function call(method, path, { token, body } = {}) {
    const headers = { apikey };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  async function signIn(email) {
    for (let tries = 1; ; tries += 1) {
      const res = await call('POST', '/auth/v1/token?grant_type=password', {
        body: { email, password: seed.password },
      });
      if (res.status === 200) return res.body.access_token;
      if (res.status !== 429 || tries === 30)
        throw new Error(`Sign-in for ${email} answered ${res.status}`);
      await sleep(10_000);
    }
  }
  const tokens = new Map();
  function tokenFor(email) {
    if (!tokens.has(email)) tokens.set(email, signIn(email));
    return tokens.get(email);
  }

  const failed = [];
  let deleted = 0;
  const queue = [...media];
  const worker = async () => {
    for (let item = queue.pop(); item; item = queue.pop()) {
      // As its uploader, who may also delete a photo that never finished uploading.
      const token =
        savedToken(saved[item.account]) ?? (await tokenFor(seed.guests[item.account].email));
      const res = await call('DELETE', `/media/${item.id}`, { token });
      // 404 is a photo already gone: a duplicate, or one an earlier cleanup deleted.
      if (res.status === 404 || (res.status >= 200 && res.status < 300)) deleted += 1;
      else failed.push(`photo ${item.id}: ${res.status}`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  console.log(`Deleted ${deleted} photos`);
  if (failed.length === 0) for (const file of files) await rm(file);

  if (failed.length === 0 && events.length) {
    for (const [slot, event] of events.entries()) {
      // A seed file from before 2027 does not name the Admin, who had ten events in a row.
      const admin = seed.admins[event.admin ?? Math.floor(slot / 10)];
      const res = await call('POST', `/events/${event.id}/delete`, {
        token: await tokenFor(admin.email),
      });
      if (res.status !== 200) failed.push(`event ${event.id}: ${res.status}`);
    }
    if (failed.length === 0) {
      seed.events = [];
      await writeFile(`${seedFile}.tmp`, `${JSON.stringify(seed, null, 2)}\n`, { mode: 0o600 });
      await rename(`${seedFile}.tmp`, seedFile);
      console.log(`Deleted ${events.length} events. The accounts stay for the next run.`);
    }
  }
  if (failed.length) {
    console.error(
      `${failed.length} deletes failed, so run this again:\n${failed.slice(0, 10).join('\n')}`,
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

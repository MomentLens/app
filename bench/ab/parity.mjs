// S-62's first gate: every version gives today's API's status, body and headers on every request
// below, and the right person gets the right photo (D-219). A version that differs is not timed.
import { randomBytes } from 'node:crypto';
import http from 'node:http';

// Headers node or Bun adds to describe the connection, not the answer.
const PER_CONNECTION = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);

export function ask(base, { method = 'GET', path, token, body, headers = {} }) {
  return new Promise((resolve) => {
    const req = http.request(
      base + path,
      {
        method,
        agent: false,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.setTimeout(10_000, () => req.destroy(new Error('no answer in 10 s')));
    // A server may refuse a large body and close before it has all arrived.
    req.on('error', (error) => resolve({ status: error.message, headers: {}, body: '' }));
    req.end(body);
  });
}

// What two good answers may differ in: a link's time and signature, the clock, the id a new photo
// gets, and the wording of an error, which only the logs read.
export function comparable({ status, headers, body }, name = '') {
  const text = body
    .replace(/X-Amz-(Date|Signature)=[^&"]+/g, 'X-Amz-$1')
    .replace(/"checkedAt":"[^"]+"/, '"checkedAt"')
    .replace(/"message":"(?:[^"\\]|\\.)*"/, '"message"')
    .replace(/"mediaId":"[^"]+"/, '"mediaId"')
    .replace(/[0-9a-f-]{36}(?=\/upload)/g, 'ID');
  // HEAD sends no body, and the clock in the one it stands for still moves its ETag.
  const changed = text !== body || name === 'health, HEAD';
  const kept = {};
  for (const name of Object.keys(headers).sort()) {
    if (PER_CONNECTION.has(name)) continue;
    // These two follow the body, so they are compared as values only when the body was.
    kept[name] =
      changed && (name === 'etag' || name === 'content-length') ? 'present' : headers[name];
  }
  return { status, body: text, headers: kept };
}

export function difference(want, got) {
  if (want.status !== got.status) return `status ${want.status}, got ${got.status}`;
  if (want.body !== got.body)
    return `body ${want.body.slice(0, 120)}, got ${got.body.slice(0, 120)}`;
  const names = new Set([...Object.keys(want.headers), ...Object.keys(got.headers)]);
  const wrong = [...names].filter((n) => want.headers[n] !== got.headers[n]);
  return wrong.length
    ? `headers ${wrong.map((n) => `${n}: ${want.headers[n]}, got ${got.headers[n]}`).join('; ')}`
    : null;
}

// Every request that is compared. Pre-flights write, so each version starts from a clean table.
export function cases(seed, auth, { hash, now }) {
  const event = `/events/${seed.event}`;
  const [admin, photographer] = auth.users;
  const guest = auth.users[10];
  const subject = auth.users[4];
  const blocked = auth.users[148];
  const pending = auth.users[149];
  const images = (token, mediaIds, size, extra) => ({
    method: 'POST',
    path: `${event}/media/images`,
    token,
    body: JSON.stringify({ mediaIds, size }),
    ...extra,
  });
  const preflight = (token, extra) => ({
    method: 'POST',
    path: `${event}/media/preflight`,
    token,
    body: JSON.stringify({ contentHash: hash, subEventId: seed.subEvent, ...extra }),
  });
  const raw = (body, headers) => ({
    method: 'POST',
    path: `${event}/media/images`,
    token: guest,
    body,
    headers,
  });
  const get = (path, token = guest, headers) => ({ path, token, headers });
  const list = {
    health: { path: '/health' },
    'health, HEAD': { method: 'HEAD', path: '/health' },
    events: get('/events'),
    'events, Admin': get('/events', admin),
    'events, nobody': get('/events', null),
    album: get(`${event}/media`),
    'album, one part': get(`${event}/media?subEventId=${seed.subEvent}`),
    'album, one uploader': get(`${event}/media?uploaderId=${seed.users[10]}`),
    'album, one person': get(`${event}/media?personId=${seed.users[10]}`),
    'album, Unknown face as a Guest': get(`${event}/media?clusterId=${seed.users[10]}`),
    'album, trailing slash': get(`${event}/media/`),
    'feed, new photos': get(`${event}/changes?since=1790`),
    'feed, nothing new': get(`${event}/changes?since=1800`),
    'feed, too far behind': get(`${event}/changes?since=1`),
    'feed, ahead': get(`${event}/changes?since=9999`),
    'feed, first call': get(`${event}/changes`),
    'feed, Photographer': get(`${event}/changes?since=1700`, photographer),
    'images, a page': images(guest, seed.firstPage, 'thumbnail'),
    'images, Do Not Publish seen by a Guest': images(guest, seed.dnpMedia, 'full'),
    'images, Do Not Publish seen by the subject': images(subject, seed.dnpMedia, 'full'),
    'images, Do Not Publish thumbnails for the subject': images(
      subject,
      seed.dnpMedia,
      'thumbnail',
    ),
    'images, Photographer on others’ photos': images(photographer, seed.dnpMedia, 'full'),
    'pre-flight': preflight(guest),
    'pre-flight, again': preflight(guest, { capturedAt: '2026-12-30T10:00:00.000Z' }),
    'pre-flight, another event’s part': preflight(guest, { subEventId: seed.others[0].subEvent }),
    'pre-flight, checked in by GPS': {
      ...preflight(auth.users[30], {
        contentHash: hash.split('').reverse().join(''),
        verifications: [
          {
            kind: 'gps',
            subEventId: seed.subEvent,
            lat: 31.5,
            lng: 74.3,
            accuracyM: 10,
            recordedAt: now,
          },
        ],
      }),
    },
    'album, Photographer': get(`${event}/media`, photographer),
    'bad event id': get('/events/xyz/media'),
    'bad percent': get('/events/%ff/media'),
    'no such route': get('/nope'),
    'wrong method': { method: 'DELETE', path: `${event}/media`, token: guest },
    'bad cursor': get(`${event}/media?cursor=zzz`),
    'a parameter twice': get(`${event}/media?subEventId=a&subEventId=b`),
    'body, not JSON': raw('{"a":'),
    'body, a bare string': raw('"a"'),
    'body, empty': raw(''),
    'body, NUL bytes': raw('{"mediaIds":["\\u0000"],"size":"full"}'),
    'body, 200 kB': raw(JSON.stringify({ x: 'a'.repeat(200_000) })),
    'body, 5 MB': raw(JSON.stringify({ x: 'a'.repeat(5_000_000) })),
    'body, says gzip': raw('xx', { 'content-encoding': 'gzip' }),
    'body, plain text': raw('{}', { 'content-type': 'text/plain' }),
    'body, latin1': raw('{}', { 'content-type': 'application/json; charset=latin1' }),
    'not signed in, 5 MB body': { ...raw('a'.repeat(5_000_000)), token: null },
  };
  for (const [who, token] of Object.entries({
    'no token': null,
    'not a token': 'abc',
    'expired token': auth.expired,
    'not a member': auth.outsider,
    blocked,
    pending,
  })) {
    list[`album, ${who}`] = get(`${event}/media`, token);
    list[`feed, ${who}`] = get(`${event}/changes?since=1790`, token);
    list[`images, ${who}`] = images(token, seed.dnpMedia, 'full');
    list[`pre-flight, ${who}`] = preflight(token);
  }
  return list;
}

// What each of these answers must be, whatever today's API says. Comparing two versions alone
// would pass if both were wrong.
export function mustHold(seed, answers) {
  const wrong = [];
  const expect = (name, status) => {
    if (answers[name].status !== status)
      wrong.push(`${name}: expected ${status}, got ${answers[name].status}`);
  };
  for (const call of ['album', 'feed', 'images', 'pre-flight']) {
    for (const who of ['no token', 'not a token', 'expired token']) expect(`${call}, ${who}`, 401);
    for (const who of ['not a member', 'blocked', 'pending']) expect(`${call}, ${who}`, 403);
  }
  expect('album, Photographer', 403);
  expect('pre-flight, another event’s part', 409);
  const files = (name) => Object.values(JSON.parse(answers[name].body).images);
  const own = files('images, Do Not Publish seen by the subject');
  if (own.length !== seed.dnpMedia.length || !own.every((i) => i.isOwnVariant))
    wrong.push('a Do Not Publish subject did not get their own file');
  const seen = files('images, Do Not Publish seen by a Guest');
  if (
    seen.length !== seed.dnpMedia.length ||
    !seen.every((i) => !i.isOwnVariant && i.cacheKey.includes('/public_'))
  )
    wrong.push('a Guest got a file that is not the public one');
  return wrong;
}

export async function collect(base, seed, auth, fixed) {
  const answers = {};
  for (const [name, request] of Object.entries(cases(seed, auth, fixed)))
    answers[name] = await ask(base, request);
  // The whole album, page by page. Every photo once: three share each time, to the microsecond.
  const ids = [];
  let cursor = null;
  do {
    const path = `/events/${seed.event}/media${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = JSON.parse((await ask(base, { path, token: auth.users[10] })).body);
    ids.push(...(page.media ?? []).map((m) => m.id));
    cursor = page.nextCursor ?? null;
  } while (cursor && ids.length < 5000);
  answers['album, every page'] = {
    status: 200,
    headers: {},
    body: `${ids.length} photos, ${new Set(ids).size} different: ${ids.join()}`,
  };
  // The app never sends If-None-Match, but Express honours it.
  const album = answers.album;
  answers['album, unchanged'] = await ask(base, {
    path: `/events/${seed.event}/media`,
    token: auth.users[10],
    headers: { 'if-none-match': album.headers.etag ?? '' },
  });
  return answers;
}

export const fixedInputs = () => ({
  hash: randomBytes(32).toString('hex'),
  now: new Date().toISOString(),
});

// Publishes, hides, deletes, moves and restores photos at random, in one transaction that is undone.
// Answers the sub-events whose kept count differs from a real count, and how many writes were made,
// so a loop that wrote nothing cannot pass. It checks kept.sql's table on the rig's database. The
// table S-87's migration makes is checked by media_count_drift() and
// apps/api/tests/integration/rls/media-count.ts.
export const KEPT_COUNT_CHECK = `
begin;
set local session_replication_role = origin;
create temp table writes (n int) on commit drop;
do $$
declare
  v_id uuid;
  v_kind int;
  v_n int;
  v_total int := 0;
begin
  perform setseed(0.62);
  for i in 1..600 loop
    select id into v_id from public.media order by id offset floor(random() * 5000) limit 1;
    v_kind := floor(random() * 5);
    if v_kind = 0 then
      update public.media set deleted_at = now() where id = v_id;
    elsif v_kind = 1 then
      update public.media set deleted_at = null, processed_at = now() where id = v_id;
    elsif v_kind = 2 then
      update public.media set processed_at = null where id = v_id;
    elsif v_kind = 3 then
      update public.media m set sub_event_id = (
        select s.id from public.sub_event s where s.event_id = m.event_id order by random() limit 1
      ) where id = v_id;
    else
      delete from public.media where id = v_id;
    end if;
    get diagnostics v_n = row_count;
    v_total := v_total + v_n;
  end loop;
  insert into writes values (v_total);
end $$;
select 'WRITES ' || n from writes;
select 'WRONG ' || count(*)
from (
  select sub_event_id, count(*)::int as n from public.media
  where processed_at is not null and deleted_at is null group by 1
) real
full join (select sub_event_id, shown as n from public.media_count where shown <> 0) kept
  using (sub_event_id)
where real.n is distinct from kept.n;
rollback;`;

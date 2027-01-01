// The nginx sites provision.sh writes, run by a real nginx in front of stand-ins for the API and
// Auth. CI's machine has nginx, and fails here if it ever loses it; any other machine without nginx
// skips. Nothing here needs root or the network.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const text = readFileSync(new URL('provision.sh', import.meta.url), 'utf8');
const between = (from, to) => {
  const start = text.indexOf(from);
  assert.notEqual(start, -1, `provision.sh has no ${from}`);
  return text.slice(start, text.indexOf(to, start) + to.length);
};
const missing = spawnSync('nginx', ['-v']).error || spawnSync('openssl', ['version']).error;
const skip =
  (process.platform === 'win32' && 'provision.sh runs on the server only') ||
  (missing && !process.env.CI && 'needs nginx and openssl');
const run = promisify(execFile);

// Listens on a free port and answers with the headers it was sent.
const echo = async (t) => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ url: req.url, headers: req.headers, pad: 'x'.repeat(4000) }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => (server.closeAllConnections(), server.close()));
  return server.address().port;
};
// The link format provision.sh describes above its nginx rules, checked as the API will check it.
const SECRET = 'test-secret';
const PHOTO = '7f3c1a52-0000-4000-8000-000000000001';
const sign = (method, key, expires, type = '') =>
  createHmac('sha256', SECRET).update([method, key, expires, type].join('\n')).digest('hex');
const soon = () => Math.floor(Date.now() / 1000) + 60;
const link = (method, key, { type, expires = soon() } = {}) =>
  `/files/${method === 'PUT' ? 'up' : 'view'}/${key}?e=${expires}&s=${sign(method, key, expires, type)}`;

// The API: it echoes any request, and answers the two addresses that only nginx may call.
const fakeApi = async (t) => {
  const asked = [];
  const server = createServer(async (req, res) => {
    if (!req.url.startsWith('/internal/')) {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ url: req.url, headers: req.headers, pad: 'x'.repeat(4000) }));
    }
    let bytes = 0;
    for await (const chunk of req) bytes += chunk.length;
    const h = req.headers;
    asked.push({ url: req.url, bytes });
    const type = h['x-file-method'] === 'PUT' ? h['content-type'] : '';
    const good =
      Number(h['x-file-expires']) > Date.now() / 1000 &&
      h['x-file-signature'] ===
        sign(h['x-file-method'], h['x-file-key'], h['x-file-expires'], type);
    if (req.url === '/internal/files/check') res.statusCode = good ? 204 : 403;
    else {
      res.statusCode = 302;
      res.setHeader('location', `https://r2.example/${h['x-file-key']}`);
    }
    res.end();
  });
  // The live connection: opens for `Bearer good`, sends back what it gets, and refuses the rest.
  const upgraded = [];
  server.on('upgrade', (req, socket) => {
    upgraded.push({ url: req.url, headers: req.headers });
    t.after(() => socket.destroy());
    socket.on('error', () => socket.destroy());
    if (req.headers.authorization !== 'Bearer good') {
      return socket.end(
        'HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}',
      );
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    socket.on('data', (data) => socket.write(data));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { port: server.address().port, asked, upgraded };
};
const freePort = async () => {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
};

const start = async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'provision-test-'));
  const [{ port: api, asked, upgraded }, auth] = [await fakeApi(t), await echo(t)];
  const files = join(dir, 'files');
  for (const name of ['incoming', 'waiting', 'kept', 'temp'])
    mkdirSync(join(files, name), { recursive: true });
  const [http, https, loop] = [await freePort(), await freePort(), await freePort()];
  const live = join(dir, 'live/api.example.com');
  mkdirSync(live, { recursive: true });
  const made = spawnSync('openssl', [
    ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test'],
    ...['-keyout', join(live, 'privkey.pem'), '-out', join(live, 'fullchain.pem')],
  ]);
  assert.equal(made.status, 0, String(made.stderr));

  // The function as it stands, with the certificate's folder and the ports moved to this test's.
  const site = join(dir, 'site.conf');
  const wrote = spawnSync(
    'bash',
    [
      '-euc',
      `DOMAIN=api.example.com API_PORT=${api} FILES_DIR='${files}' site='${site}'\n${between('write_site() {', '\nEOF\n}').replace('/etc/letsencrypt/live', join(dir, 'live'))}\nwrite_site`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(wrote.status, 0, wrote.stderr);
  const loopback = between(`cat >"$loopback" <<'EOF'\n`, '\nEOF\n')
    .split('\n')
    .slice(1, -2)
    .join('\n')
    .replace('127.0.0.1:54321', `127.0.0.1:${loop}`)
    .replace('127.0.0.1:9999', `127.0.0.1:${auth}`);
  writeFileSync(join(dir, 'loop.conf'), loopback);
  writeFileSync(
    site,
    readFileSync(site, 'utf8')
      .replace('listen 80;', `listen 127.0.0.1:${http};`)
      .replace('listen 443 ', `listen 127.0.0.1:${https} `)
      .replaceAll('127.0.0.1:54321', `127.0.0.1:${loop}`),
  );
  const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi']
    .map((n) => `${n}_temp_path ${dir}/${n};`)
    .join(' ');
  writeFileSync(
    join(dir, 'nginx.conf'),
    `daemon off; pid ${dir}/pid; error_log ${dir}/error.log;\nevents {}\nhttp { access_log ${dir}/access.log; ${temp} include ${site}; include ${dir}/loop.conf; }\n`,
  );
  const nginx = spawn('nginx', [
    '-p',
    dir,
    '-e',
    join(dir, 'error.log'),
    '-c',
    join(dir, 'nginx.conf'),
  ]);
  let said = '';
  nginx.stderr.on('data', (d) => (said += d));
  const ended = new Promise((done) => nginx.on('close', done));
  t.after(async () => {
    nginx.kill();
    await ended;
    rmSync(dir, { recursive: true, force: true });
  });
  const open = () =>
    new Promise((done) => {
      const s = connect(https, '127.0.0.1', () => (s.destroy(), done(true)));
      s.on('error', () => done(false));
    });
  for (let i = 0; !(await open()); i++) {
    if (i === 100 || nginx.exitCode !== null) assert.fail(`nginx did not start: ${said}`);
    await wait(50);
  }
  const curl = async (path, ...args) => {
    const { stdout } = await run('curl', [
      ...['-sk', '--compressed', '-w', '\n%{http_code} %{http_version} %header{content-encoding}'],
      ...args,
      `https://127.0.0.1:${https}${path}`,
    ]);
    const cut = stdout.lastIndexOf('\n');
    const [status, version, encoding] = stdout.slice(cut + 1).split(' ');
    return { status, version, encoding, body: JSON.parse(stdout.slice(0, cut) || 'null') };
  };
  // Status, Location, content type and body of a request for a file.
  const file = async (path, ...args) => {
    const out = join(dir, 'answer');
    rmSync(out, { force: true });
    const { stdout } = await run('curl', [
      ...['-sk', '--path-as-is', '-o', out, '-w', '%{http_code}|%{redirect_url}|%{content_type}'],
      ...args,
      `https://127.0.0.1:${https}${path}`,
    ]);
    const [status, to, type] = stdout.split('|');
    return { status, to, type, body: existsSync(out) ? readFileSync(out, 'utf8') : '' };
  };
  // Sends `size` bytes, or a text.
  const send = (path, body, type = 'image/jpeg') => {
    const from = join(dir, 'sent');
    writeFileSync(from, body);
    return file(path, '-T', from, '-H', `Content-Type: ${type}`);
  };
  const store = (where, key, body) => {
    mkdirSync(join(files, where, key, '..'), { recursive: true });
    writeFileSync(join(files, where, key), body);
  };
  const stored = (where, key) =>
    existsSync(join(files, where, key)) ? readFileSync(join(files, where, key), 'utf8') : null;
  // Asks for a WebSocket, as a phone does. Gives the open socket, or the status of a refusal.
  const upgrade = (path, headers = {}) =>
    new Promise((done, fail) => {
      const req = httpsRequest({
        ...{ host: '127.0.0.1', port: https, path, rejectUnauthorized: false },
        headers: {
          ...{ Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13' },
          ...{ 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
        },
      });
      req.on('upgrade', (res, socket) => {
        t.after(() => socket.destroy());
        done({ status: res.statusCode, socket });
      });
      req.on('response', (res) => (res.resume(), done({ status: res.statusCode })));
      req.on('error', fail);
      req.end();
    });
  const logs = () =>
    ['access.log', 'error.log'].map((name) => readFileSync(join(dir, name), 'utf8')).join('');
  return {
    curl,
    http,
    https,
    dir,
    files,
    asked,
    upgraded,
    upgrade,
    file,
    send,
    store,
    stored,
    logs,
  };
};
const REFRESH = '/auth/v1/token?grant_type=refresh_token';

test(
  'the API gets the real address, and its JSON is compressed over HTTP/2',
  { skip },
  async (t) => {
    const { curl, http } = await start(t);
    const { status, version, encoding, body } = await curl(
      '/invites/x',
      '-H',
      'X-Forwarded-For: 6.6.6.6',
    );
    assert.deepEqual([status, version, encoding], ['200', '2', 'gzip']);
    assert.equal(body.headers['x-forwarded-for'], '127.0.0.1');
    assert.equal(body.headers['x-forwarded-proto'], 'https');
    const { stdout } = await run('curl', [
      ...[
        '-s',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code} %{redirect_url}',
        '-H',
        'Host: api.example.com',
      ],
      `http://127.0.0.1:${http}/a?b=c`,
    ]);
    assert.equal(stdout, '301 https://api.example.com/a?b=c');
  },
);

test('Auth counts sign-ins by an address the caller cannot choose', { skip }, async (t) => {
  const { curl } = await start(t);
  const fake = ['-H', 'X-Real-IP: 6.6.6.6', '-H', 'X-Forwarded-For: 6.6.6.6'];
  const signIn = await curl('/auth/v1/token?grant_type=password', ...fake);
  assert.equal(signIn.body.url, '/token?grant_type=password');
  assert.equal(signIn.body.headers['x-real-ip'], '127.0.0.1');
  // Not "": a refresh carries no address at all, whatever the caller sent.
  assert.equal((await curl(REFRESH, ...fake)).body.headers['x-real-ip'], undefined);
  // Everything that only looks like a refresh is counted.
  for (const path of [
    '/auth/v1/signup?grant_type=refresh_token',
    `${REFRESH}&grant_type=password`,
    '/auth/v1/token?%67rant_type=password&grant_type=refresh_token',
  ])
    assert.equal((await curl(path, ...fake)).body.headers['x-real-ip'], '127.0.0.1', path);
});

test(
  'one address gets 30 sign-ins at once and 300 a minute, and its refreshes are not counted',
  { skip },
  async (t) => {
    const { curl } = await start(t);
    // Ten at a time: 150 TLS handshakes at once overflow a small machine's queue of connections.
    const many = async (path, n) => {
      const out = [];
      while (out.length < n)
        out.push(...(await Promise.all(Array.from({ length: 10 }, () => curl(path)))));
      return out;
    };
    const began = Date.now();
    const signIns = await many('/auth/v1/token?grant_type=password', 100);
    const refused = signIns.filter((r) => r.status === '429');
    // 31 at once, then 5 a second for as long as sending them took.
    const most = 31 + ((Date.now() - began) / 1000) * 5;
    const first = 100 - refused.length;
    assert.ok(first >= 31 && first <= most + 1, `${first} of 100 let in, at most ${most}`);
    assert.equal(refused[0].body.error_code, 'over_request_rate_limit');
    // While that address is still over its limit.
    const refreshes = await many(REFRESH, 150);
    assert.deepEqual(new Set(refreshes.map((r) => r.status)), new Set(['200']));
    // Two seconds make room for ten more. At the 60 a minute before D-227 it was two.
    await new Promise((done) => setTimeout(done, 2000));
    const later = await many('/auth/v1/token?grant_type=password', 20);
    const letIn = later.filter((r) => r.status === '200').length;
    assert.ok(letIn >= 8, `${letIn} of 20 let in after 2 s`);
  },
);

const UPLOAD = `${PHOTO}/upload.jpg`;
const THUMB = `${PHOTO}/public_thumb_v1_0123456789ab.webp`;

test(
  'a signed upload lands in incoming/, and the API never sees its bytes',
  { skip },
  async (t) => {
    const w = await start(t);
    const put = link('PUT', UPLOAD, { type: 'image/jpeg' });
    assert.equal((await w.send(put, 'one')).status, '201');
    assert.equal(w.stored('incoming', UPLOAD), 'one');
    assert.deepEqual(w.asked, [{ url: '/internal/files/check', bytes: 0 }]);
    const thumb = `${PHOTO}/upload_thumb.webp`;
    const small = link('PUT', thumb, { type: 'image/webp' });
    assert.equal((await w.send(small, 'small', 'image/webp')).status, '201');
    assert.equal(w.stored('incoming', thumb), 'small');

    // Completion claims the file with a hard link and removes the name in incoming/. A second PUT on
    // the same link then changes a file nothing reads (D-212).
    mkdirSync(join(w.files, 'waiting', PHOTO));
    renameSync(join(w.files, 'incoming', UPLOAD), join(w.files, 'waiting', UPLOAD));
    assert.equal((await w.send(put, 'two')).status, '201');
    assert.equal(w.stored('waiting', UPLOAD), 'one');
    assert.deepEqual(readdirSync(join(w.files, 'temp')), []);
  },
);

test('an upload still being sent has no name anyone can read or claim', { skip }, async (t) => {
  const w = await start(t);
  const from = join(w.dir, 'slow');
  writeFileSync(from, 'x'.repeat(1_500_000));
  const sending = run('curl', [
    ...['-sk', '--limit-rate', '750k', '-o', '/dev/null', '-w', '%{http_code}', '-T', from],
    ...['-H', 'Content-Type: image/jpeg'],
    `https://127.0.0.1:${w.https}${link('PUT', UPLOAD, { type: 'image/jpeg' })}`,
  ]);
  for (let i = 0; !readdirSync(join(w.files, 'temp')).length; i++) {
    assert.ok(i < 100, 'the upload never started');
    await wait(20);
  }
  assert.equal(w.stored('incoming', UPLOAD), null);
  assert.equal((await sending).stdout, '201');
  assert.equal(w.stored('incoming', UPLOAD).length, 1_500_000);
});

test('an upload link that was changed in any way stores nothing', { skip }, async (t) => {
  const w = await start(t);
  const type = 'image/jpeg';
  const good = link('PUT', UPLOAD, { type });
  const other = `${PHOTO.replace(/1$/, '2')}/upload.jpg`;
  for (const [why, path, sent = type] of [
    ['no signature', good.replace(/&s=.*/, '')],
    ['no query at all', good.replace(/\?.*/, '')],
    ['expired', link('PUT', UPLOAD, { type, expires: soon() - 120 })],
    ['a later expiry', good.replace(/e=\d+/, `e=${soon() + 999}`)],
    ['another photo', good.replace(UPLOAD, other)],
    ['the client thumbnail', good.replace('upload.jpg', 'upload_thumb.webp')],
    ['another content type', good, 'text/html'],
    ['a view link', link('GET', UPLOAD).replace('/view/', '/up/')],
  ]) {
    assert.equal((await w.send(path, 'bad', sent)).status, '403', why);
    assert.deepEqual(readdirSync(join(w.files, 'incoming')), [], why);
  }
  assert.equal((await w.send(link('GET', UPLOAD), 'bad')).status, '405');
  // Only the two names the API gives an upload, whoever signed the link.
  for (const key of [
    THUMB,
    `${PHOTO}/x/upload.jpg`,
    `../waiting/${UPLOAD}`,
    `${PHOTO}/../${UPLOAD}/..`,
    `${PHOTO}/%2e%2e/upload.jpg`,
  ])
    assert.match((await w.send(link('PUT', key, { type }), 'bad')).status, /^40[04]$/, key);
  assert.deepEqual(readdirSync(join(w.files, 'incoming')), []);
  assert.deepEqual(readdirSync(join(w.files, 'waiting')), []);
});

test('a photo over 40 MB and a client thumbnail over 1 MB are refused', { skip }, async (t) => {
  const w = await start(t);
  const MB = 1024 * 1024;
  const thumb = `${PHOTO}/upload_thumb.webp`;
  const photo = link('PUT', UPLOAD, { type: 'image/jpeg' });
  const small = link('PUT', thumb, { type: 'image/webp' });
  assert.equal((await w.send(photo, Buffer.alloc(40 * MB + 1))).status, '413');
  assert.equal((await w.send(small, Buffer.alloc(MB + 1), 'image/webp')).status, '413');
  // With no length given, so nginx finds out only as the bytes arrive.
  const { stdout } = await run('sh', [
    ...['-c', 'head -c 1100000 /dev/zero | curl "$@"', 'sh', '-sk', '-o', '/dev/null'],
    ...['-w', '%{http_code}', '-T', '-', '-H', 'Content-Type: image/webp'],
    `https://127.0.0.1:${w.https}${small}`,
  ]);
  assert.equal(stdout, '413');
  assert.deepEqual(readdirSync(join(w.files, 'incoming')), []);
  assert.equal((await w.send(photo, Buffer.alloc(40 * MB))).status, '201');
  assert.equal((await w.send(small, Buffer.alloc(MB), 'image/webp')).status, '201');
});

test('a view link gives the file from waiting/ or kept/, or sends to R2', { skip }, async (t) => {
  const w = await start(t);
  const see = link('GET', THUMB);
  assert.deepEqual(await w.file(see), {
    ...{ status: '302', to: `https://r2.example/${THUMB}`, type: '', body: '' },
  });
  w.store('kept', THUMB, 'kept');
  assert.deepEqual(await w.file(see), {
    ...{ status: '200', to: '', type: 'image/webp', body: 'kept' },
  });
  w.store('waiting', THUMB, 'waiting');
  assert.equal((await w.file(see)).body, 'waiting');
  // A photo with no hidden face is published as the file that was uploaded.
  w.store('waiting', UPLOAD, 'photo');
  const photo = await w.file(link('GET', UPLOAD));
  assert.deepEqual([photo.status, photo.type, photo.body], ['200', 'image/jpeg', 'photo']);
});

test('a view link that was changed in any way shows nothing', { skip }, async (t) => {
  const w = await start(t);
  const thumb = `${PHOTO}/upload_thumb.webp`;
  const secret = `${PHOTO}/public_v1_0123456789ab.jpg`;
  for (const key of [THUMB, UPLOAD, secret, thumb]) w.store('waiting', key, 'secret');
  w.store('incoming', UPLOAD, 'secret');
  const good = link('GET', THUMB);
  for (const [why, path] of [
    ['no signature', good.replace(/&s=.*/, '')],
    ['expired', link('GET', THUMB, { expires: soon() - 120 })],
    ['another file', good.replace(THUMB, secret)],
    ['an upload link', link('PUT', THUMB, { type: '' }).replace('/up/', '/view/')],
    // Not even for a file that has gone, which would tell a stranger what R2 holds.
    ['a file that is not there', `/files/view/${PHOTO}/gone.jpg?e=${soon()}&s=00`],
  ]) {
    const { status, body, to } = await w.file(path);
    assert.deepEqual([status, to], ['403', ''], why);
    assert.doesNotMatch(body, /secret/, why);
  }
  // Signed by us or not, these are never served: the client thumbnail is unblurred (root
  // invariant 13), and nothing outside the two folders is a photo.
  for (const path of [
    link('GET', thumb),
    link('GET', `../incoming/${UPLOAD}`),
    link('GET', `${PHOTO}/../../incoming/${UPLOAD}`),
    link('GET', `${PHOTO}/%2e%2e/%2e%2e/incoming/${UPLOAD}`),
    `/files/waiting/${THUMB}`,
    '/files/',
  ]) {
    const { status, body } = await w.file(path);
    assert.match(status, /^40[04]$/, path);
    assert.doesNotMatch(body, /secret/, path);
  }
  // nginx reads this one as a path outside /files/, which is the API's.
  assert.doesNotMatch((await w.file(`/files/../waiting/${THUMB}`)).body, /secret/);
  assert.equal((await w.file(link('PUT', UPLOAD, { type: '' }))).status, '405');
  assert.equal((await w.file(good, '-X', 'DELETE')).status, '405');
  assert.equal(w.stored('waiting', THUMB), 'secret');
});

test("nobody outside reaches the API's internal addresses", { skip }, async (t) => {
  const w = await start(t);
  for (const path of [
    '/internal/files/check',
    '/internal/files/moved',
    '/internal',
    // Express ignores the case of a path, and nginx does not.
    '/Internal/files/check',
    '/%69nternal/files/check',
    '//internal/files/check',
    '/x/../internal/files/check',
    '/files/check',
  ]) {
    const { status } = await w.file(path, '-H', `X-File-Key: ${UPLOAD}`);
    assert.equal(status, '404', path);
  }
  assert.deepEqual(w.asked, []);
});

test('no signed link is written to a log', { skip }, async (t) => {
  const w = await start(t);
  w.store('kept', THUMB, 'kept');
  await w.file(link('GET', THUMB));
  await w.file(link('GET', UPLOAD));
  await w.file(link('GET', THUMB, { expires: soon() - 120 }));
  await w.send(link('PUT', UPLOAD, { type: 'image/jpeg' }), 'one');
  // nginx reports this one as an error, with the whole request.
  const big = link('PUT', `${PHOTO}/upload_thumb.webp`, { type: 'image/webp' });
  assert.equal((await w.send(big, Buffer.alloc(2e6), 'image/webp')).status, '413');
  await w.file('/events');
  assert.match(w.logs(), /GET \/events/);
  assert.doesNotMatch(w.logs(), /s=[0-9a-f]{8}|\/files\//);
});

const EVENT = '7f3c1a52-0000-4000-8000-0000000000e1';

test('a live connection reaches the API and stays open both ways', { skip }, async (t) => {
  const w = await start(t);
  const { status, socket } = await w.upgrade(`/events/${EVENT}/live`, {
    Authorization: 'Bearer good',
    'X-Real-IP': '6.6.6.6',
    'X-Forwarded-For': '6.6.6.6',
  });
  assert.equal(status, 101);
  const [{ url, headers }] = w.upgraded;
  assert.equal(url, `/events/${EVENT}/live`);
  assert.equal(headers['x-real-ip'], '127.0.0.1');
  assert.equal(headers['x-forwarded-for'], '127.0.0.1');
  const answer = new Promise((done) => socket.once('data', (data) => done(String(data))));
  socket.write('hello');
  assert.equal(await answer, 'hello');
});

test(
  'the API refuses a live connection through nginx, and gets no other upgrade',
  { skip },
  async (t) => {
    const w = await start(t);
    const path = `/events/${EVENT}/live`;
    assert.equal((await w.upgrade(path)).status, 401);
    assert.equal(w.upgraded.length, 1);
    // Every other address stays plain HTTP, whatever the caller asks for. Realtime's WebSocket is
    // among them now that S-67 took its route out: it reaches the API like any unknown address,
    // which answers 404 on the server.
    for (const other of [
      `/events/${EVENT}`,
      `/events/${EVENT}/live/x`,
      `/x${path}`,
      '/health',
      '/realtime/v1/websocket',
    ]) {
      assert.equal((await w.upgrade(other, { Authorization: 'Bearer good' })).status, 200, other);
    }
    assert.equal(w.upgraded.length, 1);
    // Without an upgrade it is a request like any other, which Express answers.
    assert.equal((await w.curl(path)).body.url, path);
  },
);

test('neither nginx site routes anything to Realtime', () => {
  // S-67 took Realtime out. The public site has no /realtime/ location, so the address falls to
  // `location /` and the API answers it 404; the loopback site has none either, so its catch-all
  // returns 404. Nothing is left that could reach a Realtime container or open its tenant API.
  assert.doesNotMatch(text, /location[^\n]*\/realtime\//);
  assert.doesNotMatch(text, /proxy_pass[^\n]*:4000/);
  assert.doesNotMatch(text, /realtime-dev\.supabase-realtime/);
});

// /etc/nginx/nginx.conf as Ubuntu 24.04 ships it, down to the http block.
const UBUNTU_CONF = `user www-data;
worker_processes auto;
pid /run/nginx.pid;
error_log /var/log/nginx/error.log;
include /etc/nginx/modules-enabled/*.conf;

events {
\tworker_connections 768;
\t# multi_accept on;
}

http {
}
`;

test(
  "nginx's limits are raised once, however often the script runs",
  { skip: process.platform === 'win32' && 'provision.sh runs on the server only' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'provision-limits-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const conf = join(dir, 'nginx.conf');
    const raise = () =>
      spawnSync(
        'bash',
        [
          '-euc',
          `die() { echo "$*" >&2; exit 1; }
${text.match(/^NGINX_CONNECTIONS=.*$/m)?.[0]}
${text.match(/^OPEN_FILES=.*$/m)?.[0]}
${between('raise_nginx_limits() {', '\n}')}
raise_nginx_limits '${conf}'`,
        ],
        { encoding: 'utf8' },
      );
    writeFileSync(conf, UBUNTU_CONF);
    assert.equal(raise().status, 0);
    const once = readFileSync(conf, 'utf8');
    const only = (name) => {
      const found = [...once.matchAll(new RegExp(`^\\s*${name} (\\d+);$`, 'gm'))];
      assert.equal(found.length, 1, name);
      return Number(found[0][1]);
    };
    // 14,000 phones on one worker process, each with a connection in and one to the API.
    assert.ok(only('worker_connections') >= 28_000 + 1000);
    assert.ok(only('worker_rlimit_nofile') > only('worker_connections'));
    assert.match(once, /# multi_accept on;/);
    assert.equal(raise().status, 0);
    assert.equal(readFileSync(conf, 'utf8'), once);
    if (!missing) {
      const plain = once.replace(/^(user|pid|error_log|include) .*$/gm, '');
      writeFileSync(conf, `pid ${dir}/pid;\n${plain}`);
      const checked = spawnSync('nginx', ['-t', '-p', dir, '-e', join(dir, 'e'), '-c', conf]);
      assert.equal(checked.status, 0, String(checked.stderr));
    }
    // A file this cannot read stops the script, because the server would refuse phones past 768.
    writeFileSync(conf, 'http {\n}\n');
    assert.notEqual(raise().status, 0);
  },
);

// The step that makes the photo space, up to the mount, with stand-ins for the disk's own commands.
test(
  'a half-made photo space is removed before the free space is read, and a small disk goes without',
  { skip: process.platform === 'win32' && 'provision.sh runs on the server only' },
  (t) => {
    const step = between('FILES_READY=1\n', '\nfi\n').replace(/\nfi\n$/, '\nfi');
    const make = (free) => {
      const dir = mkdtempSync(join(tmpdir(), 'provision-space-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const image = join(dir, 'files.img');
      writeFileSync(`${image}.new`, 'half made');
      const { status, stdout, stderr } = spawnSync(
        'bash',
        [
          '-euc',
          `FILES_IMAGE='${image}' FILES_LEAVE_GB=16 FILES_LEAST_GB=8
note() { echo "$*"; }
df() { echo Avail; if [ -e "$FILES_IMAGE.new" ]; then echo 1G; else echo ${free}G; fi; }
fallocate() { touch "$3"; }
mkfs.ext4() { :; }
${step}
echo "ready=$FILES_READY"`,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(status, 0, stderr);
      return { stdout, made: existsSync(image) };
    };
    const big = make(52);
    assert.match(big.stdout, /photos get 36 GB[\s\S]*ready=1/);
    assert.equal(big.made, true);
    const small = make(20);
    assert.match(small.stdout, /photos go to R2 alone[\s\S]*ready=0/);
    assert.equal(small.made, false);
  },
);

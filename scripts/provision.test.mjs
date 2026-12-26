// The nginx sites provision.sh writes, run by a real nginx in front of stand-ins for the API and
// Auth. CI's machine has nginx; a machine without it skips. Nothing here needs root or the network.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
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
  (missing && 'needs nginx and openssl');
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
const freePort = async () => {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
};

const start = async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'provision-test-'));
  const [api, auth] = [await echo(t), await echo(t)];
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
      `DOMAIN=api.example.com API_PORT=${api} site='${site}'\n${between('write_site() {', '\nEOF\n}').replace('/etc/letsencrypt/live', join(dir, 'live'))}\nwrite_site`,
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
    `daemon off; pid ${dir}/pid; error_log ${dir}/error.log;\nevents {}\nhttp { access_log off; ${temp} include ${site}; include ${dir}/loop.conf; }\n`,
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
  return { curl, http };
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
  'a burst of sign-ins is refused, and 150 refreshes from one address are not',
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
    const signIns = await many('/auth/v1/token?grant_type=password', 50);
    const refused = signIns.filter((r) => r.status === '429');
    assert.ok(refused.length >= 10 && refused.length <= 19, `${refused.length} of 50 refused`);
    assert.equal(refused[0].body.error_code, 'over_request_rate_limit');
    // While that address is still over its limit.
    const refreshes = await many(REFRESH, 150);
    assert.deepEqual(new Set(refreshes.map((r) => r.status)), new Set(['200']));
  },
);

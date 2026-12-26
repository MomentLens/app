// server.mjs against stand-ins for az, ssh, ps and pnpm, and a small API that answers /health only
// once the stand-in VM runs. Nothing here reaches the real server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  branchName,
  migrations,
  nativeBuilds,
  pickVm,
  quote,
  readings,
  redact,
  remoteUrl,
  since,
} from './server.mjs';

test('the VM is the one the API address points at', () => {
  const vms = [{ id: 'a', ip: '1.1.1.1' }, { id: 'b', ip: '2.2.2.2,3.3.3.3' }, { id: 'c' }];
  assert.equal(pickVm(vms, '3.3.3.3').id, 'b');
  assert.equal(pickVm(vms, '9.9.9.9'), undefined);
});

test('a native build counts, and an idle Gradle daemon does not', () => {
  assert.deepEqual(
    nativeBuilds(
      [
        'java -cp x org.gradle.wrapper.GradleWrapperMain app:assembleDebug',
        'java org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.1',
        '/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild -version',
        '/usr/bin/xcodebuild -workspace MomentLens.xcworkspace build',
      ].join('\n'),
    ),
    ['Gradle', 'xcodebuild'],
  );
});

test('the migration address is the tunnel only, and never printed', () => {
  const env = 'PORT=1\nDATABASE_URL=postgresql://postgres:p%40ss@127.0.0.1:15432/postgres\n';
  const url = remoteUrl(env);
  assert.equal(url, 'postgresql://postgres:p%40ss@127.0.0.1:15432/postgres?sslmode=disable');
  assert.equal(
    redact(`to ${url} with p@ss and p%40ss`, url),
    'to <hidden> with <hidden> and <hidden>',
  );
  assert.equal(
    remoteUrl('DATABASE_URL=postgresql://postgres:x@db.example.com:5432/postgres'),
    null,
  );
  assert.equal(remoteUrl('PORT=1'), null);
});

test('what reaches the server shell is quoted or checked', () => {
  assert.equal(quote("it's; rm"), "'it'\\''s; rm'");
  assert.equal(branchName('feat/s-12-api'), true);
  for (const bad of ['main; rm -rf /', '--force', 'a..b', '$(x)', ''])
    assert.equal(branchName(bad), false, bad);
  assert.equal(since('10m'), '10 minutes ago');
  assert.equal(since('soon'), null);
});

test('the migration list says what is there, what would go up and what this checkout lacks', () => {
  const row = (local, remote) => ({ local, remote, time: '' });
  const list = { migrations: [row('1', '1'), row('', '2'), row('3', '3'), row('4', '')] };
  assert.deepEqual(migrations(`Target: x\n${JSON.stringify(list)}\n`), {
    ...{ both: 2, last: '3', toPush: ['4'], missing: ['2'] },
  });
  assert.equal(migrations('LOCAL | REMOTE'), null);
});

const posix = { skip: process.platform === 'win32' && 'the stand-ins are shell scripts' };

const world = async (
  t,
  { up = false, builds = '', state = 'VM deallocated', left = 88, ticks = 100, ssh = '' } = {},
) => {
  const dir = mkdtempSync(join(tmpdir(), 'server-test-'));
  const flag = join(dir, 'up');
  const log = join(dir, 'log');
  writeFileSync(log, '');
  if (up) writeFileSync(flag, '');
  const api = createServer((_, res) => {
    res.statusCode = existsSync(flag) ? 200 : 503;
    res.end();
  });
  await new Promise((done) => api.listen(0, '127.0.0.1', done));
  t.after(() => (api.close(), rmSync(dir, { recursive: true, force: true })));
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(
    fileURLToPath(new URL('server.mjs', import.meta.url)),
    join(dir, 'scripts/server.mjs'),
  );
  writeFileSync(join(dir, 'scripts/backup.sh'), 'THE BACKUP SCRIPT\n');
  const bin = (name, body) => {
    writeFileSync(join(dir, 'bin', name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  };
  bin(
    'az',
    `case "$*" in *"vm start"*) touch '${flag}' ;; *instance-view*) echo '["${state}"]' ;; *metrics*) echo '[90, ${left}, null]' ;; esac`,
  );
  // With -N it is the tunnel: it holds the port it was asked to forward until it is killed.
  bin(
    'ssh',
    `case "$*" in
      ${ssh}
      -N*) exec node -e 'require("net").createServer(s=>s.end()).listen(process.argv[1].split(":")[0],"127.0.0.1")' "$3" ;;
      *"momentlens-deploy --branch feat/moved"*) echo "fatal: Not possible to fast-forward, aborting."; exit 1 ;;
      *is-active*) printf 'active\\nactive\\n${ticks}\\n' ;;
      *"bash -s"*) cat ;;
      *"not/provisioned"*) echo "sudo: /usr/local/sbin/momentlens-deploy: command not found"; exit 1 ;;
      *"log -1"*) printf 'abc1234 feat: x\\nmain\\n' ;;
      *psql*) cat ;;
    esac`,
  );
  bin('ps', `echo '${builds}'`);
  bin('pnpm', 'echo "ran with $*"');
  const start = (...args) =>
    spawn(process.execPath, [join(dir, 'scripts/server.mjs'), ...args], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`,
        AZURE_VM_ID: '/vm/dev',
        MOMENTLENS_HEALTH_URL: `http://127.0.0.1:${api.address().port}/health`,
        MOMENTLENS_POLL_MS: '50',
      },
    });
  const server = (...args) =>
    new Promise((done) => {
      const child = start(...args);
      let text = '';
      child.stdout.on('data', (d) => (text += d));
      child.stderr.on('data', (d) => (text += d));
      child.on('close', (code) => done({ code, text }));
    });
  return { dir, server, start, calls: () => readFileSync(log, 'utf8') };
};

test('up starts the VM once and waits for the API, and down deallocates it', posix, async (t) => {
  const w = await world(t);
  assert.match((await w.server('status')).text, /API: no answer\nVM: deallocated/);
  const { code, text } = await w.server('up');
  assert.equal(code, 0, text);
  assert.match(text, /The API answers[\s\S]*Runs: main at abc1234 feat: x/);
  assert.equal(w.calls().match(/az vm start/g).length, 1);
  // Already up, so a second one starts nothing.
  await w.server('up');
  assert.equal(w.calls().match(/az vm start/g).length, 1);
  assert.match(w.calls(), /certbot renew --quiet --no-random-sleep-on-renew/);
  assert.equal((await w.server('down')).code, 0);
  assert.match(w.calls(), /az vm deallocate --no-wait --ids \/vm\/dev/);
});

test(
  'down backs up before it deallocates, and a failed backup leaves the VM up',
  posix,
  async (t) => {
    const w = await world(t, { up: true });
    const { code, text } = await w.server('down');
    assert.equal(code, 0, text);
    assert.match(text, /THE BACKUP SCRIPT[\s\S]*Deallocating/);
    assert.match(w.calls(), /sudo bash -s[\s\S]*az vm deallocate/);

    for (const [ssh, why] of [
      ['*"bash -s"*) echo "ERROR: R2 did not take it"; exit 1 ;;', /R2 did not take it/],
      ['*) exit 255 ;;', /could not connect/],
    ]) {
      const bad = await world(t, { up: true, ssh });
      const failed = await bad.server('down');
      assert.equal(failed.code, 1);
      assert.match(failed.text, why);
      assert.match(failed.text, /still runs, and bills[\s\S]*--no-backup/);
      assert.doesNotMatch(bad.calls(), /deallocate/);
      // The way out when the server cannot be reached at all.
      assert.equal((await bad.server('down', '--no-backup')).code, 0);
      assert.match(bad.calls(), /az vm deallocate/);
    }
  },
);

test(
  'down on a VM that is off does nothing, and one that is only shut down still bills',
  posix,
  async (t) => {
    const off = await world(t);
    assert.match((await off.server('down')).text, /already deallocated/);
    assert.doesNotMatch(off.calls(), /az vm deallocate|ssh/);
    const shut = await world(t, { state: 'VM stopped', ssh: '*) exit 255 ;;' });
    assert.equal((await shut.server('down', '--no-backup')).code, 0);
    assert.match(shut.calls(), /az vm deallocate/);
    assert.equal((await shut.server('down', '--backup')).code, 1);
  },
);

test('status warns of a VM held to a third of its speed, and of few credits', posix, async (t) => {
  assert.deepEqual(readings('active\nfailed\n31'), {
    ...{ api: 'active', worker: 'failed', share: 31, throttled: true },
  });
  assert.equal(readings('active\nactive').throttled, false);
  const [well, slow, low] = await Promise.all(
    [{}, { ticks: 31 }, { left: 12 }].map(async (o) =>
      (await world(t, { up: true, ...o })).server('status'),
    ),
  );
  assert.match(well.text, /CPU credits: 88/);
  assert.doesNotMatch(well.text, /WARNING/);
  assert.match(slow.text, /out of CPU credits and runs at 31% speed/);
  assert.match(low.text, /under 60 credits/);
});

test('up says when the certificate did not renew, and carries on', posix, async (t) => {
  const w = await world(t, { ssh: '*certbot*) echo "Challenge failed"; exit 1 ;;' });
  const { code, text } = await w.server('up');
  assert.equal(code, 0, text);
  assert.match(text, /WARNING: the HTTPS certificate did not renew:\nChallenge failed/);
});

test(
  'backup-key keeps one key, sends the certificate alone and never the key',
  posix,
  async (t) => {
    const w = await world(t, { up: true, ssh: `*backup-cert*) cat ;;` });
    process.env.MOMENTLENS_KEY_DIR = join(w.dir, 'keys');
    t.after(() => delete process.env.MOMENTLENS_KEY_DIR);
    const { code, text } = await w.server('backup-key');
    assert.equal(code, 0, text);
    assert.match(text, /BEGIN CERTIFICATE/);
    assert.doesNotMatch(text + w.calls(), /PRIVATE KEY-/);
    const key = join(w.dir, 'keys/backup-key.pem');
    assert.equal(statSync(key).mode & 0o777, 0o600);
    const made = readFileSync(key, 'utf8');
    assert.equal((await w.server('backup-key')).code, 0);
    assert.equal(readFileSync(key, 'utf8'), made);
  },
);

test('up refuses while a native build runs', posix, async (t) => {
  const w = await world(t, { builds: 'xcodebuild -workspace a build' });
  const { code, text } = await w.server('up');
  assert.equal(code, 1);
  assert.match(text, /xcodebuild is building/);
  assert.doesNotMatch(w.calls(), /az vm start/);
});

test('no other command starts a server that is down', posix, async (t) => {
  const w = await world(t);
  const all = [
    ['deploy'],
    ['logs', 'api'],
    ['worker', 'stop'],
    ['backup-key'],
    ['sql', 'select 1'],
    ['tunnel', '--', 'true'],
  ];
  const runs = await Promise.all(all.map((args) => w.server(...args)));
  for (const { code, text } of runs) {
    assert.equal(code, 1, text);
    assert.match(text, /Ask the developer before starting it/);
  }
  assert.doesNotMatch(w.calls(), /az vm start|ssh/);
});

test('deploy takes one branch, and explains a branch that was force-pushed', posix, async (t) => {
  const w = await world(t, { up: true });
  assert.match(
    (await w.server('deploy', 'feat/s-12', '--skip-worker')).text,
    /deploy main when you are done/,
  );
  assert.match(
    w.calls(),
    /sudo \/usr\/local\/sbin\/momentlens-deploy --branch feat\/s-12 --skip-worker/,
  );
  assert.match(
    (await w.server('deploy', 'feat/moved')).text,
    /was force-pushed since its last deploy/,
  );
  assert.match((await w.server('deploy', 'not/provisioned')).text, /set up before S-41/);
  assert.match((await w.server('deploy', 'main; reboot')).text, /is not one branch name/);
  assert.doesNotMatch(w.calls(), /reboot/);
});

test(
  'migrate runs through the tunnel, hides the password and pushes only when asked',
  posix,
  async (t) => {
    const w = await world(t, { up: true });
    assert.match((await w.server('migrate')).text, /needs DATABASE_URL/);
    writeFileSync(
      join(w.dir, '.env'),
      'DATABASE_URL=postgresql://postgres:hunter2@127.0.0.1:15432/postgres\n',
    );
    const list = await w.server('migrate');
    assert.equal(list.code, 0, list.text);
    assert.match(list.text, /supabase migration list --remote=<hidden>/);
    assert.doesNotMatch(w.calls(), /db push/);
    const push = await w.server('migrate', '--push');
    assert.match(push.text, /supabase db push --yes --remote=<hidden>/);
    assert.doesNotMatch(list.text + push.text, /hunter2/);
  },
);

test(
  'sql is sent on stdin to a read-only session, and tunnel passes on the exit code',
  posix,
  async (t) => {
    const w = await world(t, { up: true });
    assert.match((await w.server('sql', "select 'a; b'")).text, /select 'a; b';/);
    assert.match(w.calls(), /default_transaction_read_only=on/);
    assert.equal((await w.server('tunnel', '--', 'sh', '-c', 'exit 7')).code, 7);
  },
);

test('a stopped command closes its tunnel behind it', posix, async (t) => {
  const w = await world(t, { up: true });
  const child = w.start('tunnel', '--', 'sleep', '30');
  const open = () =>
    new Promise((done) => {
      const s = connect(15432, '127.0.0.1', () => (s.destroy(), done(true)));
      s.on('error', () => done(false));
    });
  for (let i = 0; i < 100 && !w.calls().includes('ssh -N'); i++) await wait(50);
  for (let i = 0; i < 100 && !(await open()); i++) await wait(50);
  assert.equal(await open(), true);
  child.kill('SIGTERM');
  assert.equal(await new Promise((done) => child.on('close', done)), 143);
  for (let i = 0; i < 40 && (await open()); i++) await wait(50);
  assert.equal(await open(), false);
});

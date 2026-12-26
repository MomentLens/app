// backup.sh with a stand-in for docker and a small server in place of R2, which checks the hash the
// way R2 does. openssl and curl are the real ones, so the file is opened again with the real key.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('backup.sh', import.meta.url));
const posix = { skip: process.platform === 'win32' && 'the script runs on the server only' };
const leftovers = () =>
  readdirSync('/var/tmp').filter((f) => f.startsWith('momentlens-backup.')).length;

const world = async (
  t,
  { cert = true, dump = 'TABLE DATA public media postgres', status = 200 },
) => {
  const dir = mkdtempSync(join(tmpdir(), 'backup-test-'));
  const puts = [];
  const r2 = createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      puts.push({ url: req.url, headers: req.headers, body });
      const sum = createHash('sha256').update(body).digest('hex');
      res.statusCode = sum === req.headers['x-amz-content-sha256'] ? status : 400;
      res.end();
    });
  });
  await new Promise((done) => r2.listen(0, '127.0.0.1', done));
  t.after(() => (r2.close(), rmSync(dir, { recursive: true, force: true })));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(
    join(dir, 'bin/docker'),
    `#!/bin/sh\ncase "$*" in\n  *"pg_dump "*) echo DUMP ;;\n  *pg_dumpall*) echo ROLES ;;\n  *pg_restore*) cat >/dev/null; echo '${dump}' ;;\n  *q_jobs*) echo waiting ;;\nesac\n`,
  );
  chmodSync(join(dir, 'bin/docker'), 0o755);
  writeFileSync(join(dir, 'api.env'), 'API=1\n');
  writeFileSync(
    join(dir, 'worker.env'),
    'R2_ACCOUNT_ID=acc\nR2_ACCESS_KEY_ID=the-id\nR2_SECRET_ACCESS_KEY=the-secret\nR2_BUCKET=b\n',
  );
  writeFileSync(join(dir, 'supabase.env'), 'JWT_KEYS=signing\n');
  if (cert) {
    const made = spawnSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test'],
        ...['-keyout', join(dir, 'key.pem'), '-out', join(dir, 'backup-cert.pem')],
      ],
      { encoding: 'utf8' },
    );
    assert.equal(made.status, 0, made.stderr);
  }
  const run = () =>
    new Promise((done) => {
      const child = spawn('bash', ['-s'], {
        env: {
          ...process.env,
          PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`,
          MOMENTLENS_CONF_DIR: dir,
          MOMENTLENS_STACK_ENV: join(dir, 'supabase.env'),
          MOMENTLENS_R2_URL: `http://127.0.0.1:${r2.address().port}`,
        },
      });
      let text = '';
      child.stdout.on('data', (d) => (text += d));
      child.stderr.on('data', (d) => (text += d));
      child.on('close', (code) => done({ code, text }));
      child.stdin.end(readFileSync(script));
    });
  return { dir, puts, run };
};

test(
  'the backup in R2 opens with the private key and holds the dump and the keys',
  posix,
  async (t) => {
    const w = await world(t, {});
    const before = leftovers();
    const { code, text } = await w.run();
    assert.equal(code, 0, text);
    assert.match(text, /Backed up to R2: backups\/day-\d\d\.cms/);
    assert.equal(w.puts.length, 1);
    const [put] = w.puts;
    assert.match(put.url, /^\/b\/backups\/day-\d\d\.cms$/);
    assert.match(
      put.headers.authorization,
      /^AWS4-HMAC-SHA256 Credential=the-id\/\d{8}\/auto\/s3\//,
    );
    assert.doesNotMatch(put.body.toString('latin1') + text, /JWT_KEYS|the-secret/);

    writeFileSync(join(w.dir, 'got.cms'), put.body);
    const open = spawnSync('openssl', [
      ...['cms', '-decrypt', '-binary', '-inform', 'DER', '-in', join(w.dir, 'got.cms')],
      ...['-inkey', join(w.dir, 'key.pem'), '-out', join(w.dir, 'got.tar')],
    ]);
    assert.equal(open.status, 0, String(open.stderr));
    mkdirSync(join(w.dir, 'got'));
    assert.equal(
      spawnSync('tar', ['-xf', join(w.dir, 'got.tar'), '-C', join(w.dir, 'got')]).status,
      0,
    );
    assert.deepEqual(readdirSync(join(w.dir, 'got')).sort(), [
      ...['a_jobs.copy', 'api.env', 'db.dump', 'q_jobs.copy', 'roles.sql', 'supabase.env'],
      'worker.env',
    ]);
    assert.equal(readFileSync(join(w.dir, 'got/q_jobs.copy'), 'utf8'), 'waiting\n');
    assert.equal(readFileSync(join(w.dir, 'got/supabase.env'), 'utf8'), 'JWT_KEYS=signing\n');
    assert.equal(leftovers(), before, 'the unencrypted copy is deleted');
  },
);

test('a server with no key, a cut-short dump and a refused upload each fail', posix, async (t) => {
  const noKey = await world(t, { cert: false });
  const a = await noKey.run();
  assert.equal(a.code, 1);
  assert.match(a.text, /server\.mjs backup-key/);

  const cut = await world(t, { dump: 'nothing' });
  const b = await cut.run();
  assert.equal(b.code, 1);
  assert.match(b.text, /does not hold the media table/);
  assert.equal(noKey.puts.length + cut.puts.length, 0);

  const refused = await world(t, { status: 403 });
  const before = leftovers();
  const c = await refused.run();
  assert.equal(c.code, 1, c.text);
  assert.match(c.text, /R2 did not take the backup\. It answered HTTP 403/);
  assert.equal(leftovers(), before);
});

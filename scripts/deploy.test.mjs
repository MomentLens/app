// deploy.sh against real git repositories in a temporary folder. Everything that would touch a
// server (systemctl, docker, pnpm, uv, curl) is a stand-in that writes down its call. A commit that
// holds a file named `broken` does not work: the file says whether the build, the api or the worker
// fails.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { describe, test } from 'node:test';

const source = readFileSync(new URL('deploy.sh', import.meta.url), 'utf8');
const posix = { skip: process.platform === 'win32' && 'deploy.sh runs on the server only' };

const pins = (node, bun) =>
  JSON.stringify({
    devEngines: {
      runtime: [
        { name: 'node', version: node },
        { name: 'bun', version: bun },
      ],
    },
  });

const world = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'momentlens-deploy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (...p) => join(dir, ...p);
  const log = at('calls');
  writeFileSync(log, '');
  const put = (path, text, mode) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    if (mode) chmodSync(path, mode);
  };
  // The script itself, with the server's folders moved into this one.
  const script = Object.entries({
    '/srv/momentlens"': `${at('app')}"`,
    '/etc/momentlens': at('etc'),
    '/var/lib/momentlens-deploy': at('state'),
    '/etc/systemd/system': at('units'),
    '/usr/local/bin/node': at('bin/node'),
    '/usr/local/bin/bun': at('bin/bun'),
    '/var/lib/momentlens-files': at('files'),
  }).reduce((s, [from, to]) => {
    assert.ok(s.includes(from), `deploy.sh no longer names ${from}`);
    return s.replaceAll(from, to);
  }, source);

  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const origin = at('origin');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  const commit = (files) => {
    for (const [name, text] of Object.entries(files))
      if (text === null) rmSync(join(origin, name));
      else put(join(origin, name), text);
    git(origin, 'add', '-A');
    git(origin, 'commit', '-qm', 'x', '--no-verify');
    return git(origin, 'rev-parse', 'HEAD');
  };
  const first = commit({
    'package.json': pins('26.1.0', '1.5.0'),
    'worker/.python-version': '3.14\n',
    'worker/requirements.txt': '',
    'worker/app/main.py': '',
    'worker/app/ai/fetch_model.py': '',
    'supabase/migrations/20260101000000_a.sql': '',
    'infra/supabase/worker-role.sql': 'WORKER RIGHTS',
    'scripts/deploy.sh': script,
    '.gitignore': '.venv\n',
  });
  git(dir, 'clone', '-q', origin, at('app'));
  put(at('app/worker/.venv/bin/python'), '#!/bin/sh\necho Python 3.14.2\n', 0o755);
  put(at('etc/api.env'), 'PORT=3000\n');
  put(at('etc/repo'), `${origin}\n`);
  put(at('units/momentlens-api.service'), `[Service]\nExecStart=${at('bin/bun')} dist/index.js\n`);
  put(at('units/momentlens-worker.service'), '');
  put(at('applied'), '20260101000000\n');

  const bin = (name, body) => put(at('bin', name), `#!/bin/bash\n${body}\n`, 0o755);
  const says = (what) => `echo "${what}" >> '${log}'`;
  const broken = `[ "$(cat '${at('app/broken')}' 2>/dev/null)" =`;
  bin('id', 'echo 0');
  bin('node', 'echo v26.1.0');
  bin('bun', 'echo 1.5.0');
  bin('sleep', ':');
  bin(
    'systemctl',
    `${says('$*')}
if [ "$*" = 'restart momentlens-copier' ] && ! ${broken} copier ]; then touch '${at('files/status/copier.json')}'; fi`,
  );
  bin('mountpoint', `! ${broken} disk ]`);
  bin(
    'curl',
    `case "$*" in *:8000/*) part=worker ;; *) part=api ;; esac
if ${broken} "$part" ]; then printf 000; else printf 200; fi`,
  );
  bin(
    'docker',
    `case "$*" in
  *schema_migrations*) cat '${at('applied')}' ;;
  *audit_log_entries*) ${says('prune')} ;;
  *) ${says('rights: $(cat)')} ;;
esac`,
  );
  // Drops the user and the environment, then runs git for real and writes the rest down.
  bin(
    'runuser',
    `while [ "$1" != -- ]; do shift; done; shift 2
while case "$1" in *=*) true ;; *) false ;; esac; do shift; done
case "$*" in
  git*) exec "$@" ;;
  *"python --version") echo asked >> '${at('python-as-build-user')}'; exec "$@" ;;
  *"api build"*) ${says("build $(git -C '" + at('app') + "' rev-parse HEAD)")}; ! ${broken} build ] ;;
  *"pip install"*) ${says('worker-install')} ;;
  *fetch_model*) ${says('model-fetch')}; ! ${broken} model ] ;;
esac`,
  );
  put(at('sbin/momentlens-deploy'), script);
  const deploy = (...args) =>
    new Promise((done) => {
      writeFileSync(log, '');
      const child = spawn('/bin/bash', [at('sbin/momentlens-deploy'), ...args], {
        env: { ...process.env, PATH: `${at('bin')}${delimiter}${process.env.PATH}` },
      });
      let text = '';
      child.stdout.on('data', (d) => (text += d));
      child.stderr.on('data', (d) => (text += d));
      child.on('close', (code) => done({ code, text, calls: readFileSync(log, 'utf8') }));
    });
  return {
    at,
    commit,
    deploy,
    first,
    git,
    put,
    script,
    head: () => git(at('app'), 'rev-parse', 'HEAD'),
  };
};

describe('deploy.sh', { concurrency: 4 }, () => {
  test('a deploy builds, restarts and checks both services, in that order', posix, async (t) => {
    const w = world(t);
    const next = w.commit({ a: '1' });
    const { code, text, calls } = await w.deploy('--branch', 'main');
    assert.equal(code, 0, text);
    assert.equal(
      calls,
      [
        'rights: WORKER RIGHTS',
        `build ${next}`,
        'restart momentlens-api',
        'worker-install',
        'model-fetch',
        'enable momentlens-worker',
        'restart momentlens-worker',
        'prune\n',
      ].join('\n'),
    );
    assert.equal(readFileSync(w.at('state/good'), 'utf8').trim(), next);
    // The same commit again does it all again, which repairs a deploy that stopped half way.
    assert.match((await w.deploy()).calls, /worker-install/);
    const skipped = await w.deploy('--skip-worker');
    assert.equal(skipped.code, 0, skipped.text);
    assert.doesNotMatch(skipped.calls, /momentlens-worker|worker-install/);
    // Root asks the build user's Python for its version as that user.
    assert.ok(existsSync(w.at('python-as-build-user')));
  });

  test('a commit deployed with --skip-worker is never one to go back to', posix, async (t) => {
    const w = world(t);
    assert.equal((await w.deploy('--branch', 'main')).code, 0);
    w.commit({ broken: 'worker' });
    assert.equal((await w.deploy('--branch', 'main', '--skip-worker')).code, 0);
    assert.equal(readFileSync(w.at('state/good'), 'utf8').trim(), w.first);

    w.commit({ broken: 'api' });
    assert.equal((await w.deploy('--branch', 'main')).code, 1);
    assert.equal(w.head(), w.first);
  });

  test('a commit pushed after the checks ran waits for the next deploy', posix, async (t) => {
    const w = world(t);
    const checked = w.commit({ a: '1' });
    // Somebody merges a new migration while the checks run.
    w.put(
      w.at('bin/node'),
      `#!/bin/bash
if [ ! -e '${w.at('pushed')}' ] && [ -n "$MOMENTLENS_DEPLOY_COPY" ]; then
  touch '${w.at('pushed')}' '${w.at('origin/supabase/migrations/20260202000000_b.sql')}'
  git -C '${w.at('origin')}' add -A
  git -C '${w.at('origin')}' -c user.name=t -c user.email=t@t commit -qm late --no-verify
fi
echo v26.1.0
`,
      0o755,
    );
    const { code, text, calls } = await w.deploy('--branch', 'main');
    assert.equal(code, 0, text);
    assert.ok(existsSync(w.at('pushed')));
    assert.match(calls, new RegExp(`build ${checked}`));
    assert.equal(w.head(), checked);
    assert.match((await w.deploy('--branch', 'main')).text, /The database lacks: 20260202000000_b/);
  });

  test('a branch rewound on GitHub stops before anything restarts', posix, async (t) => {
    const w = world(t);
    w.commit({ a: '1' });
    assert.equal((await w.deploy('--branch', 'main')).code, 0);
    w.git(w.at('origin'), 'reset', '-q', '--hard', w.first);
    const { code, text, calls } = await w.deploy('--branch', 'main');
    assert.equal(code, 1);
    assert.match(text, /Not possible to fast-forward/);
    assert.doesNotMatch(calls, /restart/);
  });

  for (const [part, before] of [
    ['build', /^rights.*\nbuild \w+\nbuild/],
    ['api', /restart momentlens-api\nbuild/],
    ['worker', /restart momentlens-worker\nbuild/],
    ['model', /model-fetch\nbuild/],
  ])
    test(`a commit whose ${part} fails goes back to the last one that worked`, posix, async (t) => {
      const w = world(t);
      assert.equal((await w.deploy('--branch', 'main')).code, 0);
      const bad = w.commit({ broken: part });
      const { code, text, calls } = await w.deploy('--branch', 'main');
      assert.equal(code, 1);
      assert.match(calls, before);
      assert.match(calls, new RegExp(`build ${w.first}\\nrestart momentlens-api\\nworker-install`));
      assert.match(text, new RegExp(`${bad} did not work, so the server went back to ${w.first}`));
      assert.equal(w.head(), w.first);
      assert.equal(readFileSync(w.at('state/good'), 'utf8').trim(), w.first);

      // A second broken commit still goes back to the first, not to the one before it.
      w.commit({ a: '2' });
      assert.equal((await w.deploy('--branch', 'main')).code, 1);
      assert.equal(w.head(), w.first);
      // And a fixed one deploys from there.
      const fixed = w.commit({ broken: null });
      const after = await w.deploy('--branch', 'main');
      assert.equal(after.code, 0, after.text);
      assert.equal(w.head(), fixed);
    });

  test('a copier that writes no status fails the deploy like the worker', posix, async (t) => {
    const w = world(t);
    w.put(w.at('files/status/copier.json'), 'from the copier that ran before');
    // A version with no copier, then a server with no photo space: neither is an error.
    assert.doesNotMatch((await w.deploy('--branch', 'main')).calls, /copier/);
    const good = w.commit({ 'worker/app/copier.py': '' });
    const bare = await w.deploy('--branch', 'main');
    assert.equal(bare.code, 0, bare.text);
    assert.match(bare.text, /no photo space/);
    assert.doesNotMatch(bare.calls, /copier/);

    w.put(w.at('units/momentlens-copier.service'), '');
    const { code, text, calls } = await w.deploy('--branch', 'main');
    assert.equal(code, 0, text);
    assert.match(
      calls,
      /restart momentlens-worker\nenable momentlens-copier\nrestart momentlens-copier/,
    );
    assert.doesNotMatch((await w.deploy('--skip-worker')).calls, /copier/);

    // The photo space did not mount: the deploy still lands, and leaves the copier alone.
    w.put(w.at('app/broken'), 'disk');
    const away = await w.deploy('--branch', 'main');
    assert.equal(away.code, 0, away.text);
    assert.match(away.text, /photo space is not mounted/);
    assert.doesNotMatch(away.calls, /copier/);
    rmSync(w.at('app/broken'));

    w.commit({ broken: 'copier' });
    const bad = await w.deploy('--branch', 'main');
    assert.equal(bad.code, 1);
    assert.match(bad.text, /The copier wrote no status within 30 s/);
    assert.equal(w.head(), good);
  });

  test('with nothing to go back to, it says so and stops', posix, async (t) => {
    const w = world(t);
    assert.equal((await w.deploy('--branch', 'main')).code, 0);
    w.put(w.at('app/broken'), 'worker');
    const { code, text, calls } = await w.deploy('--branch', 'main');
    assert.equal(code, 1);
    assert.match(text, /nothing to go back to/);
    assert.equal(calls.match(/build/g).length, 1);
  });

  test(
    'a missing migration, another runtime or an old server changes nothing',
    posix,
    async (t) => {
      const w = world(t);
      const refused = async (why, ...args) => {
        const { code, text, calls } = await w.deploy('--branch', 'main', ...args);
        assert.equal(code, 1);
        assert.match(text, why);
        assert.equal(calls, '', 'no service was touched');
        assert.equal(w.head(), w.first);
      };
      w.commit({ 'supabase/migrations/20260202000000_b.sql': '' });
      await refused(/The database lacks: 20260202000000_b\.sql\..*migrate --push/);
      w.put(w.at('applied'), '20260101000000\n20260202000000\n');

      w.commit({ 'package.json': pins('27.0.0', '1.5.0') });
      await refused(
        /pins Node 27\.0\.0 and this server has v26\.1\.0\. Run scripts\/provision\.sh/,
      );
      w.commit({ 'package.json': pins('26.1.0', '1.6.0') });
      await refused(/pins Bun 1\.6\.0 and this server has 1\.5\.0\. Run scripts\/provision\.sh/);
      w.commit({ 'package.json': pins('26.1.0', '1.5.0') });
      const unit = readFileSync(w.at('units/momentlens-api.service'), 'utf8');
      w.put(
        w.at('units/momentlens-api.service'),
        unit.replace(w.at('bin/bun'), `${w.at('bin/node')} --import ./dist/instrument.js`),
      );
      await refused(/does not start the API on Bun\. Run scripts\/provision\.sh/);
      w.put(w.at('units/momentlens-api.service'), unit);
      w.commit({ 'worker/.python-version': '3.15\n' });
      await refused(/pins Python 3\.15/);
      w.commit({ 'worker/.python-version': '3.14\n' });

      rmSync(w.at('etc/api.env'));
      await refused(/set up before S-41\. Run scripts\/provision\.sh once/);
    },
  );

  test(
    "root runs the branch's own script from GitHub, never the one in the checkout",
    posix,
    async (t) => {
      const w = world(t);
      // What a hole in the build user's account could do.
      w.put(w.at('app/scripts/deploy.sh'), `touch '${w.at('owned')}'\n`);
      assert.equal(
        (await w.deploy('--branch', 'main')).code !== 0 || !existsSync(w.at('owned')),
        true,
      );
      assert.equal(existsSync(w.at('owned')), false);
      w.git(w.at('app'), 'checkout', '--', '.');

      w.commit({ 'scripts/deploy.sh': `${w.script}\necho "the branch's own copy"\n` });
      const { code, text } = await w.deploy('--branch', 'main');
      assert.equal(code, 0, text);
      assert.equal(text.match(/the branch's own copy/g)?.length, 1);
    },
  );
});

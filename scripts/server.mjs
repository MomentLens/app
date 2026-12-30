// The dev server: its VM, the deploys, the logs, the migrations and the SSH tunnel (hb §13.4).
//
//   node scripts/server.mjs status                    is it up, healthy, and on which commit
//   node scripts/server.mjs up                        start the VM, wait for the API, renew the certificate
//   node scripts/server.mjs down [--force]            wait until R2 has every photo, and deallocate the VM
//   node scripts/server.mjs deploy [branch] [--skip-worker] [--force]
//   node scripts/server.mjs logs api|worker|copier [--lines 100] [--since 10m] [--grep <text>]
//   node scripts/server.mjs worker stop|start         hand the job queue to a worker on this machine
//   node scripts/server.mjs migrate [--push]          list the migrations, or push the new ones
//   node scripts/server.mjs sql "<query>"             read the dev database, read-only
//   node scripts/server.mjs tunnel -- <command>       run a command with Postgres on 127.0.0.1:15432
//
// `up` spends Azure credits, so the developer says yes each time (root AGENTS.md); the hook in
// .claude/settings.json asks for it. Every other command needs no yes.
// Nothing here prints a password: migrations take the address from DATABASE_URL in the root .env.
//
// Photos land on the server's own disk first and a copier sends them to R2 (D-209). `down`, `deploy`
// and `worker stop` send new ones straight to R2 and wait until the copier has emptied the disk's
// waiting/ folder, because the standby, an older version and a laptop's worker all read R2 alone.
// `--force` skips that wait: the files stay on the disk, and are copied when the copier runs again.
import { spawn, spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const HOST = 'api.momentlens.me';
const HEALTH = process.env.MOMENTLENS_HEALTH_URL ?? `https://${HOST}/health`;
const ALIAS = 'momentlens';
const APP_DIR = '/srv/momentlens';
const PORT = 15432;
// scripts/provision.sh makes the space and describes its folders. The copier turns new photos away
// from the disk while HOLD exists.
const FILES = '/var/lib/momentlens-files';
const HOLD = '/run/momentlens/files-hold';
const windows = process.platform === 'win32';

const say = (line = '') => console.log(line);
class Stop extends Error {}
const stop = (why) => {
  throw new Stop(why);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---- Pure parts --------------------------------------------------------------------------------

// The VM that api.momentlens.me points at, from `az vm list -d`.
export const pickVm = (vms, address) => vms.find((v) => (v.ip ?? '').split(',').includes(address));

// Native builds that are running, from `ps` output. The Gradle daemon stays up between builds, and
// `xcodebuild -version` only prints, so neither counts.
export const nativeBuilds = (ps) =>
  ps
    .split('\n')
    .filter((l) => /GradleWrapperMain|(^|[\s/])xcodebuild\s/.test(l))
    .filter((l) => !/xcodebuild\s+-(version|showsdks|list|showBuildSettings)\b/.test(l))
    .map((l) => (/GradleWrapperMain/.test(l) ? 'Gradle' : 'xcodebuild'));

// The lines `status` asks the server for: both services, the CPU's share of its ticks, and WAITING's. A
// burstable VM with no credits left is held to 30% of its CPU, and Linux calls it neither busy nor
// stolen: the clock ticks of each CPU just stop adding up to a hundred a second (fu-9-03).
export const readings = (text) => {
  const [api, worker, ticks, ...rest] = text.split('\n');
  const share = /^\d+$/.test(ticks ?? '') ? Number(ticks) : null;
  return { api, worker, share, throttled: share !== null && share < 70, space: space(rest) };
};

// What WAITING printed. `none` is a server with no photo space. `broken` is a space nobody can read,
// which is never the same as an empty one.
export const space = ([copier = '', line = '']) => {
  if (line === 'none') return { none: true };
  const m = line.match(/^(\d+) (\d+) (\d+)$/);
  if (!m) return { copier, broken: line || 'no answer' };
  const [files, bytes, notes] = m.slice(1).map(Number);
  return { copier, files, bytes, empty: files === 0 && notes === 0 };
};
export const waits = ({ files, bytes }) =>
  `${files} file${files === 1 ? '' : 's'} (${(bytes / 1e6).toFixed(1)} MB)`;

// The migration address, from the root .env. The server's Postgres offers no TLS and the tunnel
// already encrypts, so without sslmode=disable the CLI refuses to connect.
export const remoteUrl = (env) => {
  const value = env.match(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*["']?([^"'\s#]+)/m)?.[1];
  if (!value) return null;
  const url = new URL(value);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.port !== String(PORT)) return null;
  url.searchParams.set('sslmode', 'disable');
  return url.href;
};
export const redact = (text, address) => {
  const { password } = new URL(address);
  return [address, password, decodeURIComponent(password)]
    .filter(Boolean)
    .reduce((t, secret) => t.split(secret).join('<hidden>'), text);
};

// One argument for the server's shell.
export const quote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;

export const branchName = (name) => /^(?!-)(?!.*\.\.)[\w./-]+$/.test(name);
export const since = (text) => {
  const m = text.match(/^(\d+)\s*([smhd])$/);
  return m ? `${m[1]} ${{ s: 'seconds', m: 'minutes', h: 'hours', d: 'days' }[m[2]]} ago` : null;
};

// What `supabase migration list` found, which it prints as JSON when no person is at the terminal.
export const migrations = (text) => {
  const json = text.split('\n').find((l) => l.startsWith('{"migrations"'));
  if (!json) return null;
  const all = JSON.parse(json).migrations;
  const there = all.filter((m) => m.remote);
  return {
    both: there.filter((m) => m.local).length,
    last: there.at(-1)?.remote ?? null,
    toPush: all.filter((m) => m.local && !m.remote).map((m) => m.local),
    missing: there.filter((m) => !m.local).map((m) => m.remote),
  };
};
// The CLI's own news and its warnings about config.toml say nothing about a migration.
const NEWS = /^WARN: auth\.|^A new version of Supabase CLI|^We recommend updating regularly/;
const quiet = (text) =>
  text
    .split('\n')
    .filter((l) => !NEWS.test(l))
    .join('\n')
    .trim();

// ---- Azure, ssh and the API ----------------------------------------------------------------------

const az = (...args) => {
  const r = spawnSync('az', [...args, '-o', 'json'], { encoding: 'utf8', shell: windows });
  if (r.error) stop('the Azure CLI, az, is not installed. Ask Ukasha to do this step');
  if (r.status !== 0)
    stop(`az ${args.slice(0, 2).join(' ')} failed: ${r.stderr.trim().split('\n').at(-1)}`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
};

// Finding the VM takes az 8 seconds, so its id is kept in this checkout's scratch folder.
const idFile = join(root, '.slices', 'dev-vm-id');
const vmId = async () => {
  if (process.env.AZURE_VM_ID) return process.env.AZURE_VM_ID;
  if (existsSync(idFile)) return readFileSync(idFile, 'utf8').trim();
  const { address } = await lookup(HOST, { family: 4 });
  const vms = az('vm', 'list', '-d', '--query', '[].{id:id,ip:publicIps}');
  const vm = pickVm(vms, address);
  if (!vm) stop(`no VM this az login can see has the address of ${HOST}`);
  mkdirSync(dirname(idFile), { recursive: true });
  writeFileSync(idFile, vm.id);
  return vm.id;
};
const power = async () => {
  const states = az(
    ...['vm', 'get-instance-view', '--ids', await vmId()],
    ...['--query', 'instanceView.statuses[].displayStatus'],
  );
  return states.find((s) => s.startsWith('VM ')) ?? 'unknown';
};

const healthy = async () => {
  try {
    const r = await fetch(HEALTH, { signal: AbortSignal.timeout(5000) });
    return r.ok;
  } catch {
    return false;
  }
};
const needUp = async () => {
  if (!(await healthy()))
    stop('the dev server does not answer. Ask the developer before starting it');
};

// Output goes straight to the terminal unless `quiet`, which returns it.
const ssh = (command, { quiet = false, input } = {}) => {
  const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', ALIAS, command], {
    encoding: 'utf8',
    input,
    maxBuffer: 64e6,
    stdio: [
      input === undefined ? 'ignore' : 'pipe',
      quiet ? 'pipe' : 'inherit',
      quiet ? 'pipe' : 'inherit',
    ],
  });
  if (r.status === 255)
    stop(`ssh ${ALIAS} could not connect. \`pnpm check:machine\` checks the alias`);
  return { ok: r.status === 0, text: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
};
// Every tick /proc/stat counted over 2 seconds, as a percentage of what those seconds hold.
const TICKS = [
  "t() { awk '/^cpu /{s=0; for(i=2;i<=9;i++) s+=$i; print s}' /proc/stat; }",
  'a=$(t); x=$(date +%s%N); sleep 2; b=$(t); y=$(date +%s%N)',
  'echo $(( (b-a)*100000000000/((y-x)*$(getconf CLK_TCK)*$(nproc)) ))',
].join('; ');

// The copier's state, then the files that R2 does not have yet, their bytes, and the copies that have
// started and not finished. A failed read prints a word, never a zero.
const WAITING = [
  'systemctl is-active momentlens-copier',
  `if [ ! -e ${FILES}.img ]; then echo none`,
  `elif ! mountpoint -q ${FILES}; then echo not mounted`,
  `elif found=$(sudo find ${FILES}/waiting ${FILES}/notes -ignore_readdir_race -type f -printf '%H %s\\n'); then printf '%s\\n' "$found" | awk '$1 ~ /waiting$/ {n++; b+=$2} $1 ~ /notes$/ {k++} END {printf "%d %.0f %d\\n", n, b, k}'`,
  'else echo not readable; fi',
].join('; ');
const look = () => space(ssh(WAITING, { quiet: true }).text.split('\n'));
const held = () => ssh(`test -e ${HOLD}`, { quiet: true }).ok;
const release = () => ssh(`sudo rm -f ${HOLD}`, { quiet: true });

// Sends new photos straight to R2 and waits until R2 has every older one. Answers why it gave up, or
// null. The hold stays on, for the caller to release. `before` runs once the hold is on.
const POLL_MS = Number(process.env.MOMENTLENS_POLL_MS ?? 3000);
const drain = async (before = () => {}) => {
  const first = look();
  if (first.none) return (before(), null);
  if (!ssh(`sudo install -D -m 644 /dev/null ${HOLD}`).ok) return 'the hold could not be set';
  before();
  if (first.broken) return `the photo space is ${first.broken}`;
  const until = Date.now() + Number(process.env.MOMENTLENS_DRAIN_MS ?? 300_000);
  let said = false;
  for (let dead = 0; ;) {
    // Before the first look too: the copier, the API and the worker need a second or two to see the
    // hold.
    await sleep(POLL_MS);
    const now = look();
    if (now.broken) return `the photo space is ${now.broken}`;
    if (now.empty) return null;
    dead = now.copier === 'active' ? 0 : dead + 1;
    if (dead === 3) return `the copier is ${now.copier}, and R2 does not have ${waits(now)}`;
    if (Date.now() > until) return `after 5 minutes R2 still does not have ${waits(now)}`;
    if (!said) say(`Waiting for R2 to get ${waits(now)}.`);
    said = true;
  }
};

// Azure's own count of the credits left, or null on a machine whose az cannot see the VM.
const credits = async () => {
  try {
    const seen = az(
      ...['monitor', 'metrics', 'list', '--resource', await vmId()],
      ...['--metric', 'CPU Credits Remaining', '--interval', 'PT1M'],
      ...['--query', 'value[0].timeseries[0].data[].average'],
    );
    return seen?.filter((n) => typeof n === 'number').at(-1) ?? null;
  } catch (e) {
    if (e instanceof Stop) return null;
    throw e;
  }
};

const deployed = () =>
  ssh(
    `sudo -u momentlens git -C ${APP_DIR} log -1 --format='%h %s' && sudo -u momentlens git -C ${APP_DIR} branch --show-current`,
    { quiet: true },
  ).text.split('\n');

const listening = () =>
  new Promise((done) => {
    const socket = connect(PORT, '127.0.0.1');
    const end = (yes) => (socket.destroy(), done(yes));
    socket.once('connect', () => end(true)).once('error', () => end(false));
  });

// A signal ends this process before any `finally` runs, and the tunnel would stay open behind it.
const children = new Set();
let undo = null; // what a stopped command still has to put back
const track = (child) => {
  children.add(child);
  child.on('close', () => children.delete(child));
  return child;
};
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
])
  process.on(signal, () => {
    for (const child of children) child.kill();
    undo?.();
    process.exit(code);
  });

// Opens the tunnel for as long as `work` runs, or uses one that is already open and leaves it.
const withTunnel = async (work) => {
  if (await listening()) return work();
  const forward = [
    ...['-N', '-L', `${PORT}:127.0.0.1:5432`, '-o', 'BatchMode=yes'],
    // Azure's sshd drops a quiet connection, and a tunnel with no forward is worse than none.
    ...['-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', ALIAS],
  ];
  const child = track(spawn('ssh', forward, { stdio: ['ignore', 'ignore', 'pipe'] }));
  let complaint = '';
  child.stderr.on('data', (d) => (complaint += d));
  try {
    for (let i = 0; !(await listening()); i++) {
      if (child.exitCode !== null || i === 60)
        stop(`the SSH tunnel did not open: ${complaint.trim()}`);
      await sleep(250);
    }
    return await work();
  } finally {
    child.kill();
  }
};

// Runs a command without blocking, because a blocked process cannot close its tunnel on Ctrl-C.
const command = (cmd, args, { pipe = false, env = {} } = {}) =>
  new Promise((done, fail) => {
    const child = track(
      spawn(cmd, args, {
        cwd: pipe ? root : process.cwd(),
        env: { ...process.env, ...env },
        shell: windows,
        stdio: ['ignore', pipe ? 'pipe' : 'inherit', pipe ? 'pipe' : 'inherit'],
      }),
    );
    let text = '';
    child.stdout?.on('data', (d) => (text += d));
    child.stderr?.on('data', (d) => (text += d));
    child.on('error', fail);
    child.on('close', (code) => done({ code: code ?? 1, text }));
  });

// ---- The commands --------------------------------------------------------------------------------

const verbs = {};

verbs.status = async () => {
  if (!(await healthy())) return say(`API: no answer\nVM: ${(await power()).replace(/^VM /, '')}`);
  const [commit, branch] = deployed();
  const { api, worker, share, throttled, space } = readings(
    ssh(`systemctl is-active momentlens-api momentlens-worker; ${TICKS}; ${WAITING}`, {
      quiet: true,
    }).text,
  );
  // A deploy that went back to an older version leaves the checkout on a commit and no branch.
  say(
    `API: healthy (${api})\nWorker: ${worker}\nRuns: ${branch || 'no branch, after a deploy that went back'} at ${commit}`,
  );
  if (space.broken) say(`WARNING: the photo space is ${space.broken}. New photos go to R2.`);
  else if (!space.none)
    say(
      `Copier: ${space.copier}, ${space.empty ? 'R2 has every file' : `${waits(space)} not in R2 yet`}${held() ? '. New photos go straight to R2' : ''}`,
    );
  const left = await credits();
  if (left !== null) say(`CPU credits: ${Math.round(left)}`);
  if (throttled)
    say(`WARNING: the VM is out of CPU credits and runs at ${share}% speed. Measure nothing now.`);
  else if (left !== null && left < 60)
    say('WARNING: under 60 credits, about 20 minutes of full use. Then the VM drops to 30% speed.');
};

verbs.up = async () => {
  if (!windows) {
    const builds = nativeBuilds(spawnSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).stdout);
    if (builds.length)
      stop(
        `${builds[0]} is building. The VM bills while it runs, so finish the build first (D-200)`,
      );
  }
  const started = Date.now();
  if (!(await healthy())) {
    say('Starting the VM.');
    az('vm', 'start', '--ids', await vmId());
    // The API answers a minute or two after the VM reports it is running.
    const until = Date.now() + 180_000;
    while (!(await healthy())) {
      if (Date.now() > until)
        stop(
          'the VM runs, but the API gave no answer in 3 minutes. Do not start it again; read `logs api`',
        );
      await sleep(Number(process.env.MOMENTLENS_POLL_MS ?? 15_000));
    }
    say(`The API answers, after ${Math.round((Date.now() - started) / 1000)} s.`);
  }
  await verbs.status();
  // The server is up for an hour or two at a time, and certbot's own timer waits up to 12 hours, so
  // it ran once in 42 starts. This does nothing until 30 days before the certificate ends (D-213).
  const renewal = ssh('sudo certbot renew --quiet --no-random-sleep-on-renew', { quiet: true });
  if (!renewal.ok)
    say(
      `WARNING: the HTTPS certificate did not renew:\n${renewal.text.split('\n').slice(-5).join('\n')}`,
    );
  say('Run `node scripts/server.mjs down` when the last result that needs it is in.');
};

verbs.down = async (args) => {
  const force = args.includes('--force');
  if (args.some((a) => a !== '--force')) stop('down takes only --force after it');
  // A VM that is only shut down still bills, and nobody can copy from it.
  const running = (await healthy()) || (await power());
  if (/^VM dealloc/.test(running)) return say('The VM is already deallocated.');
  if (!force && (running === true || running === 'VM running')) {
    undo = release;
    const why = await drain();
    if (why) {
      release();
      stop(
        `${why}. The VM still runs and bills. Run it again, or \`down --force\`: the disk keeps those files, and they are copied after the next \`up\``,
      );
    }
  }
  try {
    az('vm', 'deallocate', '--no-wait', '--ids', await vmId());
  } catch (e) {
    undo?.(); // the server goes on, so its disk takes photos again
    throw e;
  }
  undo = null; // the hold is gone once the VM stops
  say('Deallocating the VM. It stops billing in about a minute.');
};

verbs.deploy = async (args) => {
  const skip = args.includes('--skip-worker');
  const force = args.includes('--force');
  const [branch = 'main', ...rest] = args.filter((a) => !['--skip-worker', '--force'].includes(a));
  if (rest.length || !branchName(branch)) stop(`"${args.join(' ')}" is not one branch name`);
  await needUp();
  // A version from before the photo space reads R2 alone, and a failed deploy can go back to one.
  // A worker that `worker stop` stopped stays stopped after --skip-worker, and so does its hold.
  const keep = skip && held();
  if (!keep) undo = release;
  let result;
  try {
    const why = force ? null : await drain();
    if (why)
      stop(
        `${why}. Nothing was deployed. \`deploy --force\` deploys anyway, and a version with no copier cannot show those photos`,
      );
    result = ssh(
      `sudo /usr/local/sbin/momentlens-deploy --branch ${branch}${skip ? ' --skip-worker' : ''}`,
      { quiet: true },
    );
  } finally {
    undo = null;
    if (!keep) release();
  }
  const { ok, text } = result;
  if (!ok) {
    say(text.split('\n').slice(-30).join('\n'));
    stop(
      /Not possible to fast-forward/.test(text)
        ? `${branch} was force-pushed since its last deploy. Deploy main, run ssh ${ALIAS} 'sudo -u momentlens git -C ${APP_DIR} branch -D ${branch}', and deploy it again`
        : /momentlens-deploy: (command )?not found/.test(text)
          ? 'this server was set up before S-41. Run scripts/provision.sh on it once (its header has the command)'
          : 'the deploy failed. The lines above say why, and whether the server went back to the last version',
    );
  }
  await verbs.status();
  if (branch !== 'main')
    say('Every phone talks to this server. Tell the team, and deploy main when you are done.');
};

verbs.logs = async (args) => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      lines: { type: 'string', default: '100' },
      since: { type: 'string' },
      grep: { type: 'string' },
    },
  });
  const [unit] = positionals;
  if (!['api', 'worker', 'copier'].includes(unit)) stop('which log? api, worker or copier');
  if (!/^\d+$/.test(values.lines)) stop('--lines takes a number');
  const from =
    values.since && (since(values.since) ?? stop('--since takes a time such as 10m or 2h'));
  await needUp();
  ssh(
    [
      `sudo journalctl -u momentlens-${unit} -o short-iso --no-pager`,
      // With a time or a text to look for, the line limit applies to what is left.
      values.since || values.grep ? '' : `-n ${values.lines}`,
      from ? `--since ${quote(from)}` : '',
      values.grep ? `| grep -iF -- ${quote(values.grep)}` : '',
      `| tail -n ${values.lines} | grep . || echo 'No line matches.'`,
    ].join(' '),
  );
};

verbs.worker = async ([action]) => {
  if (!['stop', 'start'].includes(action)) stop('stop or start?');
  await needUp();
  const turn = () => {
    if (!ssh(`sudo systemctl ${action} momentlens-worker`).ok) {
      if (action === 'stop') release();
      stop(`could not ${action} the worker`);
    }
  };
  if (action === 'start') {
    release();
    turn();
    return say("The server's worker runs again.");
  }
  // Your worker cannot see the server's disk, so every photo has to be in R2 and stay there.
  const why = await drain(turn);
  if (why)
    stop(
      `the server's worker is stopped, but ${why}. Yours cannot read those files until \`status\` says R2 has every file`,
    );
  say(
    "The server's worker is stopped, so uploads wait for yours. Run `worker start` when you are done.",
  );
};

verbs.migrate = async (args) => {
  // A worktree the desktop app made has no .env of its own, so the main clone's stands in.
  const clone = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  }).stdout.match(/^worktree (.+)$/m)?.[1];
  const env = [root, clone].map((dir) => join(dir ?? root, '.env')).find(existsSync);
  const url = env ? remoteUrl(readFileSync(env, 'utf8')) : null;
  if (!url)
    stop(
      `the root .env needs DATABASE_URL with the tunnel's address, 127.0.0.1:${PORT} (hb §13.4)`,
    );
  await needUp();
  const cli = async (...words) => {
    const r = await command('pnpm', ['exec', 'supabase', ...words, `--remote=${url}`], {
      pipe: true,
    });
    const text = quiet(redact(r.text, url));
    if (r.code !== 0) stop(`supabase ${words.slice(0, 2).join(' ')} failed:\n${text}`);
    return text;
  };
  let pushed = false;
  await withTunnel(async () => {
    if (args.includes('--push')) {
      const text = await cli('db', 'push', '--yes');
      pushed = !text.includes('"upToDate":true');
      if (pushed) say(text);
    }
    const text = await cli('migration', 'list');
    const found = migrations(text);
    if (!found) return say(text);
    say(`On the dev project: ${found.both + found.missing.length}, the last ${found.last}`);
    say(`To push: ${found.toPush.join(' ') || 'none'}`);
    if (found.missing.length)
      say(
        `There and not in this checkout: ${found.missing.join(' ')}. The CLI refuses to push until you have them (hb §13.4)`,
      );
  });
  if (pushed) say('A pushed migration is frozen: a change is a new one (D-116). Tell the team.');
};

verbs.sql = async ([query, ...rest]) => {
  if (!query || rest.length) stop('give one query, in quotes');
  await needUp();
  // Read-only for the whole session, so a query that writes fails.
  const { ok } = ssh(
    "sudo docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=30000' supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -P pager=off",
    { input: `${query.trim().replace(/;?$/, ';')}\n` },
  );
  if (!ok) stop('the query failed. This session cannot write');
};

verbs.tunnel = async (args) => {
  const [cmd, ...words] = args[0] === '--' ? args.slice(1) : args;
  if (!cmd) stop('which command? e.g. tunnel -- pnpm --filter api test:rls');
  await needUp();
  const { code } = await withTunnel(() => command(cmd, words));
  process.exitCode = code;
};

const USAGE = `usage: node scripts/server.mjs <command>
  status                                     is it up, healthy, and on which commit
  up                                         start the VM, with the developer's yes, and wait for the API
  down [--force]                             wait until R2 has every photo, and deallocate the VM
  deploy [<branch>] [--skip-worker] [--force]  deploy a branch, main by default
  logs api|worker|copier [--lines <n>] [--since 10m] [--grep <text>]
  worker stop|start                          the server's worker
  migrate [--push]                           list the migrations, or push the new ones
  sql "<query>"                              read the dev database
  tunnel -- <command>                        run a command with Postgres on 127.0.0.1:${PORT}`;

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  if (!Object.hasOwn(verbs, verb ?? '')) {
    console.log(USAGE);
    process.exit(2);
  }
  try {
    await verbs[verb](rest);
  } catch (e) {
    if (!(e instanceof Stop) && !String(e.code).startsWith('ERR_PARSE_ARGS')) throw e;
    console.log(`STOPPED: ${e.message}`);
    process.exit(1);
  }
}

// A connected Android phone or a booted iOS simulator: what is on it, one step at a time.
//
//   node scripts/phone.mjs list                       the devices, and the MomentLens builds on each
//   node scripts/phone.mjs open [<route>]             start the app, or open a route in it
//   node scripts/phone.mjs see                        the screen as text: testIDs, labels, positions
//   node scripts/phone.mjs tap <testID or label>      tap it, then print the screen that follows
//   node scripts/phone.mjs type <text>                into the field in focus
//   node scripts/phone.mjs back | scroll [up|down]
//   node scripts/phone.mjs shot [<file>]              a picture, for what text cannot show
//   node scripts/phone.mjs log [--since 2m]           the app's own log lines and any crash
//   node scripts/phone.mjs awake on|off               keep the phone on while USB powers it
//
// --app real|test|bench names the build, test by default. --device <serial or model> names the phone
// when several are connected, and --ios uses the booted simulator, which has list, open, shot and log
// only: tapping there is the simulator tool's or Maestro's job. A whole journey is a Maestro flow
// (e2e/README.md), and every screen at once is e2e/capture.mjs.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { center, findByTestId, parseUiDump } from '../bench/lib/ui.mjs';
import { panelSize, startUhid } from '../bench/lib/uhid.mjs';
import { startReader } from '../e2e/android-reader.mjs';
import { screenIsLocked } from '../e2e/capture.mjs';
import { parseAdbDevices, pickAndroidDevices, pickSimulator, VARIANTS } from './build-app.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SCHEMES = { real: 'momentlens', test: 'momentlens-test', bench: 'momentlens-bench' };
const METRO = 8081;

const say = (line = '') => console.log(line);
class Stop extends Error {}
const stop = (why) => {
  throw new Stop(why);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---- Pure parts --------------------------------------------------------------------------------

const own = (id) => (id && !id.includes(':id/') ? id : '');
const holds = ([a, b, c, d], [x1, y1, x2, y2]) => a <= x1 && b <= y1 && c >= x2 && d >= y2;

// An icon font's letters are drawn as pictures and print as nothing.
const readable = (text) => text.replace(/[\u{E000}-\u{F8FF}\u{F0000}-\u{10FFFF}]/gu, '').trim();
// "Deleted · Save photos" on a card is "deleted, save photos" in the card's own label.
const plain = (text) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

// The screen as short lines. A button's own text is inside it, so a text that repeats the label of
// something around it is left out.
export const describe = (nodes) => {
  const lines = [];
  nodes.forEach((n, i) => {
    const id = own(n.id);
    const label = readable(n.desc || n.text);
    if (!id && !label && !n.clickable) return;
    const said = nodes
      .slice(0, i)
      .some(
        (p) => p.desc && label && plain(p.desc).includes(plain(label)) && holds(p.bounds, n.bounds),
      );
    if (said && !id && !n.clickable) return;
    lines.push(
      [
        center(n).join(',').padEnd(10),
        id && `#${id}`,
        label && JSON.stringify(label.length > 160 ? `${label.slice(0, 157)}...` : label),
        n.clickable && 'tap',
        !n.enabled && 'disabled',
        n.selected && 'selected',
      ]
        .filter(Boolean)
        .join(' '),
    );
  });
  return lines;
};

// What `tap` means by a name: a testID, then a whole label, then a part of one label. Two different
// hits are never guessed between.
export const findTarget = (nodes, name) => {
  const id = findByTestId(nodes, name.replace(/^#/, ''));
  if (id) return { node: id };
  const says = (test) => nodes.filter((n) => test(n.desc) || test(n.text));
  const low = name.toLowerCase();
  for (const hits of [
    says((s) => s === name),
    says((s) => s.toLowerCase() === low),
    says((s) => s.toLowerCase().includes(low)),
  ]) {
    if (!hits.length) continue;
    // A button and the text inside it are one target: the button.
    const tappable = hits.filter((n) => n.clickable);
    const pool = tappable.length ? tappable : hits;
    const outer = pool.filter((n) => !pool.some((p) => p !== n && holds(p.bounds, n.bounds)));
    if (outer.length === 1) return { node: outer[0] };
    return { several: (outer.length ? outer : pool).map((n) => n.desc || n.text) };
  }
  return {};
};

export const age = (text) => {
  const m = text.match(/^(\d+)([smh])$/);
  return m ? Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2]] : null;
};

// `adb shell input text` reads %s as a space, and the phone's shell reads the rest.
export const inputText = (text) => `'${text.replace(/'/g, "'\\''").replace(/ /g, '%s')}'`;

// Log lines without the marks the bench and the catalog write for their own scripts.
export const cleanLog = (text, lines = 150) =>
  text
    .split('\n')
    .filter((l) => l.trim() && !/^-+ beginning of|MLBENCH|MLCATALOG|^Timestamp\s+Ty/.test(l))
    .map((l) => l.slice(0, 400))
    .slice(-lines);

// ---- Android ---------------------------------------------------------------------------------------

const run = (cmd, args, options = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256e6, ...options });
  if (r.error) stop(`${cmd} is not installed or not on PATH`);
  return r;
};

const android = (name) => {
  const found = parseAdbDevices(run('adb', ['devices', '-l']).stdout);
  let phone;
  try {
    [phone] = pickAndroidDevices(found, name ? [name] : []);
  } catch (e) {
    stop(e.message);
  }
  if (!phone)
    stop(
      found.length
        ? `${found[0].serial} is ${found[0].state}. Allow USB debugging on it`
        : 'no Android phone is connected. --ios uses the simulator',
    );
  const flags = ['-s', phone.serial];
  const adb = (...args) => {
    const r = run('adb', [...flags, ...args]);
    if (r.status !== 0)
      stop(`adb ${args.slice(0, 3).join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout;
  };
  return { ...phone, flags, adb };
};
const unlocked = ({ adb }) => {
  if (!screenIsLocked(adb('shell', 'dumpsys', 'window', 'policy'))) return;
  adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP');
  adb('shell', 'wm', 'dismiss-keyguard');
  if (screenIsLocked(adb('shell', 'dumpsys', 'window', 'policy')))
    stop('the phone is locked. Ask the developer to unlock it');
};

// Xiaomi's Android refuses `adb shell input` until a setting that needs a Xiaomi account is on, so
// there the taps come from a virtual touchscreen, as in the bench.
const hands = async (phone) => {
  const maker = phone.adb('shell', 'getprop', 'ro.product.manufacturer').trim();
  if (/xiaomi/i.test(maker)) return startUhid(phone.flags);
  const input = (...words) => phone.adb('shell', 'input', ...words.map(String));
  return {
    tap: (x, y) => input('tap', x, y),
    swipe: async (...numbers) => input('swipe', ...numbers),
    back: () => input('keyevent', 'KEYCODE_BACK'),
    stop: async () => {},
  };
};

// The screen once it holds still, through the program capture.mjs uses, or uiautomator without it.
const screenOf = async (phone, { png = false } = {}) => {
  let reader;
  try {
    const adb = (...args) => {
      const r = run('adb', [...phone.flags, ...args]);
      if (r.status !== 0) throw new Error(r.stderr.trim());
    };
    reader = await startReader({ adbArgs: phone.flags, adb });
    const { xml, picture } = await reader.snapshot({ stillMs: 3000 });
    return { nodes: parseUiDump(xml), png: png ? (await picture).png : null };
  } catch (e) {
    const r = run('adb', [...phone.flags, 'exec-out', 'uiautomator', 'dump', '/dev/tty']);
    if (!r.stdout.includes('<node')) stop(`could not read the screen: ${e.message}`);
    const shot =
      png && run('adb', [...phone.flags, 'exec-out', 'screencap', '-p'], { encoding: null });
    return { nodes: parseUiDump(r.stdout), png: shot ? shot.stdout : null };
  } finally {
    reader?.close();
  }
};
const show = (nodes) => {
  const lines = describe(nodes);
  say(lines.length ? lines.join('\n') : 'The screen shows nothing with a testID or a label.');
};
const act = async (phone, work) => {
  unlocked(phone);
  const { nodes } = await screenOf(phone);
  const finger = await hands(phone);
  try {
    await work(finger, nodes);
    await sleep(400);
  } finally {
    await finger.stop();
  }
  show((await screenOf(phone)).nodes);
};

const metro = async () => {
  try {
    const r = await fetch(`http://localhost:${METRO}/status`, {
      signal: AbortSignal.timeout(2000),
    });
    return (await r.text()).includes('packager-status:running');
  } catch {
    return false;
  }
};
const needMetro = async () => {
  if (!(await metro()))
    stop(
      `Metro is not running, and this build loads its JavaScript from it. Start it: pnpm --filter mobile start`,
    );
};

// The link that opens a route, or for a development build with no route, the one that makes it load
// from Metro in place of showing its launcher.
export const linkFor = (app, route) => {
  if (route)
    return /^[\w-]+:\/\//.test(route) ? route : `${SCHEMES[app]}://${route.replace(/^\//, '')}`;
  return app === 'bench'
    ? null
    : `${SCHEMES[app]}://expo-development-client/?url=${encodeURIComponent(`http://localhost:${METRO}`)}`;
};
const quoted = (text) => `'${text.replace(/'/g, "'\\''")}'`;

const onAndroid = {
  async open(phone, app, [route]) {
    const { id } = VARIANTS[app];
    if (!run('adb', [...phone.flags, 'shell', 'pm', 'path', id]).stdout.trim())
      stop(
        `${id} is not installed. Build it: pnpm --filter mobile android${app === 'real' ? '' : `:${app}`}`,
      );
    unlocked(phone);
    const runs = run('adb', [...phone.flags, 'shell', 'pidof', id]).stdout.trim();
    if (app !== 'bench') {
      await needMetro();
      phone.adb('reverse', `tcp:${METRO}`, `tcp:${METRO}`);
    }
    const view = (link) =>
      phone.adb('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', quoted(link), id);
    const start = linkFor(app);
    if (!runs || !route) {
      if (start) view(start);
      else phone.adb('shell', 'monkey', '-p', id, '-c', 'android.intent.category.LAUNCHER', '1');
      // A cold development build downloads its bundle first, which draws nothing of the app's.
      const until = Date.now() + 90_000;
      let nodes = [];
      while (!nodes.some((n) => own(n.id) || n.desc)) {
        if (Date.now() > until) stop('the app drew nothing in 90 s. Read `log`');
        await sleep(1000);
        ({ nodes } = await screenOf(phone));
      }
    }
    if (route) (view(linkFor(app, route)), await sleep(600));
    show((await screenOf(phone)).nodes);
  },
  async see(phone) {
    unlocked(phone);
    show((await screenOf(phone)).nodes);
  },
  tap: (phone, app, words) =>
    act(phone, (finger, nodes) => {
      const name = words.join(' ');
      if (!name) stop('tap what? A testID or a label');
      const { node, several } = findTarget(nodes, name);
      if (several) stop(`"${name}" matches ${several.length}: ${several.slice(0, 8).join(' | ')}`);
      if (!node) {
        show(nodes);
        stop(`nothing on this screen is "${name}"`);
      }
      if (!node.enabled) stop(`"${name}" is disabled`);
      finger.tap(...center(node));
    }),
  type: (phone, app, words) =>
    act(phone, () => {
      if (/xiaomi/i.test(phone.adb('shell', 'getprop', 'ro.product.manufacturer')))
        stop('this phone refuses typed text over adb. Ask the developer to type it');
      phone.adb('shell', 'input', 'text', inputText(words.join(' ')));
    }),
  back: (phone) => act(phone, (finger) => finger.back()),
  scroll: (phone, app, [way = 'down']) =>
    act(phone, async (finger) => {
      if (!['up', 'down'].includes(way)) stop('scroll up or down');
      const [w, h] = panelSize(phone.flags);
      const [from, to] = way === 'down' ? [0.7, 0.3] : [0.3, 0.7];
      const at = (share) => Math.round(h * share);
      await finger.swipe(Math.round(w / 2), at(from), Math.round(w / 2), at(to), 300);
    }),
  async shot(phone, app, [path]) {
    unlocked(phone);
    save((await screenOf(phone, { png: true })).png, path);
  },
  log(phone, app, words, seconds) {
    const now = Number(phone.adb('shell', 'date', '+%s').trim());
    const text = phone.adb(
      ...['logcat', '-d', '-b', 'main,crash', '-v', 'time', '-T', `${now - seconds}.000`],
      ...['ReactNativeJS:V', 'ReactNative:W', 'AndroidRuntime:E', '*:S'],
    );
    const lines = cleanLog(text);
    say(lines.length ? lines.join('\n') : `Nothing from the app in the last ${seconds} s.`);
  },
  awake(phone, app, [on]) {
    if (!['on', 'off'].includes(on)) stop('awake on or off');
    phone.adb('shell', 'svc', 'power', 'stayon', on === 'on' ? 'usb' : 'false');
    say(
      on === 'on'
        ? 'The screen stays on while USB powers the phone. Run `awake off` when you are done.'
        : 'The phone sleeps as usual again.',
    );
  },
};

// Text costs an agent far less than a picture, and a smaller picture less than a full one.
const save = (png, path) => {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(4, 14);
  const file = path
    ? isAbsolute(path)
      ? path
      : resolve(process.cwd(), path)
    : join(root, '.slices', 'shots', `${stamp}.png`);
  mkdirSync(dirname(file), { recursive: true });
  if (png) writeFileSync(file, png);
  if (process.platform === 'darwin') spawnSync('sips', ['-Z', '1100', file], { stdio: 'ignore' });
  const near = relative(process.cwd(), file);
  say(near.startsWith('..') ? file : near);
};

// ---- The iOS simulator -------------------------------------------------------------------------------

const simctl = (...args) => {
  const r = run('xcrun', ['simctl', ...args]);
  if (r.status !== 0) stop(`simctl ${args[0]} failed: ${r.stderr.trim().split('\n').at(-1)}`);
  return r.stdout;
};
const simulator = (name) => {
  const { devices } = JSON.parse(simctl('list', 'devices', '-j'));
  let pick;
  try {
    pick = pickSimulator(devices, name);
  } catch (e) {
    stop(e.message);
  }
  if (pick?.state !== 'Booted') stop(`${pick ? pick.name : name} is not a booted simulator`);
  return pick;
};
const onIos = {
  async open(sim, app, [route]) {
    const { id } = VARIANTS[app];
    if (run('xcrun', ['simctl', 'get_app_container', sim.udid, id]).status !== 0)
      stop(
        `${id} is not installed. Build it: pnpm --filter mobile ios${app === 'real' ? '' : `:${app}`}`,
      );
    if (app !== 'bench') await needMetro();
    const link = linkFor(app, route);
    if (link) simctl('openurl', sim.udid, link);
    else simctl('launch', sim.udid, id);
    say('Opened. iOS may ask "Open in MomentLens?" the first time; tap Open in the simulator.');
  },
  shot(sim, app, [path]) {
    const file = path
      ? resolve(process.cwd(), path)
      : join(root, '.slices', 'shots', `ios-${Date.now()}.png`);
    mkdirSync(dirname(file), { recursive: true });
    simctl('io', sim.udid, 'screenshot', file);
    save(null, file);
  },
  log(sim, app, words, seconds) {
    const text = simctl(
      ...[
        'spawn',
        sim.udid,
        'log',
        'show',
        '--last',
        `${seconds}s`,
        '--info',
        '--style',
        'compact',
      ],
      ...['--predicate', 'subsystem == "com.facebook.react.log"'],
    );
    const lines = cleanLog(text);
    say(lines.length ? lines.join('\n') : `Nothing from the app in the last ${seconds} s.`);
  },
};

// ---- The command line ----------------------------------------------------------------------------------

const list = () => {
  const adb = spawnSync('adb', ['devices', '-l'], { encoding: 'utf8' });
  for (const d of adb.error ? [] : parseAdbDevices(adb.stdout)) {
    if (d.state !== 'device') {
      say(`Android ${d.serial}: ${d.state}`);
      continue;
    }
    const sh = (...words) => run('adb', ['-s', d.serial, 'shell', ...words]).stdout;
    const have = sh('pm', 'list', 'packages', 'me.momentlens').trim().split('\n');
    const builds = Object.keys(VARIANTS).filter((v) => have.includes(`package:${VARIANTS[v].id}`));
    const locked = screenIsLocked(sh('dumpsys', 'window', 'policy'));
    say(
      `Android ${d.serial}: ${d.model}, ${locked ? 'locked or asleep' : 'unlocked'}, builds: ${builds.join(', ') || 'none'}`,
    );
  }
  if (process.platform !== 'darwin') return;
  const { devices } = JSON.parse(simctl('list', 'devices', 'booted', '-j'));
  for (const s of Object.values(devices).flat()) {
    const builds = Object.keys(VARIANTS).filter(
      (v) => run('xcrun', ['simctl', 'get_app_container', s.udid, VARIANTS[v].id]).status === 0,
    );
    say(`iOS simulator ${s.name}, builds: ${builds.join(', ') || 'none'}`);
  }
};

const USAGE = `usage: node scripts/phone.mjs <command> [--app real|test|bench] [--device <name>] [--ios]
  list                        the devices, and the MomentLens builds on each
  open [<route>]              start the app, or open a route in it, such as catalog/album
  see                         the screen as text
  tap <testID or label>       tap it, then print the screen
  type <text>                 into the field in focus
  back | scroll [up|down]
  shot [<file>]               a picture
  log [--since 2m]            the app's log lines and any crash
  awake on|off                keep the phone on while USB powers it`;

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        app: { type: 'string', default: 'test' },
        device: { type: 'string' },
        ios: { type: 'boolean', default: false },
        since: { type: 'string', default: '2m' },
      },
    });
    const [verb, ...words] = positionals;
    const seconds = age(values.since) ?? stop('--since takes a time such as 90s or 5m');
    if (!Object.hasOwn(VARIANTS, values.app)) stop('--app is real, test or bench');
    if (verb === 'list') list();
    else if (!Object.hasOwn(onAndroid, verb ?? '')) {
      say(USAGE);
      process.exitCode = 2;
    } else if (values.ios) {
      if (!Object.hasOwn(onIos, verb))
        stop(
          `${verb} does not work on the simulator. Use the simulator tool, or a Maestro flow (e2e/README.md)`,
        );
      await onIos[verb](simulator(values.device), values.app, words, seconds);
    } else await onAndroid[verb](android(values.device), values.app, words, seconds);
  } catch (e) {
    if (!(e instanceof Stop) && !String(e.code).startsWith('ERR_PARSE_ARGS')) throw e;
    say(`STOPPED: ${e.message}`);
    process.exitCode = 1;
  }
}

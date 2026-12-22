#!/usr/bin/env node
// Captures every screen-catalog route in every state, role, and theme on Android or the iOS
// simulator, and flags tap targets smaller than 48dp (Android) or 44pt (iOS) (D-198, hb §15).
//
//   node e2e/capture.mjs --platform android [--serial <id>] [--screen events] [--theme light]
//   node e2e/capture.mjs --platform ios [--udid <id>] [--screen photo] [--state dnp-other]
//
// The app says when a screen has drawn, with a line in the phone's log that names the screen and
// the route in focus (apps/mobile/src/features/catalog/drawn.ts). A screen is saved only after its
// own line, and only once its picture has stopped changing. One that never says so, that opened
// another route, or that looks the same in two states is listed in the summary, and the run exits
// 1. Writes nothing into .capture/ until every requested screen finishes; an error or Ctrl-C
// deletes the staging folder before exiting.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';

import { parseUiDump } from '../bench/lib/ui.mjs';
import { startReader } from './android-reader.mjs';
import { changedShare } from './png.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const DEFAULT_ENTRIES_PATH = join(
  ROOT,
  'apps',
  'mobile',
  'src',
  'features',
  'catalog',
  'entries.ts',
);
const APP_SOURCE_DIR = join(ROOT, 'apps', 'mobile', 'src');
const DEFAULT_OUT_DIR = join(ROOT, '.capture');
const TEST_PACKAGE = 'me.momentlens.app.test';
const SCHEME = 'momentlens-test';

const ANDROID_MIN_DP = 48;
// The app's line for a screen that has drawn (DRAWN_MARK in features/catalog/drawn.ts).
const DRAWN_MARK = 'MLCATALOG';
// The catalog index (`momentlens-test://catalog`) and the empty view the catalog shows between a
// link arriving and its screen opening (apps/mobile/src/features/catalog/catalog-screen.tsx).
const CATALOG_INDEX_TITLE = 'Screen catalog';
const CATALOG_PENDING_ID = 'catalog-pending';
// After a stop, the development build opens Expo's launcher, which ignores app links. Expo's
// dev-client link loads the app from Metro through `adb reverse`, which takes far longer than
// opening a screen in a running app.
const METRO_PORT = 8081;
const METRO_URL = `http://localhost:${METRO_PORT}`;
const DEV_CLIENT_URL = `${SCHEME}://expo-development-client/?url=${encodeURIComponent(METRO_URL)}`;
const DEV_LAUNCHER_TEXT = 'DEVELOPMENT SERVERS';
const ANDROID_COLD_START_TIMEOUT_MS = 120_000;
// On a simulator that has just booted, simctl may refuse the first link, and the app may drop it
// while it loads its bundle. So the link is opened again every OPEN_TIMEOUT_MS, this many times.
const IOS_COLD_START_TRIES = 9;
// React Native's full-screen error overlay in a development build: a heading from LogBoxInspector
// and its two footer buttons. The catalog hides warning toasts, not this.
const RN_ERROR_HEADINGS = ['Render Error', 'Uncaught Error', 'Syntax Error', 'Console Error'];
const ANDROID_POLL_MS = 250;
// How long to wait for the app's line. A screen draws in about a second.
const OPEN_TIMEOUT_MS = 10_000;
// How long a picture may keep changing before the screen is reported as one that never held still.
const STILL_TIMEOUT_MS = 4_000;
// Between two pictures of a screen, at least. Anything that moves has moved by then.
const SHOT_GAP_MS = 200;
// A spinner, or a few of them, changes less of the screen than this. A photo fading in changes more.
const SPINNER_SHARE = 0.005;
const IOS_MIN_PT = 44;
const IOS_STATUS_BAR_MAX_Y = 60;

function sleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('Capture aborted'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Capture aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const markKey = ({ screen, state, role, theme }) => `${screen} ${state} ${role} ${theme}`;

// Reads the app's lines out of a running log. `expect` must be called before the link is opened,
// so that a fast screen's line is not missed. It resolves to the line's contents, or to null when
// the time runs out.
export function createMarkStream(stream) {
  const waiting = new Map();
  let rest = '';
  stream.setEncoding?.('utf8');
  stream.on('data', (chunk) => {
    const lines = `${rest}${chunk}`.split('\n');
    rest = lines.pop();
    for (const line of lines) {
      const at = line.indexOf(`${DRAWN_MARK} {`);
      if (at === -1) continue;
      let mark;
      try {
        mark = JSON.parse(line.slice(at + DRAWN_MARK.length + 1, line.lastIndexOf('}') + 1));
      } catch {
        continue;
      }
      waiting.get(markKey(mark))?.(mark);
    }
  });
  return {
    expect(item, { timeoutMs = OPEN_TIMEOUT_MS, signal } = {}) {
      const key = markKey(item);
      return new Promise((resolve) => {
        const finish = (mark) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', stop);
          waiting.delete(key);
          resolve(mark);
        };
        const stop = () => finish(null);
        const timer = setTimeout(stop, timeoutMs);
        signal?.addEventListener('abort', stop, { once: true });
        waiting.set(key, finish);
      });
    },
  };
}

// Why a line is no proof of the screen that was asked for, or null when it is.
export function wrongScreen(mark, item) {
  if (!mark) return `the app never said this screen had drawn (${OPEN_TIMEOUT_MS / 1000} s)`;
  if (item.route && mark.route !== item.route) return `the app opened ${mark.route} instead`;
  return null;
}

const sha1 = (bytes) => createHash('sha1').update(bytes).digest('hex');

function unwrap(node) {
  let current = node;
  while (
    current &&
    (ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isParenthesizedExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function evalStaticNode(node, env) {
  const n = unwrap(node);
  if (!n) return undefined;
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  if (n.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (n.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isIdentifier(n)) {
    if (env.has(n.text)) return env.get(n.text);
    return undefined;
  }
  if (ts.isArrayLiteralExpression(n)) {
    return n.elements.map((el) => evalStaticNode(el, env));
  }
  if (ts.isObjectLiteralExpression(n)) {
    const obj = {};
    for (const prop of n.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key =
        ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
      if (!key) continue;
      const val = evalStaticNode(prop.initializer, env);
      if (val !== undefined) obj[key] = val;
    }
    return obj;
  }
  return undefined;
}

// Parses apps/mobile/src/features/catalog/entries.ts directly via TypeScript's AST so capture.mjs
// and the app share one route list without importing React Native modules.
export function loadCatalogEntries(entriesPath = DEFAULT_ENTRIES_PATH) {
  const sourceText = readFileSync(entriesPath, 'utf8');
  const sf = ts.createSourceFile(entriesPath, sourceText, ts.ScriptTarget.Latest, true);
  const env = new Map();
  let rawEntries = null;

  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const name = decl.name.text;
      if (name === 'CATALOG_ENTRIES') {
        rawEntries = evalStaticNode(decl.initializer, env);
      } else {
        const val = evalStaticNode(decl.initializer, env);
        if (val !== undefined) env.set(name, val);
      }
    }
  }

  if (!Array.isArray(rawEntries)) {
    throw new Error(`Could not find CATALOG_ENTRIES array in ${entriesPath}`);
  }
  return rawEntries.map((entry) => {
    if (!entry?.screen || !Array.isArray(entry.states)) {
      throw new Error(`Malformed catalog entry in ${entriesPath}: ${JSON.stringify(entry)}`);
    }
    return {
      screen: entry.screen,
      // Where the link should end up, which for a few entries is another screen by design.
      route: entry.opens ?? entry.route ?? '',
      states: entry.states,
      roles: Array.isArray(entry.roles) ? entry.roles : undefined,
      sameLook: Array.isArray(entry.sameLook) ? entry.sameLook : [],
    };
  });
}

// Every light screen comes before the first dark one. A change of theme reaches the app late, so one
// change a run is safer than one a screen, and quicker.
export function expandTargets(
  entries,
  { screens, states, roles, themes = ['light', 'dark'] } = {},
) {
  const items = [];
  for (const theme of themes) {
    for (const entry of entries) {
      if (screens?.length && !screens.includes(entry.screen)) continue;
      for (const role of entry.roles ?? ['admin']) {
        if (roles?.length && !roles.includes(role)) continue;
        for (const state of entry.states) {
          if (states?.length && !states.includes(state)) continue;
          const query = new URLSearchParams({ state, role, theme });
          items.push({
            screen: entry.screen,
            route: entry.route,
            sameLook: entry.sameLook,
            state,
            role,
            theme,
            url: `${SCHEME}://catalog/${encodeURIComponent(entry.screen)}?${query}`,
          });
        }
      }
    }
  }
  return items;
}

const round1 = (n) => Math.round(n * 10) / 10;

// A React Native testID reaches the dump as a bare resource-id (`login.email`). Native views carry
// `<package>:id/<name>` or `android:id/<name>`, such as the parts inside a Material bottom-nav
// item, which only the item itself (clickable) responds to.
function isAppTestId(id) {
  return Boolean(id) && !id.includes(':id/');
}

export function auditAndroidTargets(xml, dpi) {
  if (!Number.isFinite(dpi) || dpi <= 0) {
    throw new Error(`Invalid Android display density: ${dpi}`);
  }
  const scale = dpi / 160;
  return parseUiDump(xml)
    .filter((node) => node.clickable || isAppTestId(node.id))
    .map((node) => {
      const [x1, y1, x2, y2] = node.bounds;
      const widthDp = round1((x2 - x1) / scale);
      const heightDp = round1((y2 - y1) / scale);
      return {
        id: node.id,
        label: node.desc || node.text,
        clickable: node.clickable,
        bounds: node.bounds,
        widthDp,
        heightDp,
        flagged: widthDp < ANDROID_MIN_DP || heightDp < ANDROID_MIN_DP,
      };
    });
}

// What an Android dump shows: Expo's launcher, React Native's error overlay, the catalog index, the
// catalog's empty waiting view, or a screen. The waiting view counts as waiting only while nothing
// else with a label or testID is drawn: a screen sliding in over it, or a sheet drawn above it,
// has its own.
export function classifyAndroidScreen(nodes) {
  const texts = new Set(nodes.map((n) => n.text).filter(Boolean));
  if (texts.has(DEV_LAUNCHER_TEXT)) return 'launcher';
  if (
    texts.has('Dismiss') &&
    texts.has('Minimize') &&
    RN_ERROR_HEADINGS.some((heading) => texts.has(heading))
  ) {
    return 'error';
  }
  if (nodes.some((n) => n.text === CATALOG_INDEX_TITLE || /^catalog\./.test(n.id))) {
    return 'index';
  }
  const pending = nodes.some((n) => n.id === CATALOG_PENDING_ID);
  if (pending) {
    const other = nodes.some(
      (n) => n.id !== CATALOG_PENDING_ID && (isAppTestId(n.id) || n.text || n.desc),
    );
    if (!other) return 'pending';
  }
  return 'screen';
}

function errorHeading(xml) {
  const nodes = parseUiDump(xml);
  const heading = RN_ERROR_HEADINGS.find((h) => nodes.some((n) => n.text === h));
  // The message is the first long text under the heading, such as "Maximum update depth exceeded".
  const message = nodes.find((n) => n.text.length > 20 && !RN_ERROR_HEADINGS.includes(n.text));
  return message ? `${heading}: ${message.text.slice(0, 120)}` : heading;
}

function drawsSomething(nodes) {
  return nodes.some((n) => isAppTestId(n.id) || n.text || n.desc);
}

function androidSignature(nodes) {
  return JSON.stringify(
    nodes.map((n) => [n.id, n.text, n.desc, n.clickable, n.enabled, n.selected, n.bounds]),
  );
}

// Polls the phone's accessibility tree until it shows `want`: 'app' for the app itself with anything
// drawn, 'screen' for a screen that holds still. For 'screen' it takes a screenshot after each read
// and returns the first one taken between two identical reads, so the saved picture and the
// audited tree are the same frame. Returns `landed: false` if the deadline passes first, and
// `settled: false` if the screen showed but never held still.
export async function waitForAndroidScreen({
  dump,
  screenshot,
  want,
  timeoutMs,
  pollMs = ANDROID_POLL_MS,
  signal,
  now = Date.now,
}) {
  const deadline = now() + timeoutMs;
  let prev = null;
  let last = null;
  while (true) {
    if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
    const xml = await dump();
    const nodes = parseUiDump(xml);
    const kind = classifyAndroidScreen(nodes);
    // The overlay stays until someone dismisses it, so waiting longer cannot help.
    if (kind === 'error') return { xml, kind, landed: false, settled: false };
    const matches = want === 'app' ? kind !== 'launcher' && drawsSomething(nodes) : kind === want;
    if (matches) {
      if (want !== 'screen') return { xml, kind, landed: true, settled: true };
      const signature = androidSignature(nodes);
      if (prev && prev.signature === signature) {
        return { xml, png: prev.png, kind, landed: true, settled: true };
      }
      prev = { signature, png: await screenshot() };
      last = { xml, png: prev.png, kind, matched: true };
    } else {
      prev = null;
      last = { xml, kind, matched: false };
    }
    if (now() >= deadline) {
      return { ...last, landed: last.matched, settled: false };
    }
    await sleep(pollMs, signal);
  }
}

function parseBoundsString(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.match(
    /^\[(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\]\[(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\]$/,
  );
  if (!m) return null;
  const [x1, y1, x2, y2] = m.slice(1).map(Number);
  if (x2 <= x1 || y2 <= y1) return null;
  return [x1, y1, x2, y2];
}

export function extractMcpHierarchy(rpcResult) {
  if (rpcResult?.error) {
    throw new Error(
      `maestro mcp error: ${rpcResult.error.message ?? JSON.stringify(rpcResult.error)}`,
    );
  }
  const content = rpcResult?.result?.content ?? [];
  if (rpcResult?.result?.isError) {
    const errText = content
      .map((item) => item?.text)
      .filter(Boolean)
      .join(' ')
      .trim();
    throw new Error(`maestro mcp inspect_screen failed: ${errText || 'unknown error'}`);
  }
  const textItems = content.filter(
    (item) => item?.type === 'text' && typeof item.text === 'string',
  );
  // The first inspect_screen call prepends a Viewer URL hint in content[0] and places the
  // hierarchy JSON in the following text entry, so pick the last JSON-like block.
  for (let i = textItems.length - 1; i >= 0; i--) {
    const raw = textItems[i].text.trim();
    if (!raw.startsWith('{')) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      (Array.isArray(parsed.elements) ||
        (parsed.attributes && typeof parsed.attributes === 'object'))
    ) {
      return parsed;
    }
  }
  const preview = textItems
    .map((item) => item.text)
    .join('\n')
    .slice(0, 200);
  throw new Error(`Could not parse JSON hierarchy from maestro mcp output: ${preview}`);
}

// The first parts of the testIDs in the app's source: "album" for `album.chip-all`. iOS gives its own
// symbols and bars ids too ("photo.stack", "wifi"), and those are nothing a person taps.
export function loadTestIdPrefixes(sourceDir = APP_SOURCE_DIR) {
  const prefixes = new Set();
  for (const file of readdirSync(sourceDir, { recursive: true })) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = readFileSync(join(sourceDir, file), 'utf8');
    for (const [, prefix] of source.matchAll(/test_?id(?:=\{?|:\s*|\s*=\s*)['"`]([\w-]+)/gi)) {
      prefixes.add(prefix);
    }
  }
  return prefixes;
}

export function auditIosTargets(hierarchy, prefixes = null) {
  const isOurs = (id) => Boolean(id) && (!prefixes || prefixes.has(id.split('.')[0]));
  const targets = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    const attrs = node.attributes ?? node;
    const id = attrs['resource-id'] ?? attrs.rid ?? '';
    const label = attrs.accessibilityText ?? attrs.a11y ?? attrs.text ?? attrs.txt ?? '';
    const clickable = attrs.clickable === true || attrs.clickable === 'true';
    const bounds = parseBoundsString(attrs.bounds ?? attrs.b);
    if (bounds && (clickable || isOurs(id)) && bounds[3] > IOS_STATUS_BAR_MAX_Y) {
      const [x1, y1, x2, y2] = bounds;
      const widthPt = round1(x2 - x1);
      const heightPt = round1(y2 - y1);
      targets.push({
        id,
        label,
        clickable,
        bounds,
        widthPt,
        heightPt,
        flagged: widthPt < IOS_MIN_PT || heightPt < IOS_MIN_PT,
      });
    }
    for (const child of node.children ?? node.c ?? []) walk(child);
  }
  if (Array.isArray(hierarchy?.elements)) {
    for (const el of hierarchy.elements) walk(el);
  } else {
    walk(hierarchy);
  }
  return targets;
}

export function iosHierarchySignature(hierarchy) {
  let hasContent = false;
  function normalize(node) {
    if (!node || typeof node !== 'object') return null;
    const attrs = node.attributes ?? node;
    const rawBounds = attrs.bounds ?? attrs.b ?? '';
    const bounds = parseBoundsString(rawBounds);
    // Ignore the iOS status bar so clock ticks and signal/battery changes never look unstable.
    if (bounds && bounds[3] <= IOS_STATUS_BAR_MAX_Y) return null;

    const id = attrs['resource-id'] ?? attrs.rid ?? '';
    const a11y = attrs.accessibilityText ?? attrs.a11y ?? '';
    const text = attrs.text ?? attrs.txt ?? '';
    const val = attrs.value ?? attrs.val ?? '';
    const clickable = attrs.clickable === true || attrs.clickable === 'true';
    const enabled = attrs.enabled !== false && attrs.enabled !== 'false';
    const focused = attrs.focused === true || attrs.focused === 'true';
    const selected = attrs.selected === true || attrs.selected === 'true';
    const checked = attrs.checked === true || attrs.checked === 'true';

    // Ignore the Expo dev-client gear overlay so a blank transition view never looks settled.
    const isDevOverlay = id === 'gearshape.fill' || a11y === 'gearshape.fill';
    if (
      !isDevOverlay &&
      bounds &&
      bounds[3] > IOS_STATUS_BAR_MAX_Y &&
      (Boolean(id) ||
        Boolean(text) ||
        Boolean(val) ||
        (Boolean(a11y) && a11y !== 'MomentLens Test'))
    ) {
      hasContent = true;
    }

    const children = (node.children ?? node.c ?? []).map(normalize).filter(Boolean);
    return {
      b: rawBounds,
      rid: id,
      a11y,
      txt: text,
      val,
      clickable,
      enabled,
      focused,
      selected,
      checked,
      c: children,
    };
  }

  const roots = Array.isArray(hierarchy?.elements)
    ? hierarchy.elements.map(normalize).filter(Boolean)
    : [normalize(hierarchy)].filter(Boolean);
  return { signature: JSON.stringify(roots), hasContent };
}

// Takes pictures until two in a row are the same, reading the tree between them, so the saved
// picture and the audited tree are the same frame. The tree is read on the app's own main thread, so
// a picture taken after it also shows everything the app had left to draw.
//
// Where only a small part keeps changing while the tree stays the same, that is a spinner or a text
// cursor, and is good too. That takes two equal trees on a screen whose state is "loading", and
// three on any other. `moving` tells the caller that this is how the screen was accepted.
export async function settleIos({
  shoot,
  inspect,
  loading = false,
  maxMs = STILL_TIMEOUT_MS,
  gapMs = SHOT_GAP_MS,
  changed = changedShare,
  signal,
  now = Date.now,
}) {
  const deadline = now() + maxMs;
  const enough = loading ? 2 : 3;
  let shot = shoot();
  let tree = null;
  let equalTrees = 0;
  while (true) {
    // The next picture starts as soon as the tree is read, while this one is still being saved.
    const reading = inspect();
    const next = Promise.all([reading, sleep(gapMs, signal)]).then(shoot);
    const [before, hierarchy, after] = await Promise.all([shot, reading, next]);
    if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
    const { signature, hasContent } = iosHierarchySignature(hierarchy);
    equalTrees = signature === tree ? equalTrees + 1 : 1;
    tree = signature;
    const share = changed(before, after);
    const settled = hasContent && (share === 0 || (equalTrees >= enough && share < SPINNER_SHARE));
    if (settled || now() >= deadline) {
      return { hierarchy, png: after, settled, moving: share > 0 };
    }
    shot = next;
  }
}

// `share` is how much of two captures' pictures differs. A spinner stops at another angle in each,
// so where both were still moving, a difference as small as a spinner does not count.
export function looksAlike(a, b, share) {
  return share === 0 || (Boolean(a.moving && b.moving) && share < SPINNER_SHARE);
}

// Two states of one screen that came out as the same picture. One of them is missing its fixture or
// was saved too early, unless its catalog entry says they look alike (`sameLook` in entries.ts).
// `looksLike` compares two pictures whose bytes differ.
export function findTwins(captures, items, looksLike = () => false) {
  const allowed = new Map(items.map((item) => [item.screen, item.sameLook ?? []]));
  const groups = [];
  for (const capture of captures) {
    if (capture.status === 'not-rendered' || !capture.hash) continue;
    const group = groups.find(
      ([first]) =>
        first.screen === capture.screen &&
        first.role === capture.role &&
        first.theme === capture.theme &&
        (first.hash === capture.hash || looksLike(first, capture)),
    );
    if (group) group.push(capture);
    else groups.push([capture]);
  }
  const twins = [];
  for (const group of groups) {
    const states = group.map((capture) => capture.state);
    if (states.length < 2) continue;
    if (allowed.get(group[0].screen)?.some((set) => states.every((s) => set.includes(s)))) continue;
    twins.push({ screen: group[0].screen, role: group[0].role, theme: group[0].theme, states });
  }
  return twins;
}

// Screens whose buttons are not the same in light and dark, or not in the same places. A theme only
// changes colours, so one of the two was saved before its header or keyboard had arrived.
// `buttonsOf` returns a capture's audited tap targets.
//
// A row that lies behind the tab bar does not count when only one of the two lists it: Android
// sometimes lays a tab's page out a little taller, and the row is hidden either way.
export function findShifted(captures, buttonsOf) {
  const overlap = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  const seen = (own, other) =>
    own.filter(
      (one) =>
        other.some(({ name }) => name === one.name) ||
        !own.some((two) => two !== one && overlap(one.bounds, two.bounds)),
    );
  const places = (capture) =>
    buttonsOf(capture)
      .map(({ id, label, bounds }) => ({ name: id || label, bounds }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.bounds[1] - b.bounds[1]);
  const shifted = [];
  for (const light of captures) {
    if (light.theme !== 'light' || light.status !== 'ok') continue;
    const { screen, state, role } = light;
    const dark = captures.find(
      (other) =>
        other.theme === 'dark' &&
        other.status === 'ok' &&
        other.screen === screen &&
        other.state === state &&
        other.role === role,
    );
    if (!dark) continue;
    const [inLight, inDark] = [places(light), places(dark)];
    const [one, two] = [seen(inLight, inDark), seen(inDark, inLight)];
    // A point either way is rounding.
    const same =
      one.length === two.length &&
      one.every(
        ({ name, bounds }, i) =>
          name === two[i].name && bounds.every((v, k) => Math.abs(v - two[i].bounds[k]) <= 1),
      );
    if (!same) shifted.push({ screen, state, role });
  }
  return shifted;
}

function formatSummaryMarkdown({ platform, runName, captures, flagged, twins, shifted }) {
  const notRendered = captures.filter((c) => c.status === 'not-rendered');
  const unsettled = captures.filter((c) => c.status === 'unsettled');
  const lines = [
    `# Screen catalog capture (${platform})`,
    '',
    `- Run: \`${runName}\``,
    `- Screens captured: ${captures.length - notRendered.length} of ${captures.length}`,
    `- Tap targets under ${platform === 'android' ? '48dp' : '44pt'}: ${flagged.length}`,
    '',
  ];
  if (notRendered.length) {
    lines.push('## Screens that did not open', '');
    lines.push(
      'Each screenshot shows what the phone showed instead. Their tap targets are not audited.',
    );
    lines.push('');
    for (const c of notRendered) lines.push(`- ${c.png}: ${c.detail}`);
    lines.push('');
  }
  if (unsettled.length) {
    lines.push('## Screens that opened but never held still', '');
    lines.push('Check these screenshots by eye; the tree kept changing until the deadline.');
    lines.push('');
    for (const c of unsettled) lines.push(`- ${c.png}`);
    lines.push('');
  }
  if (twins.length) {
    lines.push('## States that look the same', '');
    lines.push('One of each is missing its fixture, or was saved before it had drawn.', '');
    for (const { screen, role, theme, states } of twins) {
      lines.push(`- ${screen}, ${role}, ${theme}: ${states.join(' and ')}`);
    }
    lines.push('');
  }
  if (shifted.length) {
    lines.push('## Buttons that moved between light and dark', '');
    lines.push('One of the two was saved before its header or keyboard had arrived.', '');
    for (const { screen, state, role } of shifted) lines.push(`- ${screen}, ${state}, ${role}`);
    lines.push('');
  }
  if (notRendered.length || unsettled.length || twins.length || shifted.length) {
    lines.push('## Tap targets', '');
  }
  if (flagged.length === 0) {
    lines.push('No tap-target size issues flagged.');
  } else {
    lines.push('| Screen | State | Role | Theme | Target | Size |');
    lines.push('|---|---|---|---|---|---|');
    for (const item of flagged) {
      const target = item.id || item.label || '(unnamed)';
      const size =
        platform === 'android'
          ? `${item.widthDp}x${item.heightDp}dp`
          : `${item.widthPt}x${item.heightPt}pt`;
      lines.push(
        `| ${item.screen} | ${item.state} | ${item.role} | ${item.theme} | ${target} | ${size} |`,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

// The most screens a run captures a second time.
const MOST_AGAIN = 20;

// Writes screenshots and tap-target audits into a staging folder and renames it into `outDir` only
// when every target completes. Any throw or abort removes the staging folder so an interrupted
// capture never leaves a partial folder behind.
export async function runCapture({ platform, outDir, runName, items, driver, signal, onProgress }) {
  if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
  if (!items.length) throw new Error('No catalog targets matched the requested filters.');

  const finalDir = join(outDir, runName);
  if (existsSync(finalDir)) {
    throw new Error(`Output folder already exists: ${finalDir}`);
  }
  mkdirSync(outDir, { recursive: true });
  const tmpDir = join(outDir, `.tmp-${runName}-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });

  const captures = [];
  // Pictures still on their way from the phone. Three at most, so a slow phone is not asked for more
  // than its memory holds.
  const saving = [];

  const file = ({ png }) => readFileSync(join(tmpDir, png));
  const buttons = ({ png }) => readFileSync(join(tmpDir, png.replace(/png$/, 'targets.json')));

  async function save(i, again) {
    const item = items[i];
    if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
    const screenDir = join(tmpDir, item.screen);
    mkdirSync(screenDir, { recursive: true });
    const stem = `${item.state}-${item.role}-${item.theme}`;
    const pngPath = join(screenDir, `${stem}.png`);
    const targetsPath = join(screenDir, `${stem}.targets.json`);

    const startedAt = Date.now();
    const result = await driver.capture(item, { pngPath, signal });
    const elapsedMs = Date.now() - startedAt;
    if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');

    const targets = result?.targets ?? [];
    writeFileSync(targetsPath, `${JSON.stringify(targets, null, 2)}\n`);

    const flaggedCount = targets.filter((t) => t.flagged).length;
    const status = result?.status ?? 'ok';
    const capture = {
      screen: item.screen,
      state: item.state,
      role: item.role,
      theme: item.theme,
      png: `${item.screen}/${stem}.png`,
      status,
      ...(result?.detail ? { detail: result.detail } : {}),
      ...(result?.moving ? { moving: true } : {}),
      ...(again ? { again: true } : {}),
      targetCount: targets.length,
      flaggedCount,
    };
    captures[i] = capture;
    const written = Promise.resolve(result?.picture).then((picture) => {
      if (!picture?.png) throw new Error(`Driver took no screenshot for ${pngPath}`);
      writeFileSync(pngPath, picture.png);
      capture.hash = picture.hash ?? sha1(picture.png);
    });
    // Reported when it is awaited below, not as an unhandled rejection before that.
    written.catch(() => {});
    saving.push(written);
    if (saving.length >= 3) await saving.shift();
    onProgress?.({
      index: i + 1,
      total: items.length,
      item,
      elapsedMs,
      status,
      again,
      targetCount: targets.length,
      flaggedCount,
    });
  }

  // Compares the saved pictures with each other.
  async function check() {
    await Promise.all(saving);
    // Reading two pictures takes a sixth of a second, so only when the same buttons sit in the same
    // places.
    const twins = findTwins(
      captures,
      items,
      (a, b) => buttons(a).equals(buttons(b)) && looksAlike(a, b, changedShare(file(a), file(b))),
    );
    return { twins, shifted: findShifted(captures, (capture) => JSON.parse(buttons(capture))) };
  }

  try {
    for (let i = 0; i < items.length; i++) await save(i, false);
    let { twins, shifted } = await check();

    // A Mac or a phone that stops drawing for a moment can leave a blank or half-drawn picture. So
    // what looks wrong is captured once more, and only what looks wrong twice is reported. Many of
    // them at once is no slow moment.
    const doubtful = captures.flatMap((capture, i) => {
      const same = (other) => other.screen === capture.screen && other.role === capture.role;
      const wrong =
        capture.status === 'unsettled' ||
        shifted.some((one) => same(one) && one.state === capture.state) ||
        twins.some(
          (one) => same(one) && one.theme === capture.theme && one.states.includes(capture.state),
        );
      return wrong ? [i] : [];
    });
    if (doubtful.length > 0 && doubtful.length <= MOST_AGAIN) {
      for (const i of doubtful) await save(i, true);
      ({ twins, shifted } = await check());
    }

    const flagged = captures.flatMap((capture) => {
      const { screen, state, role, theme } = capture;
      return JSON.parse(buttons(capture))
        .filter((target) => target.flagged)
        .map((target) => ({ screen, state, role, theme, ...target }));
    });
    const summary = {
      platform,
      runName,
      capturedAt: new Date().toISOString(),
      count: captures.length,
      notRenderedCount: captures.filter((c) => c.status === 'not-rendered').length,
      flaggedCount: flagged.length,
      twins,
      shifted,
      flagged,
      captures,
    };
    writeFileSync(join(tmpDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    writeFileSync(
      join(tmpDir, 'summary.md'),
      formatSummaryMarkdown({ platform, runName, captures, flagged, twins, shifted }),
    );

    if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
    renameSync(tmpDir, finalDir);
    return {
      outDir: finalDir,
      count: captures.length,
      flaggedCount: flagged.length,
      notRenderedCount: summary.notRenderedCount,
      twinCount: twins.length,
      shiftedCount: shifted.length,
      summary,
    };
  } finally {
    try {
      await driver.close?.();
    } catch {
      // Driver shutdown errors must not mask the capture outcome or skip staging cleanup.
    }
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

function execText(cmd, cmdArgs, encoding = 'utf8') {
  const r = spawnSync(cmd, cmdArgs, { encoding, maxBuffer: 64e6 });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const err = encoding === 'utf8' ? r.stderr || r.stdout : r.stderr?.toString('utf8');
    throw new Error(`${cmd} ${cmdArgs.slice(0, 4).join(' ')} failed: ${(err ?? '').trim()}`);
  }
  return r.stdout;
}

function execFileAsync(cmd, cmdArgs, { encoding = 'utf8', maxBuffer = 64e6, signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, cmdArgs, { encoding, maxBuffer, signal }, (error, stdout, stderr) => {
      if (error) {
        if (signal?.aborted) {
          reject(signal.reason ?? error);
          return;
        }
        const err =
          typeof stderr === 'string'
            ? stderr || stdout
            : (stderr?.toString('utf8') ?? error.message);
        reject(new Error(`${cmd} ${cmdArgs.slice(0, 4).join(' ')} failed: ${(err ?? '').trim()}`));
        return;
      }
      resolve(stdout);
    });
  });
}

const ANIMATION_SETTINGS = [
  'window_animation_scale',
  'transition_animation_scale',
  'animator_duration_scale',
];

// Turns the phone's animations off, and returns how to put its own settings back. The settings are
// also kept in a file until then, so a run that was killed is undone by the next one.
export function pauseAnimations(adb, keepFile) {
  let own = null;
  try {
    own = JSON.parse(readFileSync(keepFile, 'utf8'));
  } catch {
    // No run was killed on this phone.
  }
  own ??= Object.fromEntries(
    ANIMATION_SETTINGS.map((name) => [
      name,
      adb('shell', 'settings', 'get', 'global', name).trim(),
    ]),
  );
  mkdirSync(dirname(keepFile), { recursive: true });
  writeFileSync(keepFile, JSON.stringify(own));
  for (const name of ANIMATION_SETTINGS) adb('shell', 'settings', 'put', 'global', name, '0');
  return () => {
    for (const [name, value] of Object.entries(own)) {
      // A setting nobody ever changed reads as "null", and is put back by deleting it.
      if (value === 'null') adb('shell', 'settings', 'delete', 'global', name);
      else adb('shell', 'settings', 'put', 'global', name, value);
    }
    rmSync(keepFile, { force: true });
  };
}

// A locked or sleeping phone draws no app, so every screen would use up its two tries.
export function screenIsLocked(windowPolicy) {
  return /^\s*showing=true|interactiveState=INTERACTIVE_STATE_SLEEP/m.test(windowPolicy);
}

// Opens each screen by its own link and waits for the app to say it has drawn, never a fixed sleep.
// A fixed sleep let links pile up while the app was slow: S-38's first Android run saved 174 of 318
// screens blank and many others as the screen before. Here one link is in flight at a time.
//
// The picture and the tree come from a small program that stays open on the phone
// (android-reader.mjs). When it does not start or stops answering, the script says so and reads the
// phone with `uiautomator dump` and `screencap`, which are about ten times slower.
export function createAndroidDriver({
  serial,
  adbRun = (args, encoding) => execText('adb', args, encoding),
  timeouts = { coldStart: ANDROID_COLD_START_TIMEOUT_MS, open: OPEN_TIMEOUT_MS },
  pollMs = ANDROID_POLL_MS,
  metroStatus = async () => {
    const res = await fetch(`${METRO_URL}/status`, { signal: AbortSignal.timeout(3_000) });
    return res.text();
  },
  openLog = (args) =>
    spawn('adb', [...args, 'logcat', '-v', 'raw', '-T', '1', '-s', 'ReactNativeJS:V'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  openReader = startReader,
  keepFile = join(HERE, '.state', `animations-${(serial ?? 'phone').replace(/\W/g, '_')}.json`),
  say = (line) => console.error(line),
}) {
  const adbArgs = serial ? ['-s', serial] : [];
  const adb = (...a) => adbRun([...adbArgs, ...a], 'utf8');
  const installed = adb('shell', 'pm', 'path', TEST_PACKAGE).trim();
  if (!installed) {
    throw new Error(
      `${TEST_PACKAGE} is not installed on the Android device. Build it with pnpm --filter mobile android:test.`,
    );
  }
  if (screenIsLocked(adb('shell', 'dumpsys', 'window', 'policy'))) {
    throw new Error('The phone is locked. Unlock it, then run this again.');
  }
  const densityOut = adb('shell', 'wm', 'density');
  const overrideMatch = densityOut.match(/Override density:\s*(\d+)/);
  const physicalMatch = densityOut.match(/Physical density:\s*(\d+)/);
  const dpi = Number(overrideMatch?.[1] ?? physicalMatch?.[1]);
  if (!Number.isFinite(dpi) || dpi <= 0) {
    throw new Error(`Could not read Android display density from: ${densityOut.trim()}`);
  }

  // `adb shell` concatenates arguments for /system/bin/sh, so quote the URL to protect `&`.
  const openUrl = (url) =>
    adb(
      'shell',
      'am',
      'start',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      `'${url.replace(/'/g, "'\\''")}'`,
      TEST_PACKAGE,
    );
  const dump = async () => adb('exec-out', 'uiautomator', 'dump', '/dev/tty');
  const screenshot = async () => adbRun([...adbArgs, 'exec-out', 'screencap', '-p'], null);

  let log = null;
  let marks = null;
  let reader = null;
  let resumeAnimations = null;
  // A stop clears any link a previous run left queued. The app then loads its bundle from Metro.
  let coldStart = true;

  async function restartApp(signal) {
    const status = await metroStatus().catch((err) => err.message);
    if (!String(status).includes('packager-status:running')) {
      throw new Error(
        `Metro is not answering at ${METRO_URL} (${status}). Start it with: pnpm --filter mobile start`,
      );
    }
    // React Native reads the animation settings when the app starts, so they come first.
    resumeAnimations ??= pauseAnimations(adb, keepFile);
    adb('shell', 'am', 'force-stop', TEST_PACKAGE);
    adb('reverse', `tcp:${METRO_PORT}`, `tcp:${METRO_PORT}`);
    openUrl(DEV_CLIENT_URL);
    return waitForAndroidScreen({
      dump,
      screenshot,
      want: 'app',
      timeoutMs: timeouts.coldStart,
      pollMs,
      signal,
    });
  }

  // `uiautomator dump` and the reader cannot both be connected to the phone, so the reader starts
  // after the app has loaded and stops before the dump is used again.
  async function start(signal) {
    reader?.close();
    reader = null;
    const loaded = await restartApp(signal);
    if (!loaded.landed) return loaded;
    if (!log) {
      log = openLog(adbArgs);
      marks = createMarkStream(log.stdout);
    }
    try {
      reader = await openReader({ adbArgs, adb });
    } catch (error) {
      say(`Reading the phone with uiautomator, which is slower: ${error.message}`);
    }
    return loaded;
  }

  async function read(signal) {
    if (reader) {
      try {
        const first = await reader.snapshot({ stillMs: STILL_TIMEOUT_MS });
        if (first.still) return { ...first, settled: true };
        // A spinner or a text cursor keeps the picture moving. The screen itself holds still when
        // its tree reads the same twice.
        const second = await reader.snapshot({ stillMs: 0 });
        const signature = ({ xml }) => androidSignature(parseUiDump(xml));
        return { ...second, settled: signature(first) === signature(second) };
      } catch (error) {
        say(`Reading the phone with uiautomator from here on: ${error.message}`);
        reader.close();
        reader = null;
      }
    }
    const shown = await waitForAndroidScreen({
      dump,
      screenshot,
      want: 'screen',
      timeoutMs: timeouts.open,
      pollMs,
      signal,
    });
    return { ...shown, picture: { png: shown.png ?? (await screenshot()) } };
  }

  async function whatIsThere() {
    reader?.close();
    reader = null;
    const xml = await dump();
    return { kind: classifyAndroidScreen(parseUiDump(xml)), xml };
  }

  return {
    async capture(item, { signal } = {}) {
      let failure = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        // The second attempt restarts the app, which clears a JS thread that stopped drawing.
        if (attempt > 1) coldStart = true;
        if (coldStart) {
          coldStart = false;
          const loaded = await start(signal);
          if (!loaded.landed) {
            failure = {
              picture: { png: await screenshot() },
              detail:
                loaded.kind === 'error'
                  ? `React Native's error overlay covered the app (${errorHeading(loaded.xml)})`
                  : `the app stayed on Expo's launcher instead of loading from ${METRO_URL}`,
            };
            continue;
          }
        }
        const drawn = marks.expect(item, { timeoutMs: timeouts.open, signal });
        openUrl(item.url);
        const wrong = wrongScreen(await drawn, item);
        if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
        if (!wrong) {
          const { xml, settled, picture } = await read(signal);
          return {
            picture,
            targets: auditAndroidTargets(xml, dpi),
            status: settled ? 'ok' : 'unsettled',
          };
        }
        const { kind, xml } = await whatIsThere();
        failure = {
          picture: { png: await screenshot() },
          detail:
            kind === 'error' ? `React Native's error overlay opened (${errorHeading(xml)})` : wrong,
        };
      }
      return { ...failure, targets: [], status: 'not-rendered' };
    },
    async close() {
      reader?.close();
      log?.kill();
      resumeAnimations?.();
      resumeAnimations = null;
    },
  };
}

function resolveIosUdid(requestedUdid) {
  if (requestedUdid) return requestedUdid;
  const list = JSON.parse(execText('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']));
  const devices = Object.values(list.devices).flat();
  if (!devices.length) {
    throw new Error('No iOS simulator is booted. Boot one or pass --udid.');
  }
  return devices[0].udid;
}

function createMaestroMcpClient() {
  const proc = spawn('maestro', ['mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let stderrTail = '';
  let exited = false;
  let closing = false;
  let nextId = 1;
  const pending = new Map();

  const rejectAll = (err) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg?.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-4096);
  });

  proc.on('error', (err) => {
    exited = true;
    rejectAll(new Error(`maestro mcp process error: ${err.message}`));
  });

  proc.on('exit', (code, sig) => {
    exited = true;
    const detail = stderrTail.trim();
    const reason = sig ? `signal ${sig}` : `code ${code}`;
    rejectAll(new Error(`maestro mcp exited (${reason})${detail ? `: ${detail}` : ''}`));
  });

  function request(method, params, timeoutMs = 30_000) {
    if (exited) {
      return Promise.reject(new Error('maestro mcp process has already exited'));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`maestro mcp ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  return {
    async init() {
      await request(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'momentlens-capture', version: '1.0' },
        },
        30_000,
      );
      if (!exited) {
        proc.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
        );
      }
    },
    async inspectScreen(udid, { timeoutMs = 20_000 } = {}) {
      const res = await request(
        'tools/call',
        { name: 'inspect_screen', arguments: { device_id: udid } },
        timeoutMs,
      );
      return extractMcpHierarchy(res);
    },
    async close() {
      if (closing || exited) return;
      closing = true;
      try {
        proc.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      await new Promise((resolve) => {
        if (exited) {
          resolve();
          return;
        }
        const forceKill = setTimeout(() => {
          if (!exited) proc.kill('SIGKILL');
          resolve();
        }, 2000);
        forceKill.unref();
        proc.once('exit', () => {
          clearTimeout(forceKill);
          resolve();
        });
        proc.kill('SIGTERM');
      });
    },
  };
}

function createIosDriver({ udid: requestedUdid }) {
  const udid = resolveIosUdid(requestedUdid);
  execText('xcrun', ['simctl', 'get_app_container', udid, TEST_PACKAGE]);
  const prefixes = loadTestIdPrefixes();
  let client = null;
  let warmed = false;
  let log = null;
  let marks = null;

  // The simulator's log prints one line of its own once it is listening. The clock stands still, so
  // that two pictures of one screen are the same bytes.
  async function start(item, signal) {
    execText('xcrun', [
      ...['simctl', 'status_bar', udid, 'override', '--time', '9:41'],
      ...['--batteryState', 'charged', '--batteryLevel', '100', '--wifiBars', '3'],
      ...['--cellularMode', 'active', '--cellularBars', '4'],
    ]);
    log = spawn(
      'xcrun',
      [
        ...['simctl', 'spawn', udid, 'log', 'stream', '--style', 'compact', '--level', 'debug'],
        ...['--predicate', `eventMessage CONTAINS "${DRAWN_MARK} {"`],
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    marks = createMarkStream(log.stdout);
    await new Promise((resolve) => {
      log.stdout.once('data', resolve);
      setTimeout(resolve, 5_000).unref();
    });
    // The app's first start, then Maestro's, which takes about half a minute. Neither is on a
    // screen's time, and one after the other, since a Mac that has just booted a simulator is slow.
    let up = null;
    let refused = null;
    for (let i = 0; i < IOS_COLD_START_TRIES && !up; i++) {
      const drawn = marks.expect(item, { signal });
      await execFileAsync('xcrun', ['simctl', 'openurl', udid, item.url], { signal }).catch(
        (error) => (refused = error),
      );
      up = await drawn;
      if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
    }
    if (!up) {
      throw new Error(
        `The app opened no screen on ${IOS_COLD_START_TRIES} tries. Is Metro running? Start it with: pnpm --filter mobile start${refused ? `\n${refused.message}` : ''}`,
      );
    }
    await getHierarchy(signal);
  }

  async function ensureClient() {
    if (!client) {
      const next = createMaestroMcpClient();
      try {
        await next.init();
      } catch (err) {
        await next.close();
        throw err;
      }
      client = next;
    }
    return client;
  }

  async function getHierarchy(signal) {
    const wasWarmed = warmed;
    try {
      const mcp = await ensureClient();
      const hierarchy = await mcp.inspectScreen(udid, {
        timeoutMs: wasWarmed ? 20_000 : 60_000,
      });
      warmed = true;
      return hierarchy;
    } catch (err) {
      if (signal?.aborted) throw err;
      // Maestro gets one clean restart. Its first call can time out just after a simulator boots, and
      // a later one can fail in the middle of a run.
      const broken = client;
      client = null;
      warmed = false;
      await broken?.close();
      const fresh = await ensureClient();
      const hierarchy = await fresh.inspectScreen(udid, { timeoutMs: 60_000 });
      warmed = true;
      return hierarchy;
    }
  }

  return {
    async capture(item, { pngPath, signal }) {
      if (!log) await start(item, signal);
      // Two pictures are on their way at once, so each has its own file. The mask cuts the screen's
      // round corners out. Without one, simctl first waits for the Dynamic Island to hide, which
      // takes half a second a picture and shows up in the other one.
      let shots = 0;
      const shoot = async () => {
        const file = `${pngPath}.${++shots}.tmp`;
        await execFileAsync('xcrun', ['simctl', 'io', udid, 'screenshot', '--mask=alpha', file], {
          signal,
        });
        const png = readFileSync(file);
        rmSync(file);
        return png;
      };
      let wrong = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const drawn = marks.expect(item, { signal });
        await execFileAsync('xcrun', ['simctl', 'openurl', udid, item.url], { signal });
        wrong = wrongScreen(await drawn, item);
        if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
        if (wrong) continue;
        const { hierarchy, png, settled, moving } = await settleIos({
          shoot,
          inspect: () => getHierarchy(signal),
          loading: item.state === 'loading',
          signal,
        });
        return {
          picture: { png },
          targets: auditIosTargets(hierarchy, prefixes),
          status: settled ? 'ok' : 'unsettled',
          moving,
        };
      }
      return {
        picture: { png: await shoot() },
        targets: [],
        status: 'not-rendered',
        detail: wrong,
      };
    },
    async close() {
      const active = client;
      client = null;
      warmed = false;
      if (log) {
        log.kill();
        execText('xcrun', ['simctl', 'status_bar', udid, 'clear']);
      }
      await active?.close();
    },
  };
}

function defaultRunName(platform) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${platform}-${stamp}`;
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      platform: { type: 'string' },
      out: { type: 'string' },
      screen: { type: 'string', multiple: true },
      state: { type: 'string', multiple: true },
      role: { type: 'string', multiple: true },
      theme: { type: 'string', default: 'both' },
      serial: { type: 'string' },
      udid: { type: 'string' },
    },
  });

  if (args.platform !== 'android' && args.platform !== 'ios') {
    throw new Error('Pass --platform android or --platform ios.');
  }
  const themes =
    args.theme === 'both'
      ? ['light', 'dark']
      : args.theme === 'light' || args.theme === 'dark'
        ? [args.theme]
        : (() => {
            throw new Error('--theme must be light, dark, or both.');
          })();

  // Checked before the first screen. A path here used to fail at the last step and lose the run.
  const runName = args.out ?? defaultRunName(args.platform);
  if (!/^[\w][\w.-]*$/.test(runName)) {
    throw new Error(`--out is a folder name inside .capture/, not a path: ${runName}`);
  }

  const entries = loadCatalogEntries();
  const items = expandTargets(entries, {
    screens: args.screen,
    states: args.state,
    roles: args.role,
    themes,
  });

  const controller = new AbortController();
  const abort = (sig) => controller.abort(new Error(`Interrupted by ${sig}`));
  process.on('SIGINT', () => abort('SIGINT'));
  process.on('SIGTERM', () => abort('SIGTERM'));

  const driver =
    args.platform === 'android'
      ? createAndroidDriver({ serial: args.serial })
      : createIosDriver({ udid: args.udid });

  const startedAt = Date.now();
  const formatEta = (seconds) => {
    if (seconds < 60) return `${seconds}s`;
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}m${String(secs).padStart(2, '0')}s`;
  };
  const result = await runCapture({
    platform: args.platform,
    outDir: DEFAULT_OUT_DIR,
    runName,
    items,
    driver,
    signal: controller.signal,
    onProgress: ({ index, total, item, elapsedMs, status, again, targetCount, flaggedCount }) => {
      const avgMs = (Date.now() - startedAt) / index;
      const etaSec = Math.max(0, Math.round(((total - index) * avgMs) / 1000));
      const sec = (elapsedMs / 1000).toFixed(1);
      const note = status === 'ok' ? '' : `${status.toUpperCase()}, `;
      process.stderr.write(
        `[${again ? 'again' : `${index}/${total}`}] ${item.screen} ${item.state}/${item.role}/${item.theme} (${note}${sec}s, ${targetCount} targets, ${flaggedCount} flagged${again ? '' : `, ETA ${formatEta(etaSec)}`})\n`,
      );
    },
  });
  console.log(
    `Captured ${result.count - result.notRenderedCount} of ${result.count} screens to ${result.outDir} (${result.flaggedCount} tap-target warnings).`,
  );
  if (result.notRenderedCount > 0) {
    console.error(`${result.notRenderedCount} screens did not open; see summary.md.`);
    process.exitCode = 1;
  }
  if (result.twinCount > 0) {
    console.error(`${result.twinCount} screens look the same in two states; see summary.md.`);
    process.exitCode = 1;
  }
  if (result.shiftedCount > 0) {
    console.error(`${result.shiftedCount} screens differ in light and dark; see summary.md.`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
  });
}

#!/usr/bin/env node
// Captures every screen-catalog route in every state, role, and theme on Android or the iOS
// simulator, and flags tap targets smaller than 48dp (Android) or 44pt (iOS) (D-198, hb §15).
//
//   node e2e/capture.mjs --platform android [--serial <id>] [--screen events] [--theme light]
//   node e2e/capture.mjs --platform ios [--udid <id>] [--screen photo] [--state dnp-other]
//
// Writes nothing into .capture/ until every requested screen finishes; an error or Ctrl-C deletes
// the staging folder before exiting.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';

import { parseUiDump } from '../bench/lib/ui.mjs';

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
const DEFAULT_OUT_DIR = join(ROOT, '.capture');
const TEST_PACKAGE = 'me.momentlens.app.test';
const SCHEME = 'momentlens-test';

const ANDROID_MIN_DP = 48;
const IOS_MIN_PT = 44;
const IOS_STATUS_BAR_MAX_Y = 60;
const IOS_SETTLE_FLOOR_MS = 550;
const IOS_SETTLE_POLL_MS = 50;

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
      route: entry.route ?? '',
      states: entry.states,
      roles: Array.isArray(entry.roles) ? entry.roles : undefined,
    };
  });
}

export function expandTargets(
  entries,
  { screens, states, roles, themes = ['light', 'dark'] } = {},
) {
  const items = [];
  for (const entry of entries) {
    if (screens?.length && !screens.includes(entry.screen)) continue;
    const entryRoles = entry.roles ?? ['admin'];
    for (const role of entryRoles) {
      if (roles?.length && !roles.includes(role)) continue;
      for (const state of entry.states) {
        if (states?.length && !states.includes(state)) continue;
        for (const theme of themes) {
          const url = `${SCHEME}://catalog/${encodeURIComponent(entry.screen)}?state=${encodeURIComponent(state)}&role=${encodeURIComponent(role)}&theme=${encodeURIComponent(theme)}`;
          items.push({ screen: entry.screen, state, role, theme, url });
        }
      }
    }
  }
  return items;
}

const round1 = (n) => Math.round(n * 10) / 10;

export function auditAndroidTargets(xml, dpi) {
  if (!Number.isFinite(dpi) || dpi <= 0) {
    throw new Error(`Invalid Android display density: ${dpi}`);
  }
  const scale = dpi / 160;
  return parseUiDump(xml)
    .filter((node) => node.clickable || Boolean(node.id))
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

export function auditIosTargets(hierarchy) {
  const targets = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    const attrs = node.attributes ?? node;
    const id = attrs['resource-id'] ?? attrs.rid ?? '';
    const label = attrs.accessibilityText ?? attrs.a11y ?? attrs.text ?? attrs.txt ?? '';
    const clickable = attrs.clickable === true || attrs.clickable === 'true';
    const bounds = parseBoundsString(attrs.bounds ?? attrs.b);
    if (bounds && (clickable || Boolean(id))) {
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

export async function waitForStableIosHierarchy({
  inspect,
  settleMs,
  floorMs = IOS_SETTLE_FLOOR_MS,
  pollIntervalMs = IOS_SETTLE_POLL_MS,
  signal,
}) {
  if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
  if (settleMs === 0) return inspect();

  const minWait = Math.min(settleMs, floorMs);
  const deadline = Date.now() + Math.max(settleMs, minWait);
  await sleep(minWait, signal);

  let prevSignature = null;
  while (true) {
    if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
    const hierarchy = await inspect();
    const { signature, hasContent } = iosHierarchySignature(hierarchy);
    if (hasContent && prevSignature !== null && signature === prevSignature) {
      return hierarchy;
    }
    prevSignature = signature;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return hierarchy;
    await sleep(Math.min(pollIntervalMs, remaining), signal);
  }
}

function formatSummaryMarkdown({ platform, runName, captures, flagged }) {
  const lines = [
    `# Screen catalog capture (${platform})`,
    '',
    `- Run: \`${runName}\``,
    `- Screens captured: ${captures.length}`,
    `- Tap targets under ${platform === 'android' ? '48dp' : '44pt'}: ${flagged.length}`,
    '',
  ];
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
  const flagged = [];

  try {
    for (let i = 0; i < items.length; i++) {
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

      if (result?.png) writeFileSync(pngPath, result.png);
      if (!existsSync(pngPath)) {
        throw new Error(`Driver wrote no screenshot at ${pngPath}`);
      }
      const targets = result?.targets ?? [];
      writeFileSync(targetsPath, `${JSON.stringify(targets, null, 2)}\n`);

      const itemFlagged = targets.filter((t) => t.flagged);
      for (const f of itemFlagged) {
        flagged.push({
          screen: item.screen,
          state: item.state,
          role: item.role,
          theme: item.theme,
          ...f,
        });
      }
      captures.push({
        screen: item.screen,
        state: item.state,
        role: item.role,
        theme: item.theme,
        png: `${item.screen}/${stem}.png`,
        targetCount: targets.length,
        flaggedCount: itemFlagged.length,
      });
      onProgress?.({
        index: i + 1,
        total: items.length,
        item,
        elapsedMs,
        targetCount: targets.length,
        flaggedCount: itemFlagged.length,
      });
    }

    const summary = {
      platform,
      runName,
      capturedAt: new Date().toISOString(),
      count: captures.length,
      flaggedCount: flagged.length,
      flagged,
      captures,
    };
    writeFileSync(join(tmpDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    writeFileSync(
      join(tmpDir, 'summary.md'),
      formatSummaryMarkdown({ platform, runName, captures, flagged }),
    );

    if (signal?.aborted) throw signal.reason ?? new Error('Capture aborted');
    renameSync(tmpDir, finalDir);
    return { outDir: finalDir, count: captures.length, flaggedCount: flagged.length, summary };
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

function createAndroidDriver({ serial, settleMs }) {
  const adbArgs = serial ? ['-s', serial] : [];
  const adb = (...a) => execText('adb', [...adbArgs, ...a], 'utf8');
  const installed = adb('shell', 'pm', 'path', TEST_PACKAGE).trim();
  if (!installed) {
    throw new Error(
      `${TEST_PACKAGE} is not installed on the Android device. Build it with pnpm --filter mobile android:test.`,
    );
  }
  const densityOut = adb('shell', 'wm', 'density');
  const overrideMatch = densityOut.match(/Override density:\s*(\d+)/);
  const physicalMatch = densityOut.match(/Physical density:\s*(\d+)/);
  const dpi = Number(overrideMatch?.[1] ?? physicalMatch?.[1]);
  if (!Number.isFinite(dpi) || dpi <= 0) {
    throw new Error(`Could not read Android display density from: ${densityOut.trim()}`);
  }

  return {
    async capture(item, { signal } = {}) {
      // `adb shell` concatenates arguments for /system/bin/sh, so quote the URL to protect `&`.
      adb(
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        `'${item.url.replace(/'/g, "'\\''")}'`,
        TEST_PACKAGE,
      );
      await sleep(settleMs, signal);
      const png = execText('adb', [...adbArgs, 'exec-out', 'screencap', '-p'], null);
      const xml = adb('exec-out', 'uiautomator', 'dump', '/dev/tty');
      return { png, targets: auditAndroidTargets(xml, dpi) };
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

function createIosDriver({ udid: requestedUdid, settleMs }) {
  const udid = resolveIosUdid(requestedUdid);
  execText('xcrun', ['simctl', 'get_app_container', udid, TEST_PACKAGE]);
  let client = null;
  let warmed = false;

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
      if (signal?.aborted || !wasWarmed) throw err;
      // Mid-run XCUITest/MCP failures get one clean session restart before aborting.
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
      await execFileAsync('xcrun', ['simctl', 'openurl', udid, item.url], { signal });
      const hierarchy = await waitForStableIosHierarchy({
        inspect: () => getHierarchy(signal),
        settleMs,
        signal,
      });
      await execFileAsync('xcrun', ['simctl', 'io', udid, 'screenshot', pngPath], { signal });
      return { targets: auditIosTargets(hierarchy) };
    },
    async close() {
      const active = client;
      client = null;
      warmed = false;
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
      'settle-ms': { type: 'string', default: '1800' },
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
  const settleMs = Number(args['settle-ms']);
  if (!Number.isFinite(settleMs) || settleMs < 0) {
    throw new Error('--settle-ms must be a non-negative number.');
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
      ? createAndroidDriver({ serial: args.serial, settleMs })
      : createIosDriver({ udid: args.udid, settleMs });

  const runName = args.out ?? defaultRunName(args.platform);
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
    onProgress: ({ index, total, item, elapsedMs, targetCount, flaggedCount }) => {
      const avgMs = (Date.now() - startedAt) / index;
      const etaSec = Math.max(0, Math.round(((total - index) * avgMs) / 1000));
      const sec = (elapsedMs / 1000).toFixed(1);
      process.stderr.write(
        `[${index}/${total}] ${item.screen} ${item.state}/${item.role}/${item.theme} (${sec}s, ${targetCount} targets, ${flaggedCount} flagged, ETA ${formatEta(etaSec)})\n`,
      );
    },
  });
  console.log(
    `Captured ${result.count} screens to ${result.outDir} (${result.flaggedCount} tap-target warnings).`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
  });
}

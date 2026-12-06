// Records a Perfetto trace on the phone and reads frames, taps and marks from it with
// trace_processor_shell on the Mac (D-196, card revision 2). Pinned to v58.3, the Perfetto the
// Pixel 7 Pro runs, so the SQL below meets the tables it was written against.
//
// What a trace answers, for one timed tap:
//   tap          the app's main thread receiving the touch (its first input slice after the step)
//   touch ack    tap to the end of the app's first frame after it
//   destination  tap to the end of the app's first frame after the screen-<name> mark
//   dropped      the app's frames in the step whose jank_type is a missed deadline
// A frame's end in actual_frame_timeline_slice is max(GPU done, posted to SurfaceFlinger), not the
// moment the display showed it, so both times stop at "frame ready".
import { spawn, spawnSync } from 'node:child_process';

export const TRACE_PROCESSOR_VERSION = 'v58.3';
const DEVICE_TRACE = '/data/misc/perfetto-traces/momentlens-bench.pftrace';

export function traceConfig(pkg) {
  return `buffers { size_kb: 131072 fill_policy: DISCARD }
buffers { size_kb: 8192 fill_policy: DISCARD }
data_sources { config { name: "android.surfaceflinger.frametimeline" } }
data_sources {
  config {
    name: "android.log"
    target_buffer: 1
    android_log_config { log_ids: LID_DEFAULT filter_tags: "ReactNativeJS" filter_tags: "MLBENCH_HOST" }
  }
}
data_sources {
  config {
    name: "linux.process_stats"
    target_buffer: 1
    process_stats_config { scan_all_processes_on_start: true }
  }
}
data_sources {
  config {
    name: "linux.ftrace"
    ftrace_config {
      ftrace_events: "sched/sched_process_exit"
      ftrace_events: "sched/sched_process_free"
      ftrace_events: "task/task_newtask"
      ftrace_events: "task/task_rename"
      atrace_categories: "input"
      atrace_categories: "view"
      atrace_categories: "am"
      atrace_categories: "wm"
      atrace_apps: "${pkg}"
    }
  }
}
duration_ms: 900000
`;
}

export function traceProcessorVersion() {
  const r = spawnSync('trace_processor_shell', ['--version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0)
    throw new Error(
      `trace_processor_shell is not on PATH. Install ${TRACE_PROCESSOR_VERSION} (bench/README.md, "Setup").`,
    );
  const v = (r.stdout + r.stderr).match(/v\d+\.\d+/)?.[0];
  if (v !== TRACE_PROCESSOR_VERSION)
    throw new Error(
      `trace_processor_shell is ${v ?? 'an unknown version'}; the bench reads traces with ${TRACE_PROCESSOR_VERSION}.`,
    );
  return v;
}

// Starts tracing and resolves once Perfetto says every data source is running. Returns the
// Perfetto process id on the phone, which stop() signals.
export function startTrace(adb, pkg) {
  return new Promise((resolve, reject) => {
    const child = spawn('adb', [
      ...adb,
      'shell',
      'perfetto',
      '--txt',
      '-D',
      '-c',
      '-',
      '-o',
      DEVICE_TRACE,
    ]);
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => {
      const pid = out.trim().split('\n').at(-1);
      if (code !== 0 || !/^\d+$/.test(pid))
        reject(new Error(`perfetto did not start: ${out.trim()}`));
      else resolve(pid);
    });
    child.stdin.end(traceConfig(pkg));
  });
}

export async function stopTrace(adb, pid, localPath) {
  spawnSync('adb', [...adb, 'shell', 'kill', '-TERM', pid]);
  // Perfetto flushes and closes the file after SIGTERM; wait until the process is gone.
  for (let i = 0; i < 50; i += 1) {
    const r = spawnSync('adb', [...adb, 'shell', 'kill', '-0', pid], { encoding: 'utf8' });
    if (r.status !== 0) break;
    await new Promise((res) => setTimeout(res, 200));
  }
  const pull = spawnSync('adb', [...adb, 'pull', DEVICE_TRACE, localPath], { encoding: 'utf8' });
  if (pull.status !== 0) throw new Error(`adb pull of the trace failed: ${pull.stderr.trim()}`);
  spawnSync('adb', [...adb, 'shell', 'rm', '-f', DEVICE_TRACE]);
}

// CSV as trace_processor_shell prints it: every string quoted, a header row first.
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      field = '';
    } else if (c !== '\r') field += c;
  }
  if (field || row.length) rows.push([...row, field]);
  const [header, ...body] = rows;
  return (body ?? []).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

function query(tracePath, sql) {
  // --format csv also keeps the shell out of its agent mode, which caps rows.
  const r = spawnSync(
    'trace_processor_shell',
    ['query', '--format', 'csv', '--no-progress', '-f', '-', tracePath],
    {
      input: sql,
      encoding: 'utf8',
      maxBuffer: 256e6,
    },
  );
  if (r.status !== 0)
    throw new Error(`trace_processor_shell failed: ${r.stderr.trim().split('\n').at(-1)}`);
  return parseCsv(r.stdout);
}

// Everything one trace holds about the app, in trace time (nanoseconds).
export function readTrace(tracePath, pkg) {
  const n = (rows, keys) =>
    rows.map((r) =>
      Object.fromEntries(Object.entries(r).map(([k, v]) => [k, keys.includes(k) ? Number(v) : v])),
    );
  const logs = n(
    query(
      tracePath,
      `select ts, tag, msg from android_logs where tag in ('ReactNativeJS', 'MLBENCH_HOST') order by ts`,
    ),
    ['ts'],
  );
  const frames = n(
    query(
      tracePath,
      `select f.ts, f.dur, f.jank_type from actual_frame_timeline_slice f join process p using (upid)
       where p.name = '${pkg}' order by f.ts`,
    ),
    ['ts', 'dur'],
  );
  const inputs = n(
    query(
      tracePath,
      `select s.ts, s.name from slice s join thread_track tt on s.track_id = tt.id
       join thread t using (utid) join process p using (upid)
       where p.name = '${pkg}' and t.is_main_thread and s.name like 'deliverInputEvent%' order by s.ts`,
    ),
    ['ts'],
  );
  return { logs, frames, inputs };
}

const missed = (jank) => jank && jank !== 'None' && !/buffer stuffing/i.test(jank);

// The marks in a trace's logs: host step lines and the app's MLBENCH lines.
export function marks(logs) {
  return logs.flatMap((l) => {
    if (l.tag === 'MLBENCH_HOST') {
      const [kind, name, i] = l.msg.split(' ');
      return [{ ts: l.ts, host: kind, name, i: Number(i) }];
    }
    if (l.msg.startsWith('MLBENCH ')) {
      try {
        return [{ ts: l.ts, ...JSON.parse(l.msg.slice(8)) }];
      } catch {
        return [];
      }
    }
    return [];
  });
}

// One timed tap: the step between `go <name> <i>` and `end <name> <i>`, its destination's mark.
export function timeStep(trace, all, name, i, screen) {
  const start = all.find((m) => m.host === 'go' && m.name === name && m.i === i);
  const end = all.find((m) => m.host === 'end' && m.name === name && m.i === i);
  if (!start || !end)
    throw new Error(`The trace has no step markers for ${name} ${i}; is android.log recording?`);
  const tap = trace.inputs.find((s) => s.ts > start.ts && s.ts < end.ts);
  if (!tap) throw new Error(`No input reached the app during ${name} ${i}`);
  const frameEnd = (f) => f.ts + f.dur;
  const ack = trace.frames.find((f) => f.ts >= tap.ts);
  const dest = all.find((m) => m.mark === `screen-${screen}` && m.ts > tap.ts && m.ts < end.ts);
  const destFrame = dest && trace.frames.find((f) => frameEnd(f) >= dest.ts);
  const window = trace.frames.filter((f) => f.ts >= tap.ts && f.ts < end.ts);
  return {
    ackMs: ack ? (frameEnd(ack) - tap.ts) / 1e6 : null,
    destinationMs: destFrame ? (frameEnd(destFrame) - tap.ts) / 1e6 : null,
    frames: window.length,
    dropped: window.filter((f) => missed(f.jank_type)).length,
  };
}

export function framesBetween(trace, fromTs, toTs) {
  const window = trace.frames.filter((f) => f.ts >= fromTs && f.ts < toTs);
  return { frames: window.length, dropped: window.filter((f) => missed(f.jank_type)).length };
}

// The trace arithmetic, on a made-up trace. Run with `node --test`.
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { alignLogs, framesBetween, marks, parseCsv, parseLogcatLine, timeStep } from './trace.mjs';

const ms = (n) => n * 1e6;

it('parses trace_processor CSV with quoted commas and quotes', () => {
  assert.deepEqual(parseCsv('"ts","msg"\n1,"a, ""b"""\n2,"x"\n'), [
    { ts: '1', msg: 'a, "b"' },
    { ts: '2', msg: 'x' },
  ]);
});

const logs = [
  { ts: ms(1000), tag: 'MLBENCH_HOST', msg: 'go tile_to_viewer 0' },
  { ts: ms(1180), tag: 'ReactNativeJS', msg: 'MLBENCH {"mark":"screen-viewer","t":1}' },
  { ts: ms(1900), tag: 'MLBENCH_HOST', msg: 'end tile_to_viewer 0' },
  { ts: ms(1950), tag: 'ReactNativeJS', msg: 'MLBENCH {"mark":"screen-home","t":2}' },
  { ts: ms(1960), tag: 'ReactNativeJS', msg: 'not a mark' },
];
const trace = {
  logs,
  inputs: [
    { ts: ms(1100), name: 'deliverInputEvent' },
    { ts: ms(1150), name: 'deliverInputEvent' },
  ],
  frames: [
    { ts: ms(1050), dur: ms(10), jank_tag: 'Other Jank' },
    { ts: ms(1110), dur: ms(12), jank_tag: 'Non-perceivable Jank' },
    { ts: ms(1170), dur: ms(40), jank_tag: 'Self Jank' },
    { ts: ms(1220), dur: ms(10), jank_tag: 'Buffer Stuffing' },
    { ts: ms(1300), dur: ms(10), jank_tag: 'Dropped Frame' },
    { ts: ms(1320), dur: ms(10), jank_tag: 'No Jank' },
    { ts: ms(1950), dur: ms(10), jank_tag: 'Self Jank' },
  ],
};

it('times a step from the tap to the first frame and to the destination frame', () => {
  const step = timeStep(trace, marks(logs), 'tile_to_viewer', 0, 'viewer');
  assert.equal(step.ackMs, 22);
  assert.equal(step.destinationMs, 110);
  assert.equal(step.frames, 5);
  // Self Jank and Dropped Frame count. Buffer Stuffing and Non-perceivable Jank do not, the
  // Other Jank frame came before the tap, and the frame after the step's end is not counted.
  assert.equal(step.dropped, 2);
  assert.equal(step.selfJank, 1);
});

it('leaves the destination empty when the mark never came', () => {
  const step = timeStep(trace, marks(logs), 'tile_to_viewer', 0, 'capture');
  assert.equal(step.destinationMs, null);
});

it('counts frames in a window', () => {
  assert.deepEqual(framesBetween(trace, ms(1000), ms(2000)), {
    frames: 7,
    dropped: 4,
    selfJank: 2,
  });
});

it('reads a logcat line in epoch-nanosecond form, and skips anything else', () => {
  assert.deepEqual(
    parseLogcatLine(
      '         1796558042.095648645 16891 16916 I ReactNativeJS: MLBENCH {"mark":"screen-home","t":1}',
    ),
    {
      ns: 1796558042095648645n,
      tag: 'ReactNativeJS',
      msg: 'MLBENCH {"mark":"screen-home","t":1}',
    },
  );
  assert.equal(parseLogcatLine('--------- beginning of main'), null);
});

// Two snapshots 3 s apart, as clock_snapshot returns them: trace time (BOOTTIME) and REALTIME.
// The REALTIME values are real-sized, beyond 2^53, where a Number would round.
const clock = [
  { ts: 5298892786400, realtime: '1796557831702695417' },
  { ts: 5301892786400, realtime: '1796557834702695417' },
];

it('moves logcat lines onto trace time to the nanosecond', () => {
  const [a, b] = alignLogs(clock, [
    { ns: 1796557831702695418n, tag: 'MLBENCH_HOST', msg: 'go x 0' },
    { ns: 1796557834202695417n, tag: 'MLBENCH_HOST', msg: 'end x 0' },
  ]);
  assert.equal(a.ts, 5298892786401);
  assert.equal(b.ts, 5301392786400);
  assert.deepEqual(marks([a, b]), [
    { ts: 5298892786401, host: 'go', name: 'x', i: 0 },
    { ts: 5301392786400, host: 'end', name: 'x', i: 0 },
  ]);
});

it('uses the snapshot nearest each line, so a wall-clock step moves only the lines after it', () => {
  // NTP stepped REALTIME 40 ms forward between the snapshots.
  const stepped = [clock[0], { ts: 5301892786400, realtime: '1796557834742695417' }];
  const [late] = alignLogs(stepped, [{ ns: 1796557834742695417n, tag: 't', msg: '' }]);
  assert.equal(late.ts, 5301892786400);
});

it('stops when the trace has no step markers', () => {
  assert.throws(() => timeStep(trace, [], 'tile_to_viewer', 0, 'viewer'), /no step markers/);
});

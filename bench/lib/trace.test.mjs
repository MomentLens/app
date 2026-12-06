// The trace arithmetic, on a made-up trace. Run with `node --test`.
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { framesBetween, marks, parseCsv, timeStep } from './trace.mjs';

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
    { ts: ms(1050), dur: ms(10), jank_type: 'None' },
    { ts: ms(1110), dur: ms(12), jank_type: 'None' },
    { ts: ms(1170), dur: ms(40), jank_type: 'App Deadline Missed' },
    { ts: ms(1220), dur: ms(10), jank_type: 'Buffer Stuffing' },
    { ts: ms(1950), dur: ms(10), jank_type: 'App Deadline Missed' },
  ],
};

it('times a step from the tap to the first frame and to the destination frame', () => {
  const step = timeStep(trace, marks(logs), 'tile_to_viewer', 0, 'viewer');
  assert.equal(step.ackMs, 22);
  assert.equal(step.destinationMs, 110);
  assert.equal(step.frames, 3);
  // Buffer Stuffing is late, not dropped, and the frame after the step's end is not counted.
  assert.equal(step.dropped, 1);
});

it('leaves the destination empty when the mark never came', () => {
  const step = timeStep(trace, marks(logs), 'tile_to_viewer', 0, 'capture');
  assert.equal(step.destinationMs, null);
});

it('counts frames in a window', () => {
  assert.deepEqual(framesBetween(trace, ms(1000), ms(2000)), { frames: 5, dropped: 2 });
});

it('stops when the trace has no step markers', () => {
  assert.throws(() => timeStep(trace, [], 'tile_to_viewer', 0, 'viewer'), /no step markers/);
});

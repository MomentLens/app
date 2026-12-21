// Taps, Back and Wake for a phone that refuses `adb shell input`. Xiaomi's MIUI and HyperOS refuse
// it until "USB debugging (Security settings)" is on, and that toggle needs a SIM and a Mi account.
//
// The adb shell user may open /dev/uhid, and each open is one virtual HID device that the kernel
// reports as hardware, so Android checks no injection permission. One `adb shell` holds two open:
// a one-finger touchscreen the size of the panel, and a key pad with Back and Wake. Node writes
// each event to that shell's stdin as one line of \xHH escapes, and mksh's built-in print writes
// the line to the device in one write(), so a tap starts no process on the phone. The devices go
// away when the shell exits.
import { spawn, spawnSync } from 'node:child_process';

const UHID_CREATE2 = 11;
const UHID_INPUT2 = 12;
const BUS_VIRTUAL = 0x06; // not USB or Bluetooth, so Android treats the touchscreen as built in
const TOUCH_FD = 3;
const KEYS_FD = 4;

// Digitizer touchscreen, report 1: tip switch, contact id, X, Y, contact count. A contact id puts
// it in hid-multitouch, which marks it INPUT_PROP_DIRECT, so Android maps it onto the display.
export function touchDescriptor(width, height) {
  const [w, h] = [width - 1, height - 1];
  return [
    0x05,
    0x0d,
    0x09,
    0x04,
    0xa1,
    0x01,
    0x85,
    0x01,
    0x09,
    0x22,
    0xa1,
    0x02,
    0x09,
    0x42,
    0x15,
    0x00,
    0x25,
    0x01,
    0x75,
    0x01,
    0x95,
    0x01,
    0x81,
    0x02,
    0x95,
    0x07,
    0x81,
    0x03,
    0x09,
    0x51,
    0x25,
    0x7f,
    0x75,
    0x08,
    0x95,
    0x01,
    0x81,
    0x02,
    0x05,
    0x01,
    0x09,
    0x30,
    0x26,
    w & 255,
    w >> 8,
    0x75,
    0x10,
    0x95,
    0x01,
    0x81,
    0x02,
    0x09,
    0x31,
    0x26,
    h & 255,
    h >> 8,
    0x81,
    0x02,
    0xc0,
    0x05,
    0x0d,
    0x09,
    0x54,
    0x25,
    0x0a,
    0x75,
    0x08,
    0x95,
    0x01,
    0x81,
    0x02,
    0xc0,
  ];
}

// Report 1 is Consumer AC Back (KEY_BACK), report 2 is System Wake Up (KEY_WAKEUP).
export const KEYS_DESCRIPTOR = [
  0x05, 0x0c, 0x09, 0x01, 0xa1, 0x01, 0x85, 0x01, 0x15, 0x00, 0x25, 0x01, 0x75, 0x01, 0x95, 0x01,
  0x0a, 0x24, 0x02, 0x81, 0x02, 0x75, 0x07, 0x95, 0x01, 0x81, 0x03, 0xc0, 0x05, 0x01, 0x09, 0x80,
  0xa1, 0x01, 0x85, 0x02, 0x15, 0x00, 0x25, 0x01, 0x75, 0x01, 0x95, 0x01, 0x09, 0x83, 0x81, 0x02,
  0x75, 0x07, 0x95, 0x01, 0x81, 0x03, 0xc0,
];

// struct uhid_event with a uhid_create2_req, packed, little-endian (linux/uhid.h).
export function create2(name, descriptor, product) {
  const b = Buffer.alloc(4 + 128 + 64 + 64 + 2 + 2 + 4 * 4 + descriptor.length);
  b.writeUInt32LE(UHID_CREATE2, 0);
  b.write(name, 4, 127);
  b.writeUInt16LE(descriptor.length, 260);
  b.writeUInt16LE(BUS_VIRTUAL, 262);
  b.writeUInt32LE(0x1209, 264); // pid.codes, the open-source vendor id
  b.writeUInt32LE(product, 268);
  b.writeUInt32LE(1, 272);
  Buffer.from(descriptor).copy(b, 280);
  return b;
}

export function input2(report) {
  const b = Buffer.alloc(6 + report.length);
  b.writeUInt32LE(UHID_INPUT2, 0);
  b.writeUInt16LE(report.length, 4);
  Buffer.from(report).copy(b, 6);
  return b;
}

const touchReport = (tip, x, y) => [0x01, tip, 0x00, x & 255, x >> 8, y & 255, y >> 8, 0x01];
const escape = (buf) => [...buf].map((b) => `\\x${b.toString(16).padStart(2, '0')}`).join('');
export const line = (fd, buf) => `${fd} ${escape(buf)}\n`;

const touchLine = (tip, x, y) =>
  line(TOUCH_FD, input2(touchReport(tip, Math.round(x), Math.round(y))));

export const tapLines = (x, y) => touchLine(1, x, y) + touchLine(0, x, y);
const keyLines = (id) => line(KEYS_FD, input2([id, 1])) + line(KEYS_FD, input2([id, 0]));

// `ready` waits a second for Android's input reader to open the new devices, then answers.
const HOLDER = `exec ${TOUCH_FD}<>/dev/uhid ${KEYS_FD}<>/dev/uhid || exit 1
while read -r fd ev; do
  if [ "$fd" = ready ]; then sleep 1; echo ready; else print -nu$fd -- "$ev" || exit 1; fi
done`;

export function panelSize(adbArgs) {
  const out =
    spawnSync('adb', [...adbArgs, 'shell', 'wm', 'size'], { encoding: 'utf8' }).stdout ?? '';
  if (/Override size/.test(out))
    throw new Error('The display has an override size. Run `adb shell wm size reset` first.');
  const m = out.match(/Physical size: (\d+)x(\d+)/);
  if (!m) throw new Error(`Could not read the display size: ${out.trim()}`);
  return [Number(m[1]), Number(m[2])];
}

export function startUhid(adbArgs) {
  const [width, height] = panelSize(adbArgs);
  const child = spawn('adb', [...adbArgs, 'shell', HOLDER], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const closed = new Promise((resolve) => child.on('close', resolve));
  const send = (text) => {
    if (child.exitCode !== null) throw new Error(`The uhid shell exited: ${out.trim()}`);
    child.stdin.write(text);
  };
  send(line(TOUCH_FD, create2('momentlens-bench touch', touchDescriptor(width, height), 0x4d01)));
  send(line(KEYS_FD, create2('momentlens-bench keys', KEYS_DESCRIPTOR, 0x4d02)));
  send('ready\n');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`uhid devices not ready: ${out.trim()}`)),
      10000,
    );
    closed.then(() => reject(new Error(`The uhid shell exited: ${out.trim()}`)));
    child.stdout.on('data', () => {
      if (!out.includes('ready')) return;
      clearTimeout(timer);
      resolve({
        tap: (x, y) => send(tapLines(x, y)),
        // A drag with a move each 16 ms, held still at the end so the list stops where the
        // finger lifts instead of flinging on.
        swipe: async (x1, y1, x2, y2, ms) => {
          const steps = Math.max(2, Math.round(ms / 16));
          send(touchLine(1, x1, y1));
          for (let i = 1; i <= steps; i += 1) {
            await new Promise((r) => setTimeout(r, ms / steps));
            send(touchLine(1, x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps));
          }
          await new Promise((r) => setTimeout(r, 150));
          send(touchLine(0, x2, y2));
        },
        back: () => send(keyLines(1)),
        wake: () => send(keyLines(2)),
        stop: async () => {
          child.stdin.end();
          await closed;
        },
      });
    });
  });
}

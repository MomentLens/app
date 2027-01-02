// S-68: does a 60 s clip reach R2 in one presigned PUT over mobile data? (D-193)
//
// The bytes leave through the phone. Android has no curl, so each connection curl opens on this
// Mac is carried by `adb shell nc` on the phone to R2, over whatever network the phone is on. TLS
// runs from curl to R2, so the phone passes on bytes it cannot read.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';

const adb = (serial, ...args) =>
  spawnSync('adb', ['-s', serial, ...args], { encoding: 'utf8' }).stdout ?? '';

// What the phone's traffic leaves by: 'MOBILE[LTE]', 'WIFI' and so on.
export function phoneNetwork(serial) {
  const dump = adb(serial, 'shell', 'dumpsys', 'connectivity');
  const id = dump.match(/Active default network: (\d+)/)?.[1];
  const line = dump.split('\n').find((l) => l.includes(`network{${id}}`) && l.includes('ni{'));
  return line?.match(/ni\{(\S+)/)?.[1] ?? 'none';
}

export async function phoneRelay(serial, host) {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const nc = spawn('adb', ['-s', serial, 'shell', '-T', 'nc', host, '443']);
    socket.pipe(nc.stdin);
    nc.stdout.pipe(socket);
    nc.stdin.on('error', () => socket.destroy());
    socket.on('error', () => nc.kill());
    socket.on('close', () => nc.kill());
    nc.on('exit', () => socket.end());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

// One PUT of `file` to a presigned link. With `relay`, through the phone.
export async function putOnce(link, file, relay, limitS = 900) {
  const host = new URL(link).host;
  const via = relay ? ['--connect-to', `${host}:443:127.0.0.1:${relay.address().port}`] : [];
  const args = ['-sS', '--http1.1', '--max-time', String(limitS), ...via, '-T', file];
  const report = '%{http_code} %{time_total} %{size_upload}';
  const headers = ['-H', 'Content-Type: video/mp4', '-H', 'Expect:'];
  // The link goes in on stdin, so it never shows in this machine's process list.
  const curl = spawn('curl', [...args, ...headers, '-o', '/dev/null', '-w', report, '-K', '-']);
  let out = '';
  let err = '';
  curl.stdout.on('data', (d) => (out += d));
  curl.stderr.on('data', (d) => (err += d));
  curl.stdin.end(`url = "${link}"\n`);
  const [code] = await once(curl, 'close');
  const [status, seconds, bytes] = out.split(' ').map(Number);
  const ok = code === 0 && status === 200;
  return { ok, status, seconds, bytes, error: ok ? null : err.trim().split('\n').at(-1) };
}

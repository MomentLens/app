// Whether a Postgres answers at the address in an environment variable, for scripts/verify.mjs.
//
//   node --env-file-if-exists=.env scripts/database-answers.mjs API_DATABASE_URL
//
// Exits 0 when it does. Otherwise it prints why, never the address, which holds a password, and
// exits 1. The suites try a dead address again for each test, and took 22 minutes to fail (S-88).
import { connect } from 'node:net';
import { pathToFileURL } from 'node:url';

// Postgres answers this message with one letter before any login: S or N, for whether it takes TLS.
// A connection that opens proves less, because an SSH tunnel accepts one with nothing behind it.
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);

// Null when Postgres answered, or the reason it did not.
export function whyNoAnswer(address, timeoutMs = 5000) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return Promise.resolve('the address is not valid');
  }
  return new Promise((resolve) => {
    const socket = connect({
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port || 5432),
    });
    const finish = (reason) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(reason);
    };
    const timer = setTimeout(() => finish(`no answer in ${timeoutMs / 1000} s`), timeoutMs);
    socket.on('connect', () => socket.write(SSL_REQUEST));
    socket.on('data', (data) =>
      finish('SN'.includes(String.fromCharCode(data[0])) ? null : 'what answered is not Postgres'),
    );
    socket.on('error', (error) => finish(error.code ?? 'the connection failed'));
    socket.on('close', () => finish('the connection closed with no answer'));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const reason = await whyNoAnswer(process.env[process.argv[2]] ?? '');
  if (reason) console.log(reason);
  process.exitCode = reason ? 1 : 0;
}

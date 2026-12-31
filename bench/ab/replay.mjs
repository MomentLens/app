#!/usr/bin/env node
// A fake Postgres for timing the API alone (D-220). It speaks enough of Postgres's protocol, version
// 3, for postgres.js and Bun's client: the API connects, prepares and runs its statements as usual
// and reads real answers, and the database costs almost nothing.
//
//   node bench/ab/replay.mjs --port 5500 --upstream 54529 --control 5501
//
// The first time it sees a statement with some parameters it asks the real Postgres and keeps the
// bytes. After that it sends the same bytes back. GET / on the control port answers how many
// statements it has asked for (`asked`) and sent from memory (`replayed`). A timed run in which
// `asked` moved is thrown away by ab.mjs, because part of it measured the real database.
//
// It is for a benchmark on loopback only. It accepts any login, and it never forgets an answer.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { createServer as createHttp } from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;
const CANCEL_REQUEST = 80877102;

const EMPTY = Buffer.alloc(0);

export function message(type, body = EMPTY) {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

const cstring = (text) => Buffer.from(`${text}\0`);

// Splits a stream into protocol messages, keeping what is left of an unfinished one.
export class Splitter {
  rest = EMPTY;
  constructor(startup = false) {
    // The first message a client sends has a length and no type.
    this.startup = startup;
  }
  *push(chunk) {
    this.rest = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    for (;;) {
      const at = this.startup ? 0 : 1;
      if (this.rest.length < at + 4) return;
      const end = at + this.rest.readInt32BE(at);
      if (this.rest.length < end) return;
      const raw = this.rest.subarray(0, end);
      const type = this.startup ? '' : String.fromCharCode(raw[0]);
      this.rest = this.rest.subarray(end);
      yield { type, body: raw.subarray(at + 4), raw };
    }
  }
}

const textAt = (body, from) => {
  const end = body.indexOf(0, from);
  return [body.toString('utf8', from, end), end + 1];
};

// The two names a Bind opens with, and the rest: its parameters and the formats it wants back.
export function readBind(body) {
  const [portal, a] = textAt(body, 0);
  const [statement, b] = textAt(body, a);
  return { portal, statement, values: body.subarray(b) };
}

// A statement whose parameters hold a value the API makes up for each call, the new photo's id. It
// is found again by its text alone, so every pre-flight after the first gets the first one's answer.
const MADE_UP = /\bpublic\.start_upload\(/;

export const answerKey = (sql, values) =>
  MADE_UP.test(sql) ? sql : `${sql}\0${values.toString('latin1')}`;

// One connection to the real Postgres. It takes one exchange at a time.
class Upstream {
  queue = Promise.resolve();
  waiting = null;
  constructor(port, password) {
    Object.assign(this, { port, password });
  }

  // Logs in with the settings the first client asked for, so an answer is the one it would get.
  open(startup) {
    this.ready ??= new Promise((resolve, reject) => {
      const params = startup.toString('utf8', 4).split('\0');
      const user = params[params.indexOf('user') + 1];
      const nonce = randomBytes(18).toString('base64');
      const first = `n=${user},r=${nonce}`;
      let signature;
      const split = new Splitter();
      const socket = net.connect(this.port, '127.0.0.1', () => {
        const head = Buffer.alloc(4);
        head.writeInt32BE(startup.length + 4);
        socket.write(Buffer.concat([head, startup]));
      });
      this.socket = socket;
      socket.setNoDelay(true);
      const fail = (error) => {
        reject(error);
        this.waiting?.reject(error);
      };
      socket.on('error', fail);
      socket.on('close', () => fail(new Error('the real Postgres closed the connection')));
      socket.on('data', (chunk) => {
        for (const m of split.push(chunk)) {
          if (m.type === 'R') {
            const kind = m.body.readInt32BE(0);
            if (kind === 10) {
              const size = Buffer.alloc(4);
              const text = Buffer.from(`n,,${first}`);
              size.writeInt32BE(text.length);
              socket.write(message('p', Buffer.concat([cstring('SCRAM-SHA-256'), size, text])));
            } else if (kind === 11) {
              const server = m.body.toString('utf8', 4);
              const part = Object.fromEntries(server.split(',').map((p) => [p[0], p.slice(2)]));
              const salted = pbkdf2Sync(
                this.password,
                Buffer.from(part.s, 'base64'),
                Number(part.i),
                32,
                'sha256',
              );
              const hmac = (key, text) => createHmac('sha256', key).update(text).digest();
              const client = hmac(salted, 'Client Key');
              const stored = createHash('sha256').update(client).digest();
              const last = `c=biws,r=${part.r}`;
              const all = `${first},${server},${last}`;
              const proof = hmac(stored, all).map((byte, i) => byte ^ client[i]);
              signature = hmac(hmac(salted, 'Server Key'), all).toString('base64');
              socket.write(message('p', Buffer.from(`${last},p=${proof.toString('base64')}`)));
            } else if (kind === 12) {
              if (m.body.toString('utf8', 4) !== `v=${signature}`)
                fail(new Error('the real Postgres failed the login check'));
            } else if (kind !== 0) fail(new Error(`login method ${kind} is not supported`));
          } else if (this.waiting) {
            this.waiting.got.push({ type: m.type, raw: Buffer.from(m.raw) });
            if (m.type === 'Z') {
              const { got, resolve: done } = this.waiting;
              this.waiting = null;
              done(got);
            }
          } else if (m.type === 'E') fail(new Error(`login refused: ${m.body.toString('utf8')}`));
          else if (m.type === 'Z') resolve();
        }
      });
    });
    return this.ready;
  }

  // Sends messages that end in one ReadyForQuery and resolves to every message of the answer.
  ask(startup, bytes) {
    const answer = this.queue.then(async () => {
      await this.open(startup);
      return new Promise((resolve, reject) => {
        this.waiting = { got: [], resolve, reject };
        this.socket.write(bytes);
      });
    });
    this.queue = answer.catch(() => undefined);
    return answer;
  }
}

const SYNC = message('S');
const READY = message('Z', Buffer.from('I'));
const PARSED = message('1');
const BOUND = message('2');
const CLOSED = message('3');
const GREETING = Buffer.concat([
  message('R', Buffer.alloc(4)),
  ...Object.entries({
    server_version: '17.6',
    server_encoding: 'UTF8',
    client_encoding: 'UTF8',
    DateStyle: 'ISO, MDY',
    TimeZone: 'UTC',
    integer_datetimes: 'on',
    standard_conforming_strings: 'on',
  }).map(([k, v]) => message('S', Buffer.concat([cstring(k), cstring(v)]))),
  message('K', Buffer.alloc(8, 1)),
  READY,
]);

export function createReplay({ upstreamPort, password }) {
  const upstream = new Upstream(upstreamPort, password);
  const described = new Map();
  const answers = new Map();
  const counts = { asked: 0, replayed: 0 };

  function recall(store, key, ask) {
    const known = store.get(key);
    if (known !== undefined) {
      counts.replayed += 1;
      return known;
    }
    counts.asked += 1;
    return ask().then((value) => {
      // An error is passed on and asked for again next time.
      if (!value.failed) store.set(key, value);
      return value;
    });
  }

  const failed = (got) => got.find((m) => m.type === 'E');
  const pick = (got, types) =>
    Buffer.concat(got.filter((m) => types.includes(m.type)).map((m) => m.raw));

  const describe = (startup, statement) =>
    recall(described, statement.parse.toString('latin1'), async () => {
      const bytes = Buffer.concat([
        message('P', Buffer.concat([cstring(''), statement.parse])),
        message('D', Buffer.concat([Buffer.from('S'), cstring('')])),
        SYNC,
      ]);
      const got = await upstream.ask(startup, bytes);
      const error = failed(got);
      return error ? { failed: true, bytes: error.raw } : { bytes: pick(got, 'tTn') };
    });

  const run = (startup, { statement, values }) =>
    recall(answers, answerKey(statement.sql, values), async () => {
      const bytes = Buffer.concat([
        message('P', Buffer.concat([cstring(''), statement.parse])),
        message('B', Buffer.concat([cstring(''), cstring(''), values])),
        message('D', Buffer.concat([Buffer.from('P'), cstring('')])),
        message('E', Buffer.concat([cstring(''), Buffer.alloc(4)])),
        SYNC,
      ]);
      const got = await upstream.ask(startup, bytes);
      const error = failed(got);
      if (error) return { failed: true, bytes: error.raw, shape: error.raw };
      return { shape: pick(got, 'Tn'), bytes: pick(got, 'DCI') };
    });

  const simple = (startup, body) =>
    recall(answers, `simple\0${body.toString('latin1')}`, async () => {
      const got = await upstream.ask(startup, message('Q', body));
      return { failed: Boolean(failed(got)), bytes: Buffer.concat(got.map((m) => m.raw)) };
    });

  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    socket.on('error', () => socket.destroy());
    const split = new Splitter(true);
    const statements = new Map();
    const portals = new Map();
    let startup = null;
    let out = [];
    // After an error, Postgres ignores everything up to the next Sync.
    let skipping = false;
    let busy = false;
    const inbox = [];

    const flush = () => {
      if (out.length) socket.write(out.length === 1 ? out[0] : Buffer.concat(out));
      out = [];
    };
    const give = (answer, bytes) => {
      out.push(bytes);
      if (answer.failed) skipping = true;
    };

    // Returns a promise only when it has to ask the real Postgres.
    function handle({ type, body }) {
      if (startup === null) {
        const code = body.readInt32BE(0);
        if (code === SSL_REQUEST || code === GSS_REQUEST) out.push(Buffer.from('N'));
        else if (code === CANCEL_REQUEST) socket.end();
        else {
          startup = Buffer.from(body);
          split.startup = false;
          out.push(GREETING);
        }
        flush();
        return undefined;
      }
      if (type === 'S') {
        skipping = false;
        out.push(READY);
        flush();
        return undefined;
      }
      if (type === 'X') {
        socket.end();
        return undefined;
      }
      if (skipping) return undefined;
      if (type === 'H') flush();
      else if (type === 'P') {
        const [name, at] = textAt(body, 0);
        const parse = Buffer.from(body.subarray(at));
        statements.set(name, { sql: textAt(parse, 0)[0], parse });
        out.push(PARSED);
      } else if (type === 'B') {
        const { portal, statement, values } = readBind(body);
        portals.set(portal, {
          statement: statements.get(statement),
          values: Buffer.from(values),
        });
        out.push(BOUND);
      } else if (type === 'C') out.push(CLOSED);
      else if (type === 'D' || type === 'E') {
        const target = textAt(body, type === 'D' ? 1 : 0)[0];
        const ofStatement = type === 'D' && body[0] === 0x53;
        const found = ofStatement
          ? describe(startup, statements.get(target))
          : run(startup, portals.get(target));
        const deliver = (answer) =>
          give(answer, type === 'D' && !ofStatement ? answer.shape : answer.bytes);
        if (found instanceof Promise) return found.then(deliver);
        deliver(found);
      } else if (type === 'Q') {
        const found = simple(startup, Buffer.from(body));
        const deliver = (answer) => {
          out.push(answer.bytes);
          flush();
        };
        if (found instanceof Promise) return found.then(deliver);
        deliver(found);
      } else throw new Error(`the fake Postgres does not know message ${type}`);
      return undefined;
    }

    async function drain() {
      if (busy) return;
      busy = true;
      try {
        while (inbox.length) {
          const pending = handle(inbox.shift());
          if (pending) await pending;
        }
      } catch (error) {
        console.error(error);
        socket.destroy();
      } finally {
        busy = false;
      }
    }

    socket.on('data', (chunk) => {
      for (const m of split.push(chunk)) {
        // The splitter changes how it reads once the startup message is taken, so take that now.
        if (startup === null) handle(m);
        else inbox.push(m);
      }
      void drain();
    });
  });
  return { server, counts };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      upstream: { type: 'string' },
      control: { type: 'string' },
      password: { type: 'string', default: 'postgres' },
    },
  });
  const { server, counts } = createReplay({
    upstreamPort: Number(values.upstream),
    password: values.password,
  });
  createHttp((_req, res) => res.end(JSON.stringify(counts))).listen(
    Number(values.control),
    '127.0.0.1',
  );
  server.listen(Number(values.port), '127.0.0.1', () => console.log('ready'));
}

import { Counter, Rate, Trend } from 'k6/metrics';
import { WebSocket } from 'k6/websockets';

import { noteLoadMachine, phoneApi, refreshSession } from './api.js';
import { APP, config, pick, randomBetween } from './config.js';

// Named for Realtime, which carried live updates until S-66. bench/server.mjs reads these names, and
// they keep a new result comparable with the old ones.
export const liveMetrics = {
  joinOk: new Rate('realtime_join_ok'),
  // From asking for the connection until it is open: the handshake and the membership check.
  joinTime: new Trend('realtime_join_duration', true),
  // Every close the phone did not ask for, a refused connection included.
  serverCloses: new Counter('realtime_server_closes'),
  socketsOpened: new Counter('realtime_sockets_opened'),
  socketsRefused: new Counter('realtime_sockets_refused'),
  mediaMessages: new Counter('realtime_media_messages'),
};
// A live message says no time, so a phone cannot measure this and nothing is ever added. It stays
// because bench/server.mjs stops when the summary has no such metric. live.mjs works out the delay
// of a stress run from the server's own publish times.
export const deliveryLag = new Trend('realtime_delivery_lag', true);

// LIVE_CLOSE in packages/shared-types/src/live.ts.
const CLOSE = { accessChanged: 4403, eventDeleted: 4404, tooManySockets: 4429, restarting: 4503 };

// Loads of the whole album that a live update caused. With the feed there are none, unless the
// server answers `reset`.
export const herdRefetches = new Counter('herd_refetches');
// A bug in this script, not a server failure. Any count fails the run so it is never mistaken
// for a result.
export const scriptErrors = new Counter('script_errors');

function ok(res) {
  return res.status >= 200 && res.status < 300;
}

// One guest's phone with one event open, from sign-in to the end of the run. It makes the calls
// the event shell and Home tab make (src/app/(app)/event/[id]/), holds the live
// connection (D-223), and on each change asks the change feed as change-feed.ts does. With FEED=0
// it loads the album again instead, as the app did before S-57. Resolves at endAt, in ms. phaseNow
// names the part of the run each request is counted under. `onConnection` gets a record of each live
// connection as it ends, and `onRefused` the reason for each one that never opened.
export function runPhone(options) {
  return new Phone(options).run();
}

export class Phone {
  constructor({ phaseNow, endAt, session, event, onConnection, onRefused }) {
    this.phaseNow = phaseNow;
    this.endAt = endAt;
    this.session = session;
    this.onConnection = onConnection;
    this.noteRefusal = onRefused;
    this.eventId = event.id;
    this.subEventIds = event.subEventIds;
    this.filter = undefined;
    // Loaded album pages in order: each one's photos, the change number it holds, and the place of
    // its last photo as the server sent it, null for the last page.
    this.pages = [];
    // Media id -> { version, at }, the thumbnails this phone has a signed URL for.
    this.signed = new Map();
    this.timers = new Set();
    this.stopping = false;
    this.ws = null;
    // The open live connection, as live.mjs reads it. Null while there is none.
    this.connection = null;
    this.connectedOnce = false;
    this.reconnectTries = 0;
    this.downTimer = null;
    // The API closed the connection because the account held too many. It stays closed until the
    // person returns to the app.
    this.parked = false;
    // change-feed.ts's fields, by the same names.
    this.applied = undefined;
    this.heard = 0;
    this.blind = false;
    this.asking = false;
    this.failures = 0;
    this.ranAt = -Infinity;
    this.firstPendingAt = null;
    this.spread = null;
    this.gatherTimer = null;
    this.lastAskTimer = null;
    this.retryTimer = null;
    // FEED=0 only.
    this.refetching = false;
    this.refetchAgain = false;
  }

  phase() {
    return this.phaseNow();
  }

  later(fn, ms) {
    const id = setTimeout(() => {
      this.timers.delete(id);
      if (!this.stopping) this.guard(fn);
    }, ms);
    this.timers.add(id);
    return id;
  }

  cancel(id) {
    if (id === null) return;
    clearTimeout(id);
    this.timers.delete(id);
  }

  every(fn, ms) {
    const id = setInterval(() => {
      if (!this.stopping) this.guard(fn);
    }, ms);
    this.timers.add(id);
  }

  guard(fn) {
    try {
      const result = fn();
      if (result && typeof result.then === 'function') {
        result.catch((error) => this.fail(error));
      }
    } catch (error) {
      this.fail(error);
    }
  }

  fail(error) {
    scriptErrors.add(1, { phase: this.phase() });
    console.error(`phone ${this.session.userId}: ${error && error.stack ? error.stack : error}`);
  }

  run() {
    return new Promise((resolve) => {
      this.later(
        () => {
          this.stopping = true;
          for (const id of this.timers) {
            clearTimeout(id);
            clearInterval(id);
          }
          this.timers.clear();
          this.endConnection(1000);
          if (this.ws) this.ws.close(1000);
          resolve();
        },
        Math.max(0, this.endAt - Date.now()),
      );
      if (config.live) this.connect();
      this.guard(() => this.openEvent());
      this.later(() => this.browse(), this.think());
      this.every(() => this.renewImages(), 60 * 1000);
      this.every(() => this.refreshToken(), 60 * 1000);
    });
  }

  think() {
    return randomBetween(config.thinkMinSeconds, config.thinkMaxSeconds) * 1000;
  }

  token() {
    return this.session.accessToken;
  }

  // The event layout and the Home tab mount these together.
  async openEvent() {
    const phase = this.phase();
    const [, , first] = await Promise.all([
      phoneApi.event(this.token(), this.eventId, phase),
      phoneApi.subEvents(this.token(), this.eventId, phase),
      this.loadPage(undefined),
    ]);
    if (first) {
      this.pages = [first];
      this.onAlbum();
      await this.signMissing();
    }
  }

  async loadPage(cursor) {
    const res = await phoneApi.albumPage(
      this.token(),
      this.eventId,
      { cursor, subEventId: this.filter },
      this.phase(),
    );
    if (!ok(res)) return null;
    const body = res.json();
    const media = body.media.map(photo);
    return {
      nextCursor: body.nextCursor,
      number: body.changeNumber,
      media,
      end: body.nextCursor ? media[media.length - 1] : null,
    };
  }

  // useThumbnailMap: one call per batch of 50 loaded photos, asking only for ids with no URL yet,
  // a changed variant_version, or a URL older than 45 minutes.
  async signMissing() {
    const now = Date.now();
    const missing = [];
    for (const page of this.pages) {
      for (const item of page.media) {
        const entry = this.signed.get(item.id);
        if (!entry || entry.version !== item.version || now - entry.at >= APP.renewImagesMs) {
          missing.push(item);
        }
      }
    }
    const calls = [];
    for (let i = 0; i < missing.length; i += APP.imagesBatch) {
      const batch = missing.slice(i, i + APP.imagesBatch);
      calls.push(
        phoneApi
          .images(
            this.token(),
            this.eventId,
            batch.map((item) => item.id),
            this.phase(),
          )
          .then((res) => {
            if (!ok(res)) return;
            for (const item of batch) this.signed.set(item.id, { version: item.version, at: now });
          }),
      );
    }
    await Promise.all(calls);
  }

  // A return to the app after the phone was locked. The event and sub-event queries refetch on
  // focus, and the feed is asked what changed meanwhile.
  async foreground() {
    const phase = this.phase();
    if (this.parked) {
      this.parked = false;
      this.connect();
    }
    const calls = [
      phoneApi.event(this.token(), this.eventId, phase),
      phoneApi.subEvents(this.token(), this.eventId, phase),
    ];
    if (config.feed) this.catchUp();
    else calls.push(this.refetchPages().then(() => this.signMissing()));
    await Promise.all(calls);
  }

  // One action every THINK_MIN to THINK_MAX seconds: a return to the app, a scroll to the next
  // page, or at the end of the album a sub-event chip or a pull to refresh.
  async browse() {
    const last = this.pages[this.pages.length - 1];
    if (Math.random() < config.foregroundShare) {
      await this.foreground();
    } else if (last && last.nextCursor) {
      const page = await this.loadPage(last.nextCursor);
      if (page) this.pages.push(page);
      this.onAlbum();
    } else if (Math.random() < 0.5 && this.subEventIds.length > 0) {
      this.filter = this.filter ? undefined : pick(this.subEventIds);
      const first = await this.loadPage(undefined);
      this.pages = first ? [first] : [];
      this.onAlbum();
    } else {
      await this.refetchPages();
    }
    await this.signMissing();
    this.later(() => this.browse(), this.think());
  }

  // TanStack Query refetches an infinite query's loaded pages one after another, each with the
  // cursor the page before it returned.
  async refetchPages() {
    const count = Math.max(1, this.pages.length);
    const pages = [];
    let cursor;
    for (let i = 0; i < count; i += 1) {
      const page = await this.loadPage(cursor);
      if (!page) break;
      pages.push(page);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    if (pages.length) this.pages = pages;
    this.onAlbum();
  }

  async renewImages() {
    await this.signMissing();
  }

  async refreshToken() {
    // stress.js's phones share an account's token, and a refresh by one would revoke the others'.
    if (!this.session.refreshToken) return;
    if (Date.now() - this.session.signedInAt < APP.refreshTokenMs) return;
    const next = await refreshSession(this.session.refreshToken, this.phase());
    if (!next) return;
    this.session = next;
  }

  // --- The change feed, as change-feed.ts runs it ---------------------------------------------

  // Something changed. With a number, the phone asks only if it is behind it. Every phone in the
  // event heard the same message, so each waits a random part of the longest wait (D-227).
  wake(number, longestWaitMs) {
    if (Number.isFinite(number)) this.heard = Math.max(this.heard, number);
    else this.blind = true;
    if (config.feed) {
      this.cancel(this.lastAskTimer);
      this.lastAskTimer = this.later(
        () => {
          this.blind = true;
          return this.ask();
        },
        APP.lastAskMs + Math.random() * longestWaitMs,
      );
    }
    // The app before S-57 had no such wait.
    this.gather(config.feed ? longestWaitMs : 0);
  }

  // Changes may have gone by unheard.
  catchUp() {
    this.blind = true;
    this.gather();
  }

  // A lone change is taken up at once, or after this phone's part of the longest wait. A burst is
  // taken up once it pauses for 1 s, and at least every 4 s while it lasts, plus that part. The part
  // is drawn once for everything the next run covers. What only this phone knows of has no wait, and
  // takes a photo that was waiting along with it.
  gather(longestWaitMs = 0) {
    const now = Date.now();
    if (longestWaitMs === 0) this.spread = 0;
    else if (this.spread === null) this.spread = Math.random() * longestWaitMs;
    if (this.firstPendingAt === null && now - this.ranAt >= APP.maxWaitMs) {
      if (this.spread === 0) this.takeUp();
      else if (this.gatherTimer === null) {
        this.gatherTimer = this.later(() => this.takeUp(), this.spread);
      }
      return;
    }
    if (this.firstPendingAt === null) this.firstPendingAt = now;
    this.cancel(this.gatherTimer);
    const due = Math.min(now + APP.quietMs, this.firstPendingAt + APP.maxWaitMs) + this.spread;
    this.gatherTimer = this.later(() => this.takeUp(), Math.max(0, due - now));
  }

  // A run already on its way covers this too, and asking now would cut its wait short.
  askIfBehind() {
    if (this.gatherTimer === null && (this.blind || this.isBehind())) this.gather();
  }

  takeUp() {
    this.cancel(this.gatherTimer);
    this.gatherTimer = null;
    this.firstPendingAt = null;
    this.spread = null;
    this.ranAt = Date.now();
    if (!config.feed) this.guard(() => this.refetchAlbum());
    else if (this.blind || this.isBehind()) this.guard(() => this.ask());
  }

  // The number to ask from: the lowest that any loaded page holds.
  lowest() {
    const numbers = this.pages.map((page) => page.number);
    if (this.applied !== undefined) numbers.push(this.applied);
    return numbers.length ? Math.min(...numbers) : undefined;
  }

  isBehind() {
    const lowest = this.lowest();
    return lowest !== undefined && lowest < this.heard;
  }

  // A page loaded.
  onAlbum() {
    if (!config.feed || !this.pages.length) return;
    const numbers = this.pages.map((page) => page.number);
    if (this.applied === undefined) this.applied = Math.min(...numbers);
    this.heard = Math.max(this.heard, ...numbers);
    this.askIfBehind();
  }

  async ask() {
    // A wake during a request is taken up when it ends. The first album page brings the number.
    const since = this.lowest();
    if (this.asking || since === undefined) return;
    this.asking = true;
    this.blind = false;
    this.cancel(this.retryTimer);
    try {
      const res = await phoneApi.changes(this.token(), this.eventId, since, this.phase());
      if (this.stopping) return;
      if (!ok(res)) {
        this.onRefused(res.status);
        return;
      }
      this.failures = 0;
      await this.apply(res.json(), since);
    } finally {
      this.asking = false;
    }
    if (!this.stopping) this.askIfBehind();
  }

  // k6 gives status 0 when no answer came.
  onRefused(status) {
    if (status === 403 || status === 404) {
      this.guard(() => phoneApi.event(this.token(), this.eventId, this.phase()));
      return;
    }
    if (status !== 0 && status < 500 && status !== 429) return;
    this.blind = true;
    const wait = Math.min(APP.retryMaxMs, APP.retryFirstMs * 2 ** this.failures);
    this.retryTimer = this.later(() => this.ask(), wait * (1 + Math.random() / 2));
    this.failures += 1;
  }

  async apply(answer, since) {
    if (answer.reset) {
      this.heard = answer.changeNumber;
      this.applied = answer.changeNumber;
      herdRefetches.add(1, { phase: this.phase() });
      await this.refetchPages();
    } else {
      this.heard = Math.max(this.heard, answer.changeNumber);
      this.patch(answer, since);
      this.applied = Math.max(this.applied, answer.changeNumber);
    }
    await this.signMissing();
  }

  // applyChanges in album/changes.ts, without the order inside a page, which costs no request. Each
  // page is judged by its own number, and a new photo past the loaded pages comes with its own page.
  patch(answer, since) {
    const open = this.pages.map(
      (page) => page.number >= since && page.number < answer.changeNumber,
    );
    const removed = new Set(answer.removed);
    const changed = new Map();
    for (const item of answer.changed) {
      if (!this.filter || item.subEventId === this.filter) changed.set(item.id, photo(item));
    }
    const loaded = new Set();
    for (const page of this.pages) for (const item of page.media) loaded.add(item.id);
    this.pages.forEach((page, index) => {
      if (!open[index]) return;
      page.media = page.media
        .filter((item) => !removed.has(item.id))
        .map((item) => changed.get(item.id) || item);
      page.number = answer.changeNumber;
    });
    for (const item of changed.values()) {
      if (loaded.has(item.id)) continue;
      const at = this.pages.findIndex((page) => page.end === null || !this.isAfter(item, page.end));
      if (at !== -1 && open[at]) this.pages[at].media.push(item);
    }
  }

  // Album order: by sub-event in the schedule's order, which is the order the seed lists them in,
  // then newest capture, then highest id (D-147, D-148).
  isAfter(a, b) {
    const section = this.subEventIds.indexOf(a.subEventId) - this.subEventIds.indexOf(b.subEventId);
    if (section !== 0) return section > 0;
    if (a.capturedAt !== b.capturedAt) return a.capturedAt < b.capturedAt;
    return a.id < b.id;
  }

  // FEED=0, the app before S-57: invalidating ['album', eventId] loads every loaded page again, and
  // the thumbnail map then signs the new photos.
  async refetchAlbum() {
    if (this.refetching) {
      this.refetchAgain = true;
      return;
    }
    this.refetching = true;
    herdRefetches.add(1, { phase: this.phase() });
    try {
      await this.refetchPages();
      await this.signMissing();
    } finally {
      this.refetching = false;
    }
    if (this.refetchAgain && !this.stopping) {
      this.refetchAgain = false;
      await this.refetchAlbum();
    }
  }

  // --- The live connection, GET /events/{eventId}/live (D-223) ----------------------------------

  // The phone names no topic and sends nothing. k6 answers the API's pings itself.
  connect() {
    const askedAt = Date.now();
    const ws = new WebSocket(`${config.wsUrl}/events/${this.eventId}/live`, null, {
      headers: { Authorization: `Bearer ${this.token()}` },
      tags: { ep: 'live', phase: this.phase() },
    });
    this.ws = ws;
    let opened = false;
    let error = '';

    ws.addEventListener('open', () => {
      if (this.stopping) return;
      opened = true;
      const phase = this.phase();
      liveMetrics.joinOk.add(true, { phase });
      liveMetrics.joinTime.add(Date.now() - askedAt, { phase });
      liveMetrics.socketsOpened.add(1, { phase });
      this.connection = { eventId: this.eventId, openedAt: Date.now(), heard: [] };
      this.reconnectTries = 0;
      this.cancel(this.downTimer);
      this.downTimer = null;
      // Changes from before it opened are heard of only by asking, the first time too.
      this.catchUp();
      if (this.connectedOnce) this.recheckEvent();
      this.connectedOnce = true;
    });

    ws.addEventListener('message', (event) => this.guard(() => this.onMessage(event.data)));

    // A socket error always ends in a close, which is counted below, so the error itself is not.
    ws.addEventListener('error', (event) => {
      error = String((event && event.error) || '');
      noteLoadMachine(error);
    });

    ws.addEventListener('close', (event) => {
      if (this.stopping || this.ws !== ws) return;
      const phase = this.phase();
      const code = (event && event.code) || 1006;
      this.ws = null;
      if (opened) {
        this.endConnection(code);
      } else {
        liveMetrics.joinOk.add(false, { phase });
        liveMetrics.socketsRefused.add(1, { phase });
        if (this.noteRefusal) this.noteRefusal(error || `closed with ${code}`);
      }
      liveMetrics.serverCloses.add(1, { phase });
      this.guard(() => this.onLost(code));
    });
  }

  endConnection(code) {
    if (!this.connection) return;
    if (this.onConnection) this.onConnection({ ...this.connection, closedAt: Date.now(), code });
    this.connection = null;
  }

  // What the app does for each close code, as packages/shared-types/src/live.ts lists it.
  async onLost(code) {
    this.askWhileDown();
    if (code === CLOSE.tooManySockets) {
      this.parked = true;
      return;
    }
    if (code === CLOSE.accessChanged || code === CLOSE.eventDeleted) {
      const res = await this.recheckEvent();
      if (code === CLOSE.eventDeleted || !ok(res)) return;
    }
    let wait = APP.reconnectMs[this.reconnectTries] || APP.reconnectMs[APP.reconnectMs.length - 1];
    this.reconnectTries += 1;
    // Half as long again at most, so the phones that lost one server do not return in one second.
    wait *= 1 + Math.random() / 2;
    if (code === CLOSE.restarting) wait = Math.random() * APP.restartSpreadMs;
    this.later(() => this.connect(), wait);
  }

  // connection-watch.ts: without its connection the phone asks the feed and the event on a timer.
  askWhileDown() {
    if (this.downTimer !== null) return;
    const wait = (attempt) => {
      const ms = Math.min(APP.retryMaxMs, APP.retryFirstMs * 2 ** attempt);
      this.downTimer = this.later(
        () => {
          this.catchUp();
          this.guard(() => this.recheckEvent());
          wait(attempt + 1);
        },
        ms * (1 + Math.random() / 2),
      );
    };
    this.downTimer = this.later(() => wait(0), APP.settleMs);
  }

  recheckEvent() {
    return phoneApi.event(this.token(), this.eventId, this.phase());
  }

  // LiveMessage. The app takes a message it does not know as `catch_up`.
  onMessage(text) {
    if (this.stopping || !this.connection) return undefined;
    const { type, changeNumber, longestWaitMs } = JSON.parse(text);
    const at = Date.now() - this.connection.openedAt;
    if (type === 'changes' && Number.isInteger(longestWaitMs) && longestWaitMs >= 0) {
      liveMetrics.mediaMessages.add(1, { phase: this.phase() });
      this.connection.heard.push([changeNumber, at]);
      this.wake(changeNumber, longestWaitMs);
      return undefined;
    }
    if (type !== 'event') {
      this.connection.heard.push([null, at]);
      this.catchUp();
    }
    return this.recheckEvent();
  }
}

function photo(item) {
  return {
    id: item.id,
    version: item.variantVersion,
    subEventId: item.subEventId,
    capturedAt: Date.parse(item.capturedAt),
  };
}

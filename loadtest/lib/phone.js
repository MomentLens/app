import { Counter, Rate, Trend } from 'k6/metrics';
import { WebSocket } from 'k6/websockets';

import { noteLoadMachine, phoneApi, refreshSession } from './api.js';
import { APP, config, pick, randomBetween } from './config.js';

export const realtimeMetrics = {
  joinOk: new Rate('realtime_join_ok'),
  joinTime: new Trend('realtime_join_duration', true),
  // Every close the phone did not ask for, a refused connection included.
  serverCloses: new Counter('realtime_server_closes'),
  socketsOpened: new Counter('realtime_sockets_opened'),
  socketsRefused: new Counter('realtime_sockets_refused'),
  channelErrors: new Counter('realtime_channel_errors'),
  mediaMessages: new Counter('realtime_media_messages'),
  deliveryLag: new Trend('realtime_delivery_lag', true),
};
// Loads of the whole album that a live update caused. With the feed there are none, unless the
// server answers `reset`.
export const herdRefetches = new Counter('herd_refetches');
// A bug in this script, not a server failure. Any count fails the run so it is never mistaken
// for a result.
export const scriptErrors = new Counter('script_errors');

function ok(res) {
  return res.status >= 200 && res.status < 300;
}

// Realtime's commit_timestamp may carry microseconds, which not every Date parser reads.
function parseTimestamp(text) {
  if (typeof text !== 'string') return NaN;
  return Date.parse(text.replace(/(\.\d{3})\d+/, '$1'));
}

// One guest's phone with one event open, from sign-in to the end of the run. It makes the calls
// the event shell and Home tab make (src/app/(app)/event/[id]/), holds the Realtime channel from
// use-media-realtime.ts, and on each change asks the change feed as change-feed.ts does. With FEED=0
// it loads the album again instead, as the app did before S-57. Resolves at endAt, in ms. phaseNow
// names the part of the run each request is counted under.
export function runPhone(options) {
  return new Phone(options).run();
}

class Phone {
  constructor({ phaseNow, endAt, session, event }) {
    this.phaseNow = phaseNow;
    this.endAt = endAt;
    this.session = session;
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
    this.joinRef = 0;
    this.ref = 0;
    this.reconnectTries = 0;
    this.subscribedOnce = false;
    // change-feed.ts's fields, by the same names.
    this.applied = undefined;
    this.heard = 0;
    this.blind = false;
    this.asking = false;
    this.failures = 0;
    this.ranAt = -Infinity;
    this.firstPendingAt = null;
    this.gatherTimer = null;
    this.lastAskTimer = null;
    this.retryTimer = null;
    // FEED=0 only.
    this.refetching = false;
    this.refetchAgain = false;
    this.topic = `realtime:media:event:${this.eventId}:1`;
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
          if (this.ws) this.ws.close(1000);
          resolve();
        },
        Math.max(0, this.endAt - Date.now()),
      );
      if (config.realtime) this.connect();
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
    // realtime-js sends the new token to every joined channel.
    if (this.ws && this.joined) {
      this.send([
        String(this.joinRef),
        this.nextRef(),
        this.topic,
        'access_token',
        {
          access_token: next.accessToken,
        },
      ]);
    }
  }

  // --- The change feed, as change-feed.ts runs it ---------------------------------------------

  // Something changed. With a number, the phone asks only if it is behind it.
  wake(number) {
    if (Number.isFinite(number)) this.heard = Math.max(this.heard, number);
    else this.blind = true;
    if (config.feed) {
      this.cancel(this.lastAskTimer);
      this.lastAskTimer = this.later(() => {
        this.blind = true;
        return this.ask();
      }, APP.lastAskMs);
    }
    this.gather();
  }

  // Changes may have gone by unheard.
  catchUp() {
    this.blind = true;
    this.gather();
  }

  // A lone change is taken up at once. A burst is taken up once it pauses for 1 s, and at least
  // every 4 s while it lasts. The app before S-57 waited the same way.
  gather() {
    const now = Date.now();
    if (this.gatherTimer === null && now - this.ranAt >= APP.maxWaitMs) {
      this.takeUp();
      return;
    }
    if (this.firstPendingAt === null) this.firstPendingAt = now;
    this.cancel(this.gatherTimer);
    const wait = Math.max(0, Math.min(APP.quietMs, this.firstPendingAt + APP.maxWaitMs - now));
    this.gatherTimer = this.later(() => this.takeUp(), wait);
  }

  takeUp() {
    this.cancel(this.gatherTimer);
    this.gatherTimer = null;
    this.firstPendingAt = null;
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
    if (this.blind || this.isBehind()) this.gather();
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
    if (!this.stopping && (this.blind || this.isBehind())) this.gather();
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

  nextRef() {
    this.ref += 1;
    return String(this.ref);
  }

  send(message) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(message));
  }

  // Phoenix protocol vsn 2.0.0, as realtime-js 2.116.0 speaks it: every message is a JSON array
  // [join_ref, ref, topic, event, payload].
  connect() {
    const url = `${config.wsUrl}/realtime/v1/websocket?apikey=${encodeURIComponent(
      config.publishableKey,
    )}&vsn=2.0.0`;
    const ws = new WebSocket(url, null, { tags: { ep: 'realtime', phase: this.phase() } });
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.joined = false;
    let heartbeat = null;

    let opened = false;

    ws.addEventListener('open', () => {
      opened = true;
      realtimeMetrics.socketsOpened.add(1, { phase: this.phase() });
      this.join();
      heartbeat = setInterval(() => {
        this.send([null, this.nextRef(), 'phoenix', 'heartbeat', {}]);
      }, APP.heartbeatMs);
      this.timers.add(heartbeat);
    });

    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      this.guard(() => this.onMessage(JSON.parse(event.data)));
    });

    // A socket error always ends in a close, which is counted below, so the error itself is not.
    ws.addEventListener('error', (event) => noteLoadMachine(event && event.error));

    ws.addEventListener('close', (event) => {
      if (heartbeat !== null) {
        clearInterval(heartbeat);
        this.timers.delete(heartbeat);
      }
      if (this.stopping || this.ws !== ws) return;
      if (!opened) realtimeMetrics.socketsRefused.add(1, { phase: this.phase() });
      realtimeMetrics.serverCloses.add(1, {
        phase: this.phase(),
        code: String(event && event.code !== undefined ? event.code : 'none'),
      });
      this.reconnect();
    });
  }

  reconnect() {
    this.reconnectTries += 1;
    const delay = APP.reconnectMs[this.reconnectTries - 1] || 10000;
    this.later(() => this.connect(), delay);
  }

  join() {
    this.joinRef += 1;
    const ref = String(this.joinRef);
    this.joinStartedAt = Date.now();
    this.pendingJoin = ref;
    this.send([
      ref,
      ref,
      this.topic,
      'phx_join',
      {
        config: {
          broadcast: { ack: false, self: false },
          presence: { key: '', enabled: false },
          postgres_changes: [
            { event: '*', schema: 'public', table: 'media', filter: `event_id=eq.${this.eventId}` },
            { event: '*', schema: 'public', table: 'event', filter: `id=eq.${this.eventId}` },
          ],
          private: false,
        },
        access_token: this.token(),
      },
    ]);
  }

  onMessage([, ref, topic, event, payload]) {
    if (topic !== this.topic) return;
    const phase = this.phase();
    if (event === 'phx_reply' && ref === this.pendingJoin) {
      this.pendingJoin = null;
      const joined = payload && payload.status === 'ok';
      realtimeMetrics.joinOk.add(joined, { phase });
      if (!joined) {
        realtimeMetrics.channelErrors.add(1, { phase, reason: 'join_refused' });
        console.warn(`join refused: ${JSON.stringify(payload).slice(0, 300)}`);
        return;
      }
      realtimeMetrics.joinTime.add(Date.now() - this.joinStartedAt, { phase });
      this.joined = true;
      this.reconnectTries = 0;
      // A rejoin after a dropped connection may have missed changes.
      if (this.subscribedOnce) {
        this.catchUp();
        this.guard(() => phoneApi.event(this.token(), this.eventId, phase));
      }
      this.subscribedOnce = true;
      return;
    }
    if (event === 'system' && payload && payload.status === 'error') {
      realtimeMetrics.channelErrors.add(1, { phase, reason: 'system' });
      console.warn(`system error: ${JSON.stringify(payload).slice(0, 300)}`);
      return;
    }
    if (event === 'phx_error' || event === 'phx_close') {
      realtimeMetrics.channelErrors.add(1, { phase, reason: event });
      this.joined = false;
      if (!this.stopping) {
        this.reconnectTries += 1;
        this.later(() => this.join(), APP.reconnectMs[this.reconnectTries - 1] || 10000);
      }
      return;
    }
    if (event === 'postgres_changes' && payload && payload.data) {
      const { table, commit_timestamp: committedAt, type, record } = payload.data;
      if (table === 'media') {
        realtimeMetrics.mediaMessages.add(1, { phase, type: String(type) });
        const lag = Date.now() - parseTimestamp(committedAt);
        if (Number.isFinite(lag)) realtimeMetrics.deliveryLag.add(lag, { phase });
        // A photo still waiting for the worker is in nobody's album. Only its uploader hears of it.
        const waiting =
          record &&
          record.processed_at === null &&
          !record.deleted_at &&
          Number(record.variant_version) === 0;
        if (!waiting) this.wake(record ? Number(record.change_number) : undefined);
      } else if (table === 'event') {
        // recheckEvent: the event query refetches.
        this.guard(() => phoneApi.event(this.token(), this.eventId, phase));
      }
      return;
    }
    // Realtime sends no row for a photo that was taken down, so the database says so itself.
    if (event === 'broadcast' && payload && payload.event === 'photo_unpublished') this.wake();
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

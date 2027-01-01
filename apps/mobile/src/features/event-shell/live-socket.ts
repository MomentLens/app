import { LIVE_CLOSE, LiveMessage } from '@momentlens/shared-types';

// The phone's side of GET /events/{eventId}/live, the WebSocket an open event holds (D-192, D-223).
// It keeps one connection open, brings it back when it ends, and passes on what it hears. The phone
// never sends anything on it, a ping included: React Native's Android `ping()` sends an empty
// message, and the API cuts off a phone that sends one.

// The waits before each new try, the last one for every later try. loadtest/lib/config.js has the
// same ones, so a load run brings its phones back at the app's pace.
const RECONNECT_MS = [1000, 2000, 5000, 10_000];
// The longest random wait after the API says it is restarting.
const RESTART_SPREAD_MS = 10_000;
// React Native never gives up on a server that takes the connection and then answers nothing.
const OPEN_TIMEOUT_MS = 15_000;

// React Native's constructor takes headers. The app compiles against the browser's, which does not.
type OpenWebSocket = new (
  url: string,
  protocols: null,
  options: { headers: Record<string, string> },
) => WebSocket;

const CLOSE_NORMAL = 1000;
// What a connection that ended without a close code reports.
const CLOSE_ABNORMAL = 1006;

interface LiveSocketDeps {
  // The address and a token to connect with. `spent` is a token the API has said ran out.
  connection(spent?: string): Promise<{ url: string; token: string }>;
  // False while the app is hidden or the phone is offline. `resume` ends that wait.
  useful(): boolean;
  random(): number;
  // Connected. `again` when changes may have gone by since the first try.
  onOpen(again: boolean): void;
  // Not connected, or no longer. Each failed try says so again.
  onLost(): void;
  onMessage(message: LiveMessage): void;
  // After the member's access changed: whether they may still open the event.
  stillMember(): Promise<boolean>;
}

function read(data: unknown): LiveMessage {
  try {
    const parsed = LiveMessage.safeParse(JSON.parse(String(data)));
    if (parsed.success) return parsed.data;
  } catch {
    // Not JSON. Treated as the message below.
  }
  // A kind this build does not know still says that something changed.
  return { type: 'catch_up' };
}

export class LiveSocket {
  private ws: WebSocket | undefined;
  // Counts up whenever what came before stops mattering, so a late answer can tell.
  private turn = 0;
  // Asking for a token, connecting or connected.
  private busy = false;
  private ended = false;
  private tries = 0;
  private missed = false;
  private token: string | undefined;
  private spent: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private deps: LiveSocketDeps) {}

  start(): void {
    void this.connect();
  }

  // The app or the network came back, so there is no reason to wait out the timer.
  resume(): void {
    if (!this.busy) void this.connect();
  }

  // The same, when even an open connection may be dead with nobody having said so.
  replace(): void {
    if (this.ended) return;
    if (this.busy) {
      this.missed = true;
      this.letGo();
      this.deps.onLost();
    }
    void this.connect();
  }

  stop(): void {
    this.ended = true;
    this.letGo();
  }

  private letGo(): void {
    this.turn += 1;
    this.busy = false;
    clearTimeout(this.timer);
    const { ws } = this;
    this.ws = undefined;
    ws?.close(CLOSE_NORMAL);
  }

  private async connect(): Promise<void> {
    if (this.ended) return;
    clearTimeout(this.timer);
    if (!this.deps.useful()) {
      this.missed = true;
      this.deps.onLost();
      return;
    }
    this.busy = true;
    this.turn += 1;
    const { turn } = this;
    let target: { url: string; token: string };
    try {
      target = await this.deps.connection(this.spent);
    } catch {
      if (turn === this.turn) this.lost(CLOSE_ABNORMAL);
      return;
    }
    if (turn !== this.turn) return;
    this.token = target.token;

    const ws = new (WebSocket as unknown as OpenWebSocket)(target.url, null, {
      headers: { Authorization: `Bearer ${target.token}` },
    });
    this.ws = ws;
    this.timer = setTimeout(() => {
      this.letGo();
      this.lost(CLOSE_ABNORMAL);
    }, OPEN_TIMEOUT_MS);
    ws.addEventListener('open', () => {
      // Android ignores a close while connecting, so one that was let go of can still open.
      if (this.ws !== ws) {
        ws.close(CLOSE_NORMAL);
        return;
      }
      clearTimeout(this.timer);
      const again = this.missed;
      this.tries = 0;
      this.missed = true;
      this.spent = undefined;
      this.deps.onOpen(again);
    });
    ws.addEventListener('message', (event) => {
      if (this.ws === ws) this.deps.onMessage(read(event.data));
    });
    // An error always ends in a close. A refusal before the connection opened, such as a 403, comes
    // as a close with no code, and the timer's requests then say what is wrong (use-live-updates.ts).
    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.lost(event.code ?? CLOSE_ABNORMAL);
    });
  }

  // What the app does for each code is the table in packages/shared-types/src/live.ts.
  private lost(code: number): void {
    this.busy = false;
    this.missed = true;
    clearTimeout(this.timer);
    this.deps.onLost();
    switch (code) {
      case LIVE_CLOSE.eventDeleted:
        this.ended = true;
        void this.deps.stillMember();
        return;
      case LIVE_CLOSE.tooManySockets:
        // The next return to the app connects again.
        return;
      case LIVE_CLOSE.accessChanged:
        void this.checkAccess();
        return;
      case LIVE_CLOSE.restarting:
        this.connectIn(this.deps.random() * RESTART_SPREAD_MS);
        return;
      case LIVE_CLOSE.tokenExpired:
        this.spent = this.token;
    }
    this.connectSoon();
  }

  private async checkAccess(): Promise<void> {
    const { turn } = this;
    const member = await this.deps.stillMember();
    // The app came back and connected meanwhile, or the event closed.
    if (turn !== this.turn) return;
    if (member) this.connectSoon();
    else this.ended = true;
  }

  private connectSoon(): void {
    const wait = RECONNECT_MS[Math.min(this.tries, RECONNECT_MS.length - 1)]!;
    this.tries += 1;
    // Up to half as long again, so the phones that lost one server do not return together.
    this.connectIn(wait * (1 + this.deps.random() / 2));
  }

  private connectIn(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.connect(), ms);
  }
}

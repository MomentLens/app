import { once } from 'node:events';
import { connect } from 'node:net';

import { WebSocket } from 'ws';

import { LiveMessage } from '@momentlens/shared-types';

export interface Phone {
  // Every message as it came, each one valid by the contract.
  heard: string[];
  // Resolves to the close code.
  closed: Promise<number>;
  // Resolves once every message the API sent before this call has arrived.
  settle(): Promise<void>;
  socket: WebSocket;
}

// A phone connected to GET /events/{eventId}/live. Rejects when the API refuses it.
export async function openPhone(port: number, path: string, token: string): Promise<Phone> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const heard: string[] = [];
  socket.on('message', (data) => {
    const text = (data as Buffer).toString();
    LiveMessage.parse(JSON.parse(text));
    heard.push(text);
  });
  const closed = new Promise<number>((resolve) => socket.once('close', resolve));
  await once(socket, 'open');
  return {
    heard,
    closed,
    socket,
    // Pongs come back in order with messages.
    async settle() {
      const pong = once(socket, 'pong');
      socket.ping();
      await pong;
    },
  };
}

// The HTTP answer to an upgrade that is refused. ws hides its body, and Bun's ws its status.
export async function refusal(port: number, path: string, headers: Record<string, string> = {}) {
  const socket = connect(port, '127.0.0.1');
  const lines = Object.entries({
    Host: 'api',
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    ...headers,
  }).map(([name, value]) => `${name}: ${value}`);
  socket.write(`GET ${path} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
  let text = '';
  socket.on('data', (chunk: Buffer) => {
    text += chunk.toString();
    // Accepted, so the connection would stay open.
    if (text.startsWith('HTTP/1.1 101')) socket.destroy();
  });
  await once(socket, 'close');
  const [head = '', body = ''] = text.split('\r\n\r\n');
  return { status: Number(head.split(' ')[1]), head: head.toLowerCase(), body };
}

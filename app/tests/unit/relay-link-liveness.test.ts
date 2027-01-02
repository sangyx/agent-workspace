// The relay link can die without a close event (the computer slept): it is checked, and made again when silent.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RELAY_BEAT_MS, RELAY_DEAD_MS, RemoteAccess } from '../../src/main/remote-access';

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static made: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  private on: Record<string, Array<(e: unknown) => void>> = {};
  constructor(public url: string) {
    FakeSocket.made.push(this);
  }
  addEventListener(type: string, cb: (e: unknown) => void) {
    (this.on[type] ??= []).push(cb);
  }
  fire(type: string, e: unknown = {}) {
    for (const cb of this.on[type] ?? []) cb(e);
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.fire('open');
  }
  send(s: string) {
    this.sent.push(s);
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
}

let real: unknown;
beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.made = [];
  real = (globalThis as { WebSocket?: unknown }).WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket;
});
afterEach(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = real;
  vi.useRealTimers();
});

function access() {
  const file = join(mkdtempSync(join(tmpdir(), 'amw-relay-')), 'remote.json');
  writeFileSync(file, JSON.stringify({ relay: 'https://relay.test', enabled: true, hostId: 'h1', token: 't1', phones: {}, pending: {} }));
  const snapshot = () => ({ tasks: [], projects: [], attention: [], capabilities: [] }) as never;
  const workspace = { onChange: () => () => {}, onTranscript: () => () => {}, snapshot, transcript: () => [] } as never;
  return new RemoteAccess({ file, workspace, host: 'mac', version: '1' });
}

it('asks the relay when quiet, and makes the link again once it stays silent', () => {
  const ra = access();
  expect(FakeSocket.made).toHaveLength(1);
  const first = FakeSocket.made[0];
  first.open();
  vi.advanceTimersByTime(RELAY_BEAT_MS);
  expect(first.sent.some((s) => JSON.parse(s).t === 'devices')).toBe(true);
  vi.advanceTimersByTime(RELAY_DEAD_MS);
  expect(FakeSocket.made.length).toBeGreaterThan(1);
  ra.stop();
});

it('keeps a link the relay answers', () => {
  const ra = access();
  const first = FakeSocket.made[0];
  first.open();
  for (let i = 0; i < 6; i++) {
    vi.advanceTimersByTime(RELAY_BEAT_MS);
    first.fire('message', { data: JSON.stringify({ t: 'devices', list: [] }) });
  }
  expect(FakeSocket.made).toHaveLength(1);
  ra.stop();
});

it('makes the link again when the socket closed without telling', () => {
  const ra = access();
  const first = FakeSocket.made[0];
  first.open();
  first.readyState = FakeSocket.CLOSED;
  vi.advanceTimersByTime(RELAY_BEAT_MS);
  expect(FakeSocket.made).toHaveLength(2);
  ra.stop();
});

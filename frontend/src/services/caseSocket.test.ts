import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiBaseUrl } from '../lib/api';
import { subscribeToCaseStatus } from './caseSocket';

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
  }

  // Test helpers
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  receive(data: unknown) {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }

  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const SNAPSHOT = {
  type: 'snapshot',
  documents: [{ id: 'd1' }],
  case: { complete: false },
  case_match: { status: 'ok' },
};

let fetchMock: ReturnType<typeof vi.fn>;
let ticketCounter: number;

function ticketResponse(): Response {
  ticketCounter += 1;
  return new Response(JSON.stringify({ ticket: `t${ticketCounter}` }), { status: 200 });
}

// Lets the ticket fetch and its .then chain settle without advancing the reconnect timers.
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  ticketCounter = 0;
  fetchMock = vi.fn(async () => ticketResponse());
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('connecting', () => {
  it('mints a ticket for the case with credentials and the CSRF header, then opens the socket with it', async () => {
    subscribeToCaseStatus('case 1/x', vi.fn());
    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${apiBaseUrl}/ws/tickets?case_id=case+1%2Fx`);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(new Headers(init.headers).get('X-Requested-With')).toBe('fetch');

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toBe(
      `${apiBaseUrl.replace(/^http/, 'ws')}/ws/cases/case%201%2Fx?ticket=t1`,
    );
  });

  it('reports connected on open', async () => {
    const onConnectionChange = vi.fn();
    subscribeToCaseStatus('c', vi.fn(), onConnectionChange);
    await settle();
    FakeWebSocket.instances[0].open();
    expect(onConnectionChange).toHaveBeenCalledWith(true);
  });

  it('works without a connection callback', async () => {
    subscribeToCaseStatus('c', vi.fn());
    await settle();
    FakeWebSocket.instances[0].open();
    FakeWebSocket.instances[0].drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });
});

describe('messages', () => {
  async function connected(onSnapshot = vi.fn()) {
    subscribeToCaseStatus('c', onSnapshot);
    await settle();
    const socket = FakeWebSocket.instances[0];
    socket.open();
    return { socket, onSnapshot };
  }

  it('turns a snapshot message into a CaseStatusSnapshot', async () => {
    const { socket, onSnapshot } = await connected();
    socket.receive(SNAPSHOT);
    expect(onSnapshot).toHaveBeenCalledWith({
      documents: [{ id: 'd1' }],
      caseSummary: { complete: false },
      caseMatch: { status: 'ok' },
    });
  });

  it('sets caseMatch to null when the backend sent none', async () => {
    const { socket, onSnapshot } = await connected();
    socket.receive({ ...SNAPSHOT, case_match: undefined });
    expect(onSnapshot.mock.calls[0][0].caseMatch).toBeNull();
  });

  it('ignores malformed JSON and carries on with the next message', async () => {
    const { socket, onSnapshot } = await connected();
    socket.receive('{not json');
    expect(onSnapshot).not.toHaveBeenCalled();
    socket.receive(SNAPSHOT);
    expect(onSnapshot).toHaveBeenCalledTimes(1);
  });

  it('ignores messages that are not snapshots', async () => {
    const { socket, onSnapshot } = await connected();
    socket.receive({ type: 'pong' });
    socket.receive({});
    expect(onSnapshot).not.toHaveBeenCalled();
  });
});

describe('refresh', () => {
  it('sends a bare refresh frame while the socket is open', async () => {
    const sub = subscribeToCaseStatus('c', vi.fn());
    await settle();
    const socket = FakeWebSocket.instances[0];
    socket.open();
    sub.refresh();
    expect(socket.sent).toEqual(['refresh']);
  });

  it('does nothing before the socket opens or before it exists', async () => {
    const sub = subscribeToCaseStatus('c', vi.fn());
    sub.refresh(); // ticket still pending: no socket yet
    await settle();
    sub.refresh(); // socket exists but is still connecting
    expect(FakeWebSocket.instances[0].sent).toEqual([]);
  });

  it('does nothing after the socket dropped', async () => {
    const sub = subscribeToCaseStatus('c', vi.fn());
    await settle();
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.drop();
    sub.refresh();
    expect(socket.sent).toEqual([]);
  });
});

describe('reconnect backoff', () => {
  // random = 1 gives the full delay (1 s, 2 s, 4 s ... 30 s); random = 0 gives half of it.
  async function expectDelays(fullDelays: number[], random: number) {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const factor = random === 1 ? 1 : 0.5;
    for (const [index, full] of fullDelays.entries()) {
      const delay = full * factor;
      const before = fetchMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(fetchMock.mock.calls.length, `before retry ${index + 1}`).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock.mock.calls.length, `at retry ${index + 1}`).toBe(before + 1);
    }
  }

  beforeEach(() => {
    fetchMock.mockImplementation(async () => new Response('', { status: 503 }));
  });

  it('doubles from 1 s and caps at 30 s (full jitter)', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    subscribeToCaseStatus('c', vi.fn());
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expectDelays([1000, 2000, 4000, 8000, 16000, 30000, 30000], 1);
  });

  it('draws each delay between half and the full backoff (no jitter floor)', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    subscribeToCaseStatus('c', vi.fn());
    await settle();
    await expectDelays([1000, 2000, 4000, 8000, 16000, 30000], 0);
  });

  it('also retries when the ticket request never gets a response', async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError('Failed to fetch');
    });
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const onConnectionChange = vi.fn();
    subscribeToCaseStatus('c', vi.fn(), onConnectionChange);
    await settle();
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);
    await expectDelays([1000, 2000], 1);
  });

  it('reconnects with a fresh ticket after a dropped connection', async () => {
    fetchMock.mockImplementation(async () => ticketResponse());
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const onConnectionChange = vi.fn();
    subscribeToCaseStatus('c', vi.fn(), onConnectionChange);
    await settle();
    FakeWebSocket.instances[0].open();
    FakeWebSocket.instances[0].drop();
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1].url).toMatch(/ticket=t2$/);
  });

  it('keeps the backoff growing across drops until a snapshot arrives, then starts over at 1 s', async () => {
    fetchMock.mockImplementation(async () => ticketResponse());
    vi.spyOn(Math, 'random').mockReturnValue(1);
    subscribeToCaseStatus('c', vi.fn());
    await settle();

    // Opens but drops before any snapshot: not proven yet, so the delay doubles (1 s, then 2 s).
    FakeWebSocket.instances[0].open();
    FakeWebSocket.instances[0].drop();
    await vi.advanceTimersByTimeAsync(1000);
    FakeWebSocket.instances[1].open();
    FakeWebSocket.instances[1].drop();
    await vi.advanceTimersByTimeAsync(1999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(3);

    // A snapshot resets it.
    FakeWebSocket.instances[2].open();
    FakeWebSocket.instances[2].receive(SNAPSHOT);
    FakeWebSocket.instances[2].drop();
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeWebSocket.instances).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(4);
  });
});

describe('unsubscribe', () => {
  it('closes the socket and stops reconnecting', async () => {
    const onConnectionChange = vi.fn();
    const sub = subscribeToCaseStatus('c', vi.fn(), onConnectionChange);
    await settle();
    const socket = FakeWebSocket.instances[0];
    socket.open();

    sub.unsubscribe();
    expect(socket.closed).toBe(true);
    socket.drop(); // the browser fires close after close()
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending reconnect timer', async () => {
    const sub = subscribeToCaseStatus('c', vi.fn());
    await settle();
    FakeWebSocket.instances[0].open();
    FakeWebSocket.instances[0].drop();
    sub.unsubscribe();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not open a socket for a ticket that arrives after unsubscribing', async () => {
    const sub = subscribeToCaseStatus('c', vi.fn());
    sub.unsubscribe();
    await settle();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });
});

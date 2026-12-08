import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A bulk close on the signals page (Acknowledge all, Close all) makes the server
// send one `signal` frame per signal and one `session_brief` frame per loose end,
// and every frame used to make every surface re-read its whole list at once: 369
// background notifications acknowledged in one go would have read the 400 KB
// open-signals list 369 times. The frames of one burst now share one re-read.

const connectSessionSSE = vi.fn();
const connectListSSE = vi.fn();

vi.mock('../src/sync/sse.js', () => ({
  connectSessionSSE: (...args: unknown[]) => connectSessionSSE(...args),
  connectListSSE: (...args: unknown[]) => connectListSSE(...args),
}));

const { SyncEngine, FRAME_REREAD_WINDOW_MILLISECONDS } = await import('../src/sync/SyncEngine.js');
const { createChatStore } = await import('../src/store/ChatStore.js');
const { subscribeToSignalChanges } = await import('../src/store/signalResolve.js');
const { subscribeToSessionBriefChanges } = await import('../src/store/sessionBriefChanges.js');
const { oneRunPerWindow } = await import('../src/sync/oneRunPerWindow.js');
type ApiClient = import('../src/net/ApiClient.js').ApiClient;
type SessionCache = import('../src/cache/SessionCache.js').SessionCache;

function engine() {
  const store = createChatStore();
  const api = {
    fetchFor: () => vi.fn(),
    basePath: '/api/bridge',
    getValidators: vi.fn(async () => ({})),
    listFolders: vi.fn(async () => []),
  } as unknown as ApiClient;
  const cache = {
    isEnabled: false,
    putTurns: vi.fn(async () => {}),
    scheduleTurnsWrite: vi.fn(),
    flushTurnsWrites: vi.fn(async () => {}),
  } as unknown as SessionCache;
  return new SyncEngine({ store, api, cache });
}

/** A list stream that says hello, sends `frames`, and then stays open. */
function listStreamSending(frames: object[]): void {
  connectListSSE.mockImplementation(async function* (_fetch: unknown, _base: unknown, abort: AbortSignal) {
    yield { type: 'hello', resume: 'none' };
    for (const frame of frames) yield frame;
    await new Promise<void>((resolve) => abort.addEventListener('abort', () => resolve()));
  });
}

let running: { stop: () => void } | null = null;
const unsubscribes: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  running?.stop();
  running = null;
  for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
  connectListSSE.mockReset();
  connectSessionSSE.mockReset();
  vi.useRealTimers();
});

describe('a burst of frames is one re-read', () => {
  it('announces the signals once for every signal frame in the window, and only at its end', async () => {
    listStreamSending([
      { type: 'signal', sessionId: 'br_a' },
      { type: 'signal', sessionId: 'br_b' },
      { type: 'signal', sessionId: 'br_a' },
    ]);
    let announcements = 0;
    unsubscribes.push(subscribeToSignalChanges(() => (announcements += 1)));
    const sync = engine();
    running = sync;
    sync.start();

    await vi.advanceTimersByTimeAsync(FRAME_REREAD_WINDOW_MILLISECONDS - 1);
    expect(announcements).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(announcements).toBe(1);
    await vi.advanceTimersByTimeAsync(FRAME_REREAD_WINDOW_MILLISECONDS * 4);
    expect(announcements).toBe(1);
  });

  it('announces the briefs once for every brief frame in the window', async () => {
    listStreamSending([
      { type: 'session_brief', sessionId: 'br_a' },
      { type: 'session_brief', sessionId: 'br_a' },
    ]);
    let announcements = 0;
    unsubscribes.push(subscribeToSessionBriefChanges(() => (announcements += 1)));
    const sync = engine();
    running = sync;
    sync.start();

    await vi.advanceTimersByTimeAsync(FRAME_REREAD_WINDOW_MILLISECONDS);
    expect(announcements).toBe(1);
  });

  it('announces nothing once the engine has stopped', async () => {
    listStreamSending([{ type: 'signal', sessionId: 'br_a' }]);
    let announcements = 0;
    unsubscribes.push(subscribeToSignalChanges(() => (announcements += 1)));
    const sync = engine();
    sync.start();
    await vi.advanceTimersByTimeAsync(1);
    sync.stop();

    await vi.advanceTimersByTimeAsync(FRAME_REREAD_WINDOW_MILLISECONDS * 2);
    expect(announcements).toBe(0);
  });
});

describe('oneRunPerWindow', () => {
  it('runs once at the end of the window for every request made in it', () => {
    let runs = 0;
    const reread = oneRunPerWindow(() => (runs += 1), 250);
    reread.request();
    vi.advanceTimersByTime(200);
    reread.request();
    expect(runs).toBe(0);
    vi.advanceTimersByTime(50);
    expect(runs).toBe(1);
  });

  it('does not slide the window, so a steady stream of requests still runs', () => {
    let runs = 0;
    const reread = oneRunPerWindow(() => (runs += 1), 250);
    for (let elapsed = 0; elapsed < 1000; elapsed += 50) {
      reread.request();
      vi.advanceTimersByTime(50);
    }
    expect(runs).toBe(4);
  });

  it('starts a new window for a request after a run, and runs nothing once cancelled', () => {
    let runs = 0;
    const reread = oneRunPerWindow(() => (runs += 1), 250);
    reread.request();
    vi.advanceTimersByTime(250);
    reread.request();
    reread.cancel();
    vi.advanceTimersByTime(1000);
    expect(runs).toBe(1);
  });
});

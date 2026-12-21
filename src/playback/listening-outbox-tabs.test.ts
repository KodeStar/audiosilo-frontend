import { Platform } from 'react-native';

import type { ListeningEvent, ListeningSyncRequest } from '@/api/types';
import { fakeWebLocks } from '@/testing/fake-web-locks';
import { fakeBrowser, type FakeTab, sleep, until } from '@/testing/fake-browser';

// The listening outbox across the tabs of the web player (fe#123, fe#211): each tab is its
// own copy of the module (`jest.isolateModules`), with its own memory and its own client,
// over one browser's shared storage (`fakeBrowser`). What one tab knows only in memory
// (which requests are out, what was taken back, what a request carried) another tab can
// only read from the stored outbox.

/** The tab whose modules are being loaded: each mock factory below runs once per tab. */
let mockTab: FakeTab;
/** The client the tab being loaded gets. */
let mockClient: { syncListening: jest.Mock; serverInfo: jest.Mock; saveProgress: jest.Mock };
/** Whether the server looks reachable (to every tab). */
let mockReachable = true;
/** Held open by a test, a send waits here between reading its chunk and going out. */
let mockBeforeSend: (() => Promise<void>) | null = null;

jest.mock('@/lib/storage', () => {
  // The web's storage is the browser's `localStorage`: each tab's copy reads and writes its
  // own tab's, so a write tells the OTHER tabs.
  const { tabStorage } = jest.requireActual('@/testing/fake-browser');
  return { ...jest.requireActual('@/lib/storage'), ...tabStorage(mockTab.localStorage) };
});
jest.mock('@/lib/tab-channel', () => {
  const actual = jest.requireActual('@/lib/tab-channel');
  const tab = mockTab;
  return { ...actual, tabChannel: (name: string) => actual.tabChannel(name, tab) };
});
jest.mock('@/api/reachability', () => ({
  isReachable: () => mockReachable,
  noteFailure: jest.fn(),
  noteSuccess: jest.fn(),
}));
jest.mock('@/api/connection-clients', () => {
  const client = mockClient;
  return { resolveClient: () => client, sessionReady: () => true };
});
jest.mock('@/stores/session', () => ({ onConnectionRemoved: jest.fn(() => () => {}) }));
jest.mock('@/api/hooks', () => ({
  cachedCapability: () => true,
  qk: {
    progress: (cid: string, lib: number, path: string) => ['progress', cid, lib, path],
    historyAll: (cid: string) => ['history', cid],
    server: (cid: string) => ['server', cid],
  },
}));
jest.mock('@/api/server-snapshots', () => ({ keepServerAnswer: () => true }));
jest.mock('@/api/provider', () => ({
  queryClient: { setQueryData: jest.fn(), invalidateQueries: jest.fn(async () => {}) },
}));
jest.mock('./progress-sync', () => ({
  ...jest.requireActual('./progress-sync'),
  // The last wait before a chunk goes out (`sendChunk`).
  getDeviceId: async () => {
    await mockBeforeSend?.();
    return 'dev-1';
  },
}));

const OUTBOX = 'audiosilo.listeningOutbox';
const OPEN_SPAN = 'audiosilo.listeningOpenSpan';

type Sync = (body: ListeningSyncRequest, opts?: { keepalive?: boolean }) => Promise<unknown>;
const applied: Sync = async (body) => ({
  server_time: new Date().toISOString(),
  results: body.events.map((e) => ({ id: e.id, status: 'applied' })),
  progress: [],
});
/** A request that gets no answer. */
const lost: Sync = async () => {
  throw new TypeError('Failed to fetch');
};
/** `then`, once the gate `open` is resolved: a request that is out until the test lets it end. */
const after =
  (open: { promise: Promise<void> }, then: Sync): Sync =>
  async (body, opts) => {
    await open.promise;
    return then(body, opts);
  };

type Tab = ReturnType<typeof openTab>;

/** Open a tab of `browser`: its own copy of the outbox, with a client that answers
 * `applied` until the test says otherwise (`sync`). */
function openTab(
  browser: ReturnType<typeof fakeBrowser>,
  session = fakeBrowser().tab().localStorage,
) {
  const tab = browser.tab();
  const client = {
    syncListening: jest.fn(applied),
    serverInfo: jest.fn(async () => ({ capabilities: { listening_sync: true } })),
    saveProgress: jest.fn(async () => ({})),
    getProgress: jest.fn(async () => null),
  };
  mockTab = tab;
  mockClient = client;
  // The outbox follows the other tabs through the window's `storage` events.
  const g = globalThis as Record<string, unknown>;
  const before = { add: g.addEventListener, remove: g.removeEventListener };
  const originalSession = Object.getOwnPropertyDescriptor(g, 'sessionStorage');
  Object.defineProperty(g, 'sessionStorage', { configurable: true, value: session });
  g.addEventListener = tab.addEventListener;
  g.removeEventListener = tab.removeEventListener;
  let outbox!: typeof import('./listening-outbox');
  let api!: typeof import('@/api/client');
  let progress!: typeof import('./progress-sync');
  try {
    jest.isolateModules(() => {
      /* eslint-disable @typescript-eslint/no-require-imports */
      require('react-native').Platform.OS = 'web';
      outbox = require('./listening-outbox') as typeof import('./listening-outbox');
      api = require('@/api/client') as typeof import('@/api/client');
      progress = require('./progress-sync') as typeof import('./progress-sync');
      /* eslint-enable @typescript-eslint/no-require-imports */
    });
  } finally {
    if (originalSession) Object.defineProperty(g, 'sessionStorage', originalSession);
    else Reflect.deleteProperty(g, 'sessionStorage');
    g.addEventListener = before.add;
    g.removeEventListener = before.remove;
  }
  return {
    ...outbox,
    session,
    tab,
    client,
    /** Acknowledge a row's version in this tab (its copy of `progress-sync`). */
    ackVersion: progress.ackVersion,
    /** Answer an offer of a row in this tab (Jump, Stay, Play from there). */
    answerOffer: progress.answerOffer,
    /** Answer this tab's sends with `fn` from here on. */
    sync: (fn: Sync) => client.syncListening.mockImplementation(fn),
    /** The server's own refusal, as this tab's copy of the client throws it. */
    refusal: (status: number) => new api.ApiError(status, 'refused'),
    /** The ids each of this tab's requests carried. */
    sent: () =>
      client.syncListening.mock.calls.map((c) =>
        (c[0] as ListeningSyncRequest).events.map((e) => e.id),
      ),
  };
}

/** A book's server row at `version`, the other device's place. */
const row = (version: number) => ({
  library_id: 3,
  path: 'Author/Book',
  position: 60,
  duration: 1000,
  finished: false,
  playback_speed: 1,
  version,
  device_id: 'phone',
  updated_at: new Date().toISOString(),
});
const finish = (id: string, path = 'Author/Book') =>
  ({ id, kind: 'finish', library_id: 3, path, at: new Date().toISOString() }) as ListeningEvent;
const listen = (id: string) =>
  ({
    id,
    kind: 'listen',
    library_id: 3,
    path: 'Author/Book',
    from_pos: 10,
    to_pos: 40,
    started_at: new Date(Date.now() - 30_000).toISOString(),
    ended_at: new Date().toISOString(),
    start: 'resume',
  }) as ListeningEvent;

// Real timers and real locks between the tabs: room for a loaded CI machine.
jest.setTimeout(20_000);

/** A promise a test settles by hand. */
function gate<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Hold the next send after its chunk is read: `ready` once it waits, `release` lets it go. */
function holdNextSend() {
  const ready = gate();
  const hold = gate();
  mockBeforeSend = () => {
    ready.resolve();
    return hold.promise;
  };
  return { ready: ready.promise, release: () => hold.resolve() };
}

type Stored = { connectionId: string; event: ListeningEvent } & Record<string, unknown>;

let browser: ReturnType<typeof fakeBrowser>;
let a: Tab;
let b: Tab;
const stored = (): Stored[] => JSON.parse(browser.data.get(OUTBOX) ?? '[]') as Stored[];
const storedIds = () => stored().map((e) => e.event.id);

const os = Platform.OS;
const g = globalThis as Record<string, unknown>;
const hadStorage = g.localStorage;
beforeAll(() => {
  Platform.OS = 'web';
});
afterAll(() => {
  Platform.OS = os;
  g.localStorage = hadStorage;
});
beforeEach(() => {
  mockReachable = true;
  mockBeforeSend = null;
  browser = fakeBrowser();
  a = openTab(browser);
  b = openTab(browser);
  // The window's `localStorage` (a page that is going reads the outbox from it at once).
  g.localStorage = browser.tab().localStorage;
});
afterEach(async () => {
  // Every send over before the file's modules go.
  mockBeforeSend = null;
  for (const tab of [a, b]) {
    await tab.flushOutbox('c1');
    tab.resetOutboxForTests();
  }
});

describe("an Undo in one tab and another tab's send (withdrawFinish across tabs)", () => {
  it('removes the finish and its send mark in the same lock round on acknowledgement', async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'locks');
    const locks = fakeWebLocks();
    const requests = jest.spyOn(locks, 'request');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
    try {
      await a.appendEvents('c1', [finish('f')]);
      requests.mockClear();
      await a.flushOutbox('c1');
      expect(a.sent()).toEqual([['f']]);
      expect(storedIds()).toEqual([]);
      // Mark before sending, then remove on the answer. No third round to unmark.
      expect(requests.mock.calls.filter(([name]) => name === OUTBOX)).toHaveLength(2);
    } finally {
      if (original) Object.defineProperty(navigator, 'locks', original);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it("waits for a finish another tab's request carries: answered there, the Undo needs its edit", async () => {
    await a.appendEvents('c1', [finish('f')]);
    const answer = gate();
    b.sync(after(answer, applied));
    const flushing = b.flushOutbox('c1');
    await until(() => b.client.syncListening.mock.calls.length === 1, "B's request");
    // Out, for every tab to read.
    expect(Object.keys(stored()[0].out as object)).toHaveLength(1);

    let done = false;
    const withdrawing = a.withdrawFinish('c1', 3, 'Author/Book').then((w) => {
      done = true;
      return w;
    });
    await sleep(60);
    expect(done).toBe(false);
    expect(storedIds()).toEqual(['f']); // not taken back under the request

    answer.resolve();
    const [, taken] = await Promise.all([flushing, withdrawing]);
    // The server has it: the edit comes after it.
    expect(taken.unsent).toBe(false);
    expect(storedIds()).toEqual([]);
    expect(a.client.syncListening).not.toHaveBeenCalled();
  });

  // A hidden tab's timers are throttled, its request's timeout too: the request was still
  // out once its mark's time ran out, and the Undo took the finish back from under it.
  it("waits for another tab's request past its mark's time while that tab holds its lock", async () => {
    await a.appendEvents('c1', [finish('f')]);
    const answer = gate();
    b.sync(after(answer, applied));
    const flushing = b.flushOutbox('c1');
    await until(() => b.client.syncListening.mock.calls.length === 1, "B's request");
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    let done = false;
    try {
      const withdrawing = a.withdrawFinish('c1', 3, 'Author/Book').then((w) => {
        done = true;
        return w;
      });
      await sleep(60);
      expect(done).toBe(false);
      expect(storedIds()).toEqual(['f']);
      answer.resolve();
      const [, taken] = await Promise.all([flushing, withdrawing]);
      expect(taken.unsent).toBe(false);
      expect(storedIds()).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it("another tab's request got no answer: taken back, and the server may hold it", async () => {
    await a.appendEvents('c1', [finish('f')]);
    const answer = gate();
    b.sync(after(answer, lost));
    const flushing = b.flushOutbox('c1');
    await until(() => b.client.syncListening.mock.calls.length === 1, "B's request");
    const withdrawing = a.withdrawFinish('c1', 3, 'Author/Book');
    await sleep(20);
    answer.resolve();
    const [, taken] = await Promise.all([flushing, withdrawing]);
    expect(taken.unsent).toBe(false);
    expect(storedIds()).toEqual([]);
  });

  it('a request another tab made earlier with no answer is read from the stored outbox', async () => {
    await a.appendEvents('c1', [finish('f')]);
    b.sync(lost);
    await b.flushOutbox('c1');
    expect(stored()[0]).toMatchObject({ maybeReached: true });
    expect(stored()[0].out).toBeUndefined();
    // A never sent it, and holds nothing about it in memory.
    expect((await a.withdrawFinish('c1', 3, 'Author/Book')).unsent).toBe(false);
  });

  // fe#258 (4a): undone here, a finish another tab's request did deliver stayed on the
  // server and won on reconnect.
  it('with the server down by the Undo no edit can be made: the Undo fails, as in one tab', async () => {
    await a.appendEvents('c1', [finish('f')]);
    b.sync(lost);
    await b.flushOutbox('c1');
    mockReachable = false;
    expect(await a.withdrawFinish('c1', 3, 'Author/Book')).toMatchObject({
      unsent: false,
      unreachable: true,
    });
    expect(storedIds()).toEqual(['f']);
  });

  it("the server's own refusal in another tab stores nothing: unsent", async () => {
    await a.appendEvents('c1', [finish('f')]);
    b.sync(async () => {
      throw b.refusal(503);
    });
    await b.flushOutbox('c1');
    expect(stored()[0].maybeReached).toBeUndefined();
    expect(stored()[0].out).toBeUndefined();
    expect((await a.withdrawFinish('c1', 3, 'Author/Book')).unsent).toBe(true);
  });

  it('a send another tab starts after the withdrawal leaves the finish out', async () => {
    await a.appendEvents('c1', [listen('a'), finish('f')]);
    // B has read its chunk (both events) and is about to send it.
    const send = holdNextSend();
    const flushing = b.flushOutbox('c1');
    await send.ready;
    mockBeforeSend = null; // only B's send waits on it
    const taken = await a.withdrawFinish('c1', 3, 'Author/Book');
    expect(taken.unsent).toBe(true);
    send.release();
    await flushing;
    // Sent after the Undo's edit, it would have finished the book again.
    expect(b.sent()).toEqual([['a']]);
    expect(storedIds()).toEqual([]);
  });

  it.each([
    [413, 'too_large'],
    [400, 'invalid'],
  ] as const)(
    'handles a %i for the single event left after another tab withdrew the finish',
    async (status, reason) => {
      await a.appendEvents('c1', [finish('f'), listen('listen')]);
      const send = holdNextSend();
      b.sync(async () => {
        throw b.refusal(status);
      });
      const flushing = b.flushOutbox('c1');
      try {
        await send.ready;
        await a.withdrawFinish('c1', 3, 'Author/Book');
      } finally {
        send.release();
        await flushing;
      }
      expect(b.sent()).toEqual([['listen']]);
      expect((await b.syncStateOf('c1')).failed?.map((f) => [f.event.id, f.reason])).toEqual([
        ['listen', reason],
      ]);
      expect(storedIds()).toEqual([]);
    },
  );

  it("rechecks a later book's withdrawn finish after a slow legacy PUT", async () => {
    await a.appendEvents('c1', [finish('first', 'Other/Book'), listen('span'), finish('second')]);
    b.sync(async () => {
      throw b.refusal(405);
    });
    b.client.serverInfo.mockResolvedValue({ capabilities: { listening_sync: false } });
    const hold = gate();
    b.client.saveProgress.mockImplementationOnce(async () => {
      await hold.promise;
      return {};
    });
    const flushing = b.flushOutbox('c1');
    const clock = jest.spyOn(Date, 'now');
    try {
      await until(() => b.client.saveProgress.mock.calls.length === 1, 'the first legacy PUT');
      clock.mockReturnValue(Date.now() + 60_000);
      expect(stored().find((e) => e.event.id === 'second')).not.toHaveProperty('out');
      expect((await a.withdrawFinish('c1', 3, 'Author/Book')).unsent).toBe(true);
    } finally {
      hold.resolve();
      await flushing;
      clock.mockRestore();
    }
    expect(b.client.saveProgress).toHaveBeenCalledTimes(2);
    expect(b.client.saveProgress).toHaveBeenLastCalledWith(
      3,
      'Author/Book',
      expect.objectContaining({ position: 40, finished: false }),
    );
    expect(storedIds()).toEqual([]);
  });

  it('a tab that went with its request leaves its mark: once it runs out, the edit is sent', async () => {
    const event = finish('f');
    browser.data.set(
      OUTBOX,
      JSON.stringify([{ connectionId: 'c1', event, out: { 'tab-gone': Date.now() + 150 } }]),
    );
    const started = Date.now();
    const taken = await a.withdrawFinish('c1', 3, 'Author/Book');
    // Waited for while the request could still land, then read as "the server may hold it".
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(taken.unsent).toBe(false);
    expect(storedIds()).toEqual([]);
  });

  it('a mark further ahead than any is written for (the clock set back) is not waited for', async () => {
    const event = finish('f');
    browser.data.set(
      OUTBOX,
      JSON.stringify([{ connectionId: 'c1', event, out: { 'tab-gone': Date.now() + 3_600_000 } }]),
    );
    const started = Date.now();
    const taken = await a.withdrawFinish('c1', 3, 'Author/Book');
    // Read as a mark that ran out: the server may hold the finish, so the edit is sent.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(taken.unsent).toBe(false);
    expect(storedIds()).toEqual([]);
  });

  it("an edit that failed puts the finish back, still marked for the other tabs' Undo", async () => {
    await a.appendEvents('c1', [finish('f')]);
    b.sync(lost);
    await b.flushOutbox('c1');
    a.sync(async () => {
      throw a.refusal(503);
    });
    const taken = await a.withdrawFinish('c1', 3, 'Author/Book');
    await taken.restore();
    await a.flushOutbox('c1');
    expect(new Set(a.sent().flat())).toEqual(new Set(['f'])); // sent again
    expect(stored()[0]).toMatchObject({ event: { id: 'f' }, maybeReached: true });
    expect((await b.withdrawFinish('c1', 3, 'Author/Book')).unsent).toBe(false);
  });

  it("a tab takes only its own mark off: another tab's request is still out", async () => {
    const event = finish('f');
    const until_ = Date.now() + 60_000;
    browser.data.set(
      OUTBOX,
      JSON.stringify([{ connectionId: 'c1', event, out: { 'tab-other': until_ } }]),
    );
    const answer = gate();
    a.sync(async () => {
      await answer.promise;
      throw a.refusal(503);
    });
    const flushing = a.flushOutbox('c1');
    await until(() => a.client.syncListening.mock.calls.length === 1, "A's request");
    expect(Object.keys(stored()[0].out as object)).toHaveLength(2);
    answer.resolve();
    await flushing;
    expect(stored()[0].out).toEqual({ 'tab-other': until_ });
    // Left as the test found it, without the mark: the teardown's send waits for nothing.
    browser.data.set(OUTBOX, JSON.stringify([]));
  });
});

describe('a page that is going (sendOnPageHide) and an Undo in another tab', () => {
  it('marks the finish it sends as out for a while, and the Undo waits for its answer', async () => {
    await a.appendEvents('c1', [finish('f')]);
    await b.outboxEvents('c1'); // B has read the outbox
    const answer = gate();
    b.sync(after(answer, applied));
    const before = Date.now();
    b.sendOnPageHide([], 'dev-1');
    expect(b.client.syncListening).toHaveBeenCalledWith(expect.anything(), { keepalive: true });
    const [mark] = Object.values(stored()[0].out as Record<string, number>);
    expect(mark).toBeGreaterThan(before);
    expect(mark).toBeLessThanOrEqual(Date.now() + b.PAGE_HIDE_MARK_MS);

    let done = false;
    const withdrawing = a.withdrawFinish('c1', 3, 'Author/Book').then((w) => {
      done = true;
      return w;
    });
    await sleep(60);
    expect(done).toBe(false);
    answer.resolve();
    expect((await withdrawing).unsent).toBe(false);
    expect(storedIds()).toEqual([]);
  });

  it("marks every connection's finish, one request each", async () => {
    await a.appendEvents('c1', [finish('f1')]);
    await a.appendEvents('c2', [finish('f2')]);
    const answer = gate();
    a.sync(after(answer, applied));
    a.sendOnPageHide([], 'dev-1');
    expect(a.sent()).toEqual([['f1'], ['f2']]);
    expect(stored().map((e) => Object.keys(e.out ?? {}).length)).toEqual([1, 1]);
    answer.resolve();
    await until(() => storedIds().length === 0, 'the answers to be applied');
  });

  it('does not send a finish another tab took back a moment ago', async () => {
    // The other tab's change takes a while to reach this tab's copy.
    browser = fakeBrowser({ delay: 200 });
    a = openTab(browser);
    b = openTab(browser);
    g.localStorage = browser.tab().localStorage;
    await a.appendEvents('c1', [listen('a'), finish('f')]);
    await b.outboxEvents('c1');
    expect((await a.withdrawFinish('c1', 3, 'Author/Book')).unsent).toBe(true);
    b.sendOnPageHide([], 'dev-1');
    expect(b.sent()).toEqual([['a']]);
    await until(() => storedIds().length === 0, 'the answer to be applied');
  });
});

describe('a tab that sweeps the span another tab left sends it (fe#211)', () => {
  const keptSpan = () => ({
    connectionId: 'c1',
    libraryId: 3,
    path: 'Author/Book',
    id: 'crashed',
    from: { pos: 110 },
    to: { pos: 115 },
    duration: 1000,
    speed: 1,
    start: 'resume' as const,
    startedAt: new Date(Date.now() - 5000).toISOString(),
    endedAt: new Date().toISOString(),
  });

  it('previews an offline listen during the ownership grace period without closing it', async () => {
    const kept = keptSpan();
    // A crashed document left its record but holds no owner lock. This tab has
    // another sessionStorage, so launch recovery leaves the recent span alone.
    browser.data.set(OPEN_SPAN, JSON.stringify([{ ...kept, owner: 'gone', keptAt: Date.now() }]));
    await b.recoverOpenSpan();
    expect(await b.waitingListens()).toEqual([]);
    // On a cold offline reload the browser knows before the server has been probed.
    const flag = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    try {
      expect(await b.waitingListens()).toHaveLength(1);
    } finally {
      if (flag) Object.defineProperty(navigator, 'onLine', flag);
      else Reflect.deleteProperty(navigator, 'onLine');
    }
    mockReachable = false;
    const waiting = await b.waitingListens();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({
      connectionId: kept.connectionId,
      event: { id: kept.id, to_pos: kept.to.pos },
    });
    expect(await b.outboxEvents()).toEqual([]);
    await a.appendEvents(kept.connectionId, [a.spanToEvent(kept)]);
    expect(await b.waitingListens()).toEqual(waiting);
    expect(await a.storedOpenSpan()).toMatchObject({ id: kept.id });
    browser.data.delete(OPEN_SPAN);
  });

  it('a reloaded tab recovers its recent span once and leaves a live tab playing', async () => {
    const nav = globalThis.navigator;
    const original = Object.getOwnPropertyDescriptor(nav, 'locks');
    const locks = fakeWebLocks();
    Object.defineProperty(nav, 'locks', { configurable: true, value: locks });
    const tabs = [a, b];
    try {
      const kept = keptSpan();
      await a.storeOpenSpan(kept);
      await b.storeOpenSpan({ ...kept, id: 'live', path: 'Author/Other' });
      const owner = a.session.getItem('audiosilo.openSpanOwner')!;
      expect(owner).toEqual(expect.any(String));
      expect(locks.names()).toContain(`audiosilo-open-span:${owner}`);
      mockReachable = false;
      expect(await b.waitingListens()).toEqual([]);
      mockReachable = true;
      // A duplicated tab inherits the owner's sessionStorage while its original is playing.
      const copy = fakeBrowser().tab().localStorage;
      copy.setItem('audiosilo.openSpanOwner', owner);
      const duplicate = openTab(browser, copy);
      tabs.push(duplicate);
      await duplicate.recoverOpenSpan();
      expect(duplicate.sent()).toEqual([]);
      expect(await a.storedOpenSpan()).toMatchObject({ id: 'crashed' });
      locks.close(`audiosilo-open-span:${owner}`); // the crashed document is gone
      const reloaded = openTab(browser, a.session);
      tabs.push(reloaded);
      await Promise.all([reloaded.recoverOpenSpan(), reloaded.recoverOpenSpan()]);
      expect(JSON.parse(browser.data.get(OPEN_SPAN)!)).toEqual([
        expect.objectContaining({ id: 'live' }),
      ]);
      await until(() => reloaded.sent().length === 1, 'the reloaded tab to send its span');
      expect(reloaded.sent()).toEqual([['crashed']]);
      expect(await b.storedOpenSpan()).toMatchObject({ id: 'live' });
      await until(() => storedIds().length === 0, 'the recovered span to be acknowledged');
      expect(JSON.parse(browser.data.get('audiosilo.progressMirror')!)).toMatchObject({
        'c1:3:Author/Book': { position: 115, updated_at: kept.endedAt },
      });
    } finally {
      await b.storeOpenSpan(null);
      for (const tab of tabs) tab.resetOutboxForTests();
      if (original) Object.defineProperty(nav, 'locks', original);
      else Reflect.deleteProperty(nav, 'locks');
    }
  });

  it.each(['reload', 'navigate'] as const)(
    'without Web Locks, a %s handles a recent inherited span',
    async (type) => {
      const nav = globalThis.navigator;
      const locks = Object.getOwnPropertyDescriptor(nav, 'locks');
      const entries = Object.getOwnPropertyDescriptor(performance, 'getEntriesByType');
      Object.defineProperty(nav, 'locks', { configurable: true, value: undefined });
      Object.defineProperty(performance, 'getEntriesByType', {
        configurable: true,
        value: () => [{ type }],
      });
      const kept = { ...keptSpan(), owner: 'old-document', keptAt: Date.now() };
      browser.data.set(OPEN_SPAN, JSON.stringify([kept]));
      a.session.setItem('audiosilo.openSpanOwner', kept.owner);
      try {
        await a.recoverOpenSpan();
        if (type === 'reload') {
          await until(() => a.sent().length > 0, 'the recent span to be sent');
          expect(a.sent()).toEqual([[kept.id]]);
          await until(() => storedIds().length === 0, 'the recovered span to be acknowledged');
        } else {
          expect(await a.storedOpenSpan()).toMatchObject({ id: kept.id });
          expect(a.sent()).toEqual([]);
        }
      } finally {
        browser.data.delete(OPEN_SPAN);
        a.resetOutboxForTests();
        if (locks) Object.defineProperty(nav, 'locks', locks);
        else Reflect.deleteProperty(nav, 'locks');
        if (entries) Object.defineProperty(performance, 'getEntriesByType', entries);
        else Reflect.deleteProperty(performance, 'getEntriesByType');
      }
    },
  );

  it.each(['launch', 'foreground', 'one connection', 'sign-out'] as const)(
    '%s sends a swept span once even when the server refuses it',
    async (when) => {
      if (when === 'foreground') await a.recoverOpenSpan();
      browser.data.set(
        OPEN_SPAN,
        JSON.stringify([
          {
            ...keptSpan(),
            owner: 'gone',
            keptAt: Date.now() - a.LIVE_SPAN_MS - 1,
          },
        ]),
      );
      a.sync(async () => {
        throw a.refusal(503);
      });
      if (when === 'sign-out') await a.unsentListens('c1');
      else if (when === 'one connection') await a.flushOutbox('c1');
      else await a.flushAllOutboxes();
      expect(a.sent()).toEqual([['crashed']]);
      expect(storedIds()).toEqual(['crashed']);
    },
  );

  it('at once, with no span of its own to close', async () => {
    const left = {
      connectionId: 'c1',
      libraryId: 3,
      path: 'Author/Book',
      from: { pos: 100 },
      to: { pos: 160 },
      duration: 3600,
      speed: 1,
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      endedAt: new Date(Date.now() - 60_000).toISOString(),
      start: 'resume',
      id: 'left',
      owner: 'tab-gone',
      keptAt: Date.now() - a.LIVE_SPAN_MS - 1,
    };
    browser.data.set(OPEN_SPAN, JSON.stringify([left]));
    await a.recoverOpenSpan();
    await until(() => a.client.syncListening.mock.calls.length === 1, 'the swept span to be sent');
    expect(a.sent()).toEqual([['left']]);
    await until(() => storedIds().length === 0, 'its answer');
    expect(JSON.parse(browser.data.get(OPEN_SPAN) ?? 'null')).toBeNull();
  });

  // fe#689: the tab left its span on version 3; a tab opened after the kill resumed from an
  // old app's place (version 4) and acknowledged it. The span never saw that place, not even
  // when its tab kept it once more after that acknowledgement.
  it('the span goes on the base its own tab kept, not one another tab acknowledged', async () => {
    const storedBase = () =>
      (JSON.parse(browser.data.get(OPEN_SPAN)!) as Record<string, unknown>[])[0].baseVersion;
    await a.ackVersion('c1', 3, 'Author/Book', 3, row(3));
    await a.storeOpenSpan({ ...keptSpan(), baseVersion: 0 });
    expect(storedBase()).toBe(3);
    await b.ackVersion('c1', 3, 'Author/Book', 4, row(4));
    await a.storeOpenSpan({ ...keptSpan(), baseVersion: 0 });
    expect(storedBase()).toBe(3);
    // Killed: its keeps stop, and its span goes stale.
    const [left] = JSON.parse(browser.data.get(OPEN_SPAN)!) as Record<string, unknown>[];
    browser.data.set(
      OPEN_SPAN,
      JSON.stringify([{ ...left, owner: 'gone', keptAt: Date.now() - a.LIVE_SPAN_MS - 1 }]),
    );
    await b.recoverOpenSpan();
    await until(() => b.client.syncListening.mock.calls.length === 1, 'the swept span to be sent');
    const [request] = b.client.syncListening.mock.calls[0] as [ListeningSyncRequest];
    expect(request.events).toEqual([expect.objectContaining({ id: 'crashed', base_version: 3 })]);
    await until(() => storedIds().length === 0, 'its answer');
  });

  // The same with no version known when the span opened (a cold start: none acknowledged
  // here, none in the mirror): its keeps read the mirror once, never another tab's
  // acknowledgement made while it played.
  it('a span opened on no version never takes one another tab acknowledged since', async () => {
    const storedBase = () =>
      (JSON.parse(browser.data.get(OPEN_SPAN)!) as Record<string, unknown>[])[0].baseVersion;
    await a.storeOpenSpan({ ...keptSpan(), baseVersion: 0 });
    expect(storedBase()).toBe(0);
    await b.ackVersion('c1', 3, 'Author/Book', 4, row(4));
    await a.storeOpenSpan({ ...keptSpan(), baseVersion: 0 });
    expect(storedBase()).toBe(0);
  });
});

// fe#689: tab A plays; an old app PUTs a place; tab B opens the book and resumes it without
// playing, so it acknowledges the old app's row. A plays on: its spans never saw that place,
// and closed on B's acknowledgement the server took A's span as made after it and replaced
// the old app's place without offering it.
describe('a span its tab closes goes on the base that tab saw (fe#689)', () => {
  const playing = (baseVersion: number) => ({
    connectionId: 'c1',
    libraryId: 3,
    path: 'Author/Book',
    id: 'live',
    from: { pos: 223 },
    to: { pos: 238 },
    duration: 1000,
    speed: 1,
    start: 'continue' as const,
    startedAt: new Date(Date.now() - 15_000).toISOString(),
    endedAt: new Date().toISOString(),
    baseVersion,
  });
  /** The base each event of the tab's requests carried. */
  const bases = (tab: Tab) =>
    tab.client.syncListening.mock.calls.flatMap((c) =>
      (c[0] as ListeningSyncRequest).events.map((e) => (e.kind === 'listen' ? e.base_version : -1)),
    );

  it('a close never takes the version another tab acknowledged', async () => {
    await a.ackVersion('c1', 3, 'Author/Book', 15, row(15));
    await a.storeOpenSpan(playing(15));
    await b.ackVersion('c1', 3, 'Author/Book', 16, row(16));
    await a.closeSpan(playing(15));
    await a.flushOutbox('c1');
    expect(bases(a)).toEqual([15]);
  });

  it("its own tab's acknowledgement since raises it", async () => {
    await a.ackVersion('c1', 3, 'Author/Book', 15, row(15));
    await a.storeOpenSpan(playing(15));
    await b.ackVersion('c1', 3, 'Author/Book', 16, row(16));
    // A's own (its sync answer kept its place, an offer answered, the place reconcile).
    await a.ackVersion('c1', 3, 'Author/Book', 17, row(17));
    await b.ackVersion('c1', 3, 'Author/Book', 18, row(18));
    await a.closeSpan(playing(15));
    await a.flushOutbox('c1');
    expect(bases(a)).toEqual([17]);
  });

  it('an offer this tab answered raises it (Jump, Stay, Play from there)', async () => {
    await a.ackVersion('c1', 3, 'Author/Book', 15, row(15));
    await a.storeOpenSpan(playing(15));
    await a.answerOffer('c1', 3, 'Author/Book', row(16), 'phone|then');
    await b.ackVersion('c1', 3, 'Author/Book', 18, row(18));
    await a.closeSpan(playing(15));
    await a.flushOutbox('c1');
    expect(bases(a)).toEqual([16]);
  });

  // Opened before its read of the base came back (0): the close reads the mirror once, as a
  // keep does, and that read is the span's from then on.
  it('a span opened on none known closes on the read its keep made', async () => {
    await a.ackVersion('c1', 3, 'Author/Book', 15, row(15));
    await a.storeOpenSpan(playing(0));
    await b.ackVersion('c1', 3, 'Author/Book', 16, row(16));
    await a.closeSpan(playing(0));
    await a.flushOutbox('c1');
    expect(bases(a)).toEqual([15]);
  });

  // A span opened on none known (0, its open's read) is cut: the next one opens, and notes
  // its own base, before the close's turn comes. The close still goes on what it saw.
  it('a span opened on 0 closes on 0 though the next one opened before its turn', async () => {
    a.noteOpeningBase(playing(0), 0);
    await a.storeOpenSpan(playing(0));
    await b.ackVersion('c1', 3, 'Author/Book', 16, row(16));
    const closing = a.closeSpan(playing(0));
    a.noteOpeningBase({ ...playing(0), id: 'next' }, 0);
    await closing;
    await a.flushOutbox('c1');
    expect(bases(a)).toEqual([0]);
  });

  // The copy waiting its turn is what the web's `pagehide` sends: on the same base.
  it('the copy waiting its turn carries it too', async () => {
    await a.ackVersion('c1', 3, 'Author/Book', 15, row(15));
    await a.storeOpenSpan(playing(15));
    await a.ackVersion('c1', 3, 'Author/Book', 17, row(17));
    await b.ackVersion('c1', 3, 'Author/Book', 18, row(18));
    const closing = a.closeSpan(playing(15));
    a.sendOnPageHide([], 'dev-1');
    await closing;
    await until(() => a.client.syncListening.mock.calls.length >= 1, 'the keepalive send');
    expect(a.client.syncListening.mock.calls[0][1]).toEqual({ keepalive: true });
    expect(bases(a)[0]).toBe(17);
  });

  // What the store's next span opens on after a cut (`openListeningSpan`'s `after`).
  it("seenBase is the tab's, not the mirror's", async () => {
    await a.ackVersion('c1', 3, 'Author/Book', 15, row(15));
    await b.ackVersion('c1', 3, 'Author/Book', 16, row(16));
    expect(a.seenBase(playing(14))).toBe(15);
    expect(b.seenBase(playing(14))).toBe(16);
    expect(a.seenBase({ ...playing(0), id: 'unread' })).toBeUndefined();
  });
});

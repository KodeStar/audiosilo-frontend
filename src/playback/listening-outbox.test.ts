import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

import { ApiError, TimeoutError, type ApiClient } from '@/api/client';
import type {
  ListeningEvent,
  ListeningSyncRequest,
  ListeningSyncResponse,
  ListeningSyncResult,
  Progress,
} from '@/api/types';

jest.mock('@/api/reachability', () => ({
  isReachable: jest.fn(() => true),
  noteFailure: jest.fn(),
  noteSuccess: jest.fn(),
  recheckReachability: jest.fn(),
}));
jest.mock('@/api/connection-clients', () => ({
  resolveClient: jest.fn(() => null),
  sessionReady: jest.fn(() => true),
}));
jest.mock('@/stores/session', () => ({ onConnectionRemoved: jest.fn(() => () => {}) }));
// The queues each register a replay for a proxy's refusals ending (captured below).
jest.mock('@/api/proxy-refusal', () => ({ onProxyRefusalsOver: jest.fn(() => () => {}) }));
let mockCaps: Record<string, unknown> | undefined;
let mockVersion: string | undefined;
/** Author/Book's chapters as the query cache holds them. */
let mockChapters: { data: object; dataUpdatedAt: number } | undefined;
jest.mock('@/api/hooks', () => ({
  cachedCapability: (_cid: string, flag: string) => (mockCaps ? !!mockCaps[flag] : undefined),
  cachedServerVersion: () => mockVersion,
  qk: {
    chapters: (cid: string, lib: number, path: string) => ['chapters', cid, lib, path],
    progress: (cid: string, lib: number, path: string) => ['progress', cid, lib, path],
    historyAll: (cid: string) => ['history', cid],
    server: (cid: string) => ['server', cid],
  },
}));
jest.mock('@/api/provider', () => ({
  queryClient: {
    setQueryData: jest.fn(),
    invalidateQueries: jest.fn(async () => {}),
    getQueryState: (key: unknown[]) =>
      key.join() === 'chapters,c1,3,Author/Book' ? mockChapters : undefined,
  },
}));
// Each connection's kept `/server` answer (its own tests: server-snapshots.test.ts): this
// server's answer is kept unless a test says it names another one.
jest.mock('@/api/server-snapshots', () => ({
  keepServerAnswer: jest.fn(() => true),
  keepServerFlag: jest.fn(),
}));

/* eslint-disable import/first */
import { resolveClient } from '@/api/connection-clients';
import { queryClient } from '@/api/provider';
import { onProxyRefusalsOver } from '@/api/proxy-refusal';
import { forgetRateLimit, noteRateLimit, rateLimited } from '@/api/rate-limit';
import * as reachability from '@/api/reachability';
import { keepServerAnswer, keepServerFlag } from '@/api/server-snapshots';
import {
  notePartChapters,
  setDownloadEndCheck,
  setDownloadLengthCheck,
} from '@/downloads/kept-offline';
import { setConnectionAliases } from '@/lib/connection-id';
import { PROGRESS_MIRROR_KEY } from '@/lib/storage-keys';
import { onConnectionRemoved } from '@/stores/session';
import { until } from '@/testing/fake-browser';

import { resetAckedForTests } from './acked-here';
import { onFinishDelivered, setFinishChannelForTests } from './finish-delivery';
import { connectionGeneration } from './connection-generation';
import {
  appendEvents,
  appendInTurn,
  clockSkewOf,
  closeSpan,
  eventIsFinite,
  COULD_NOT_SYNC_KEEP_MS,
  discardFailed,
  MAX_COULD_NOT_SYNC,
  fitKeepalive,
  flushAllOutboxes,
  flushOutbox,
  GIVE_UP_AGE_MS,
  LIVE_SPAN_MS,
  MAX_EVENT_SPAN_MS,
  keptMine,
  legacySaveOf,
  type OpenSpan,
  outboxEvents,
  recoverOpenSpan,
  refreshOutboxFrom,
  resendMismatched,
  resetOutboxForTests,
  movesNowhere,
  noteOpeningBase,
  spanIsBareMove,
  spanSaysSomething,
  spanToEvent,
  heldListens,
  storedOpenSpan,
  storeOpenSpan,
  onOutboxChange,
  onSyncAnswer,
  sendOnPageHide,
  syncStateOf,
  unsentListens,
  usesListeningStay,
  usesListeningSync,
  waitingInTurn,
  withdrawFinish,
} from './listening-outbox';
import {
  ackVersion,
  getDeviceId,
  flushConnection,
  noteClockSkew,
  pendingSaves,
  type ProgressSave,
  readLocalPlaces,
  readMirror,
  resumeLookupOf,
  writeMirror,
} from './progress-sync';
import { provideSpanCut } from './span-cut';
/* eslint-enable import/first */

// A proxy's refusals of a connection ended: the listeners registered at import (captured
// before any clearAllMocks wipes the mock's call log).
const proxyOverListeners = (onProxyRefusalsOver as jest.Mock).mock.calls.map(
  ([fn]) => fn as (cid: string) => void,
);
const proxyRefusalsOver = (cid: string) => proxyOverListeners.forEach((fn) => fn(cid));

const OUTBOX = 'audiosilo.listeningOutbox';
const OPEN_SPAN = 'audiosilo.listeningOpenSpan';
const SYNC = 'audiosilo.listeningSync';

// Both modules register a purge at import; the outbox's names its own keys.
const purges = (onConnectionRemoved as jest.Mock).mock.calls.map(
  (c) => c[0] as (id: string) => Promise<void>,
);

const span = (over: Partial<OpenSpan> = {}): OpenSpan => ({
  connectionId: 'c1',
  libraryId: 3,
  path: 'Author/Book',
  from: { pos: 14400, file: 'Author/Book/04.mp3', filePos: 812.4 },
  to: { pos: 16800, file: 'Author/Book/05.mp3', filePos: 1203.9 },
  duration: 61200,
  speed: 1.2,
  startedAt: '2026-10-25T07:00:12.000Z',
  endedAt: '2026-10-25T07:33:30.000Z',
  start: 'resume',
  baseVersion: 41,
  ...over,
});

const listen = (id: string, over: Partial<ListeningEvent> = {}): ListeningEvent =>
  ({ ...spanToEvent(span(), id), ...over }) as ListeningEvent;

/** A sync answer giving each sent event the status `status(event)`. */
function answer(
  body: ListeningSyncRequest,
  status: (e: ListeningEvent) => Partial<ListeningSyncResult> = () => ({ status: 'applied' }),
  progress: Progress[] = [],
): ListeningSyncResponse {
  return {
    server_time: '2026-10-25T07:41:03.480Z',
    results: body.events.map((e) => ({ id: e.id, status: 'applied', ...status(e) })),
    progress,
  };
}

type SyncFn = (body: ListeningSyncRequest, opts?: { keepalive?: boolean }) => Promise<unknown>;
function client(
  sync: SyncFn,
  serverInfo: () => Promise<unknown> = async () => ({ capabilities: {} }),
) {
  const c = {
    baseUrl: 'https://server',
    syncListening: jest.fn(sync),
    saveProgress: jest.fn(async () => ({})),
    getProgress: jest.fn(async (): Promise<unknown> => null),
    serverInfo: jest.fn(serverInfo),
  };
  (resolveClient as jest.Mock).mockImplementation((cid: string) =>
    cid === 'c1' ? (c as unknown as ApiClient) : null,
  );
  return c;
}

const sent = (c: { syncListening: jest.Mock }) =>
  c.syncListening.mock.calls.map((call) => call[0] as ListeningSyncRequest);

beforeAll(() => setFinishChannelForTests(null));
afterAll(() => setFinishChannelForTests(undefined));

beforeEach(async () => {
  await AsyncStorage.clear();
  resetOutboxForTests();
  mockCaps = { listening_sync: true };
  mockVersion = undefined;
  mockChapters = undefined;
  (reachability.isReachable as jest.Mock).mockReturnValue(true);
  jest.clearAllMocks();
});

describe('spanToEvent', () => {
  it('sends both ends with their files, the fingerprint, the speed and the base', () => {
    expect(spanToEvent(span(), 'e1')).toEqual({
      id: 'e1',
      kind: 'listen',
      library_id: 3,
      path: 'Author/Book',
      from_pos: 14400,
      to_pos: 16800,
      from_file: 'Author/Book/04.mp3',
      from_file_pos: 812.4,
      to_file: 'Author/Book/05.mp3',
      to_file_pos: 1203.9,
      duration: 61200,
      playback_speed: 1.2,
      started_at: '2026-10-25T07:00:12.000Z',
      ended_at: '2026-10-25T07:33:30.000Z',
      start: 'resume',
      base_version: 41,
    });
  });

  it('leaves out a half file pair, speed 1, an unknown length and an unknown base', () => {
    const e = spanToEvent(
      span({
        from: { pos: 10 },
        to: { pos: 20, file: 'x.mp3' },
        speed: 1,
        duration: 0,
        baseVersion: undefined,
      }),
      'e2',
    );
    expect(e).not.toHaveProperty('from_file');
    expect(e).not.toHaveProperty('to_file');
    expect(e).not.toHaveProperty('playback_speed');
    expect(e).not.toHaveProperty('duration');
    expect(e).not.toHaveProperty('base_version');
  });

  it('ids are UUIDs (the server takes [A-Za-z0-9_-]{1,64})', () => {
    expect(spanToEvent(span()).id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });

  // A span nothing was heard in: no time passed and the place stayed.
  const still = { endedAt: span().startedAt, to: span().from };

  it('a span that moved nowhere says nothing unless it is a deliberate move', () => {
    expect(spanSaysSomething(span(still))).toBe(false);
    expect(spanSaysSomething(span({ ...still, start: 'continue' }))).toBe(false);
    expect(spanSaysSomething(span({ ...still, start: 'jump' }))).toBe(true);
    expect(spanSaysSomething(span({ ...still, start: 'restart' }))).toBe(true);
    expect(spanSaysSomething(span({ ...still, start: 'stay' }))).toBe(true);
    expect(spanSaysSomething(span())).toBe(true);
  });

  it('a bare move is a deliberate move nothing was heard after', () => {
    expect(spanIsBareMove(span({ ...still, start: 'moved_back' }))).toBe(true);
    expect(spanIsBareMove(span({ ...still, start: 'jump' }))).toBe(true);
    expect(spanIsBareMove(span({ ...still, start: 'restart' }))).toBe(true);
    expect(spanIsBareMove(span({ ...still, start: 'stay' }))).toBe(true);
    expect(spanIsBareMove(span({ ...still, start: 'resume' }))).toBe(false);
    expect(spanIsBareMove(span({ ...still, start: 'continue' }))).toBe(false);
    // Heard: a second of playing, or a place moved one.
    expect(spanIsBareMove(span({ to: span().from, start: 'jump' }))).toBe(false);
    expect(
      spanIsBareMove(span({ endedAt: span().startedAt, to: { pos: span().from.pos + 1 } })),
    ).toBe(false);
  });

  it('a move moves nowhere only to where the place already is', () => {
    expect(movesNowhere({ pos: 0 }, { pos: 0 })).toBe(true);
    expect(movesNowhere({ pos: 180.004 }, { pos: 180 })).toBe(true); // a seek lands a hair off
    expect(movesNowhere({ pos: 0.5 }, { pos: 0 })).toBe(false);
    expect(movesNowhere(null, { pos: 0 })).toBe(false);
    expect(movesNowhere(undefined, { pos: 0 })).toBe(false);
    expect(movesNowhere({ pos: 0 }, null)).toBe(false);
    expect(movesNowhere({ pos: NaN }, { pos: 0 })).toBe(false);
    // Another file is another place (unknown file lengths start every file at 0).
    expect(movesNowhere({ pos: 0, file: 'a.mp3' }, { pos: 0, file: 'b.mp3' })).toBe(false);
    expect(movesNowhere({ pos: 0 }, { pos: 0, file: 'a.mp3' })).toBe(true);
  });
});

describe('the outbox', () => {
  it('appends closed spans in order and clears the stored open span', async () => {
    await storeOpenSpan(span());
    expect(await storedOpenSpan()).toEqual(span());
    await closeSpan(span(), listen('a') as never);
    await closeSpan(span({ start: 'continue' }));
    const events = await outboxEvents('c1');
    expect(events.map((e) => e.event.id)[0]).toBe('a');
    expect(events).toHaveLength(2);
    expect(events[1].event).toMatchObject({ start: 'continue' });
    expect(await storedOpenSpan()).toBeNull();
    // Durable: in storage, not only in memory.
    expect(JSON.parse((await AsyncStorage.getItem(OUTBOX))!)).toHaveLength(2);
  });

  it('a span a kill left open is closed at its last stored values on the next launch', async () => {
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify(span()));
    resetOutboxForTests();
    await recoverOpenSpan();
    const [entry] = await outboxEvents('c1');
    expect(entry.event).toMatchObject({ kind: 'listen', from_pos: 14400, to_pos: 16800 });
    expect(JSON.parse((await AsyncStorage.getItem(OPEN_SPAN))!)).toBeNull();
    // Once per launch: this launch's own span is never "recovered".
    await storeOpenSpan(span({ start: 'continue' }));
    await recoverOpenSpan();
    expect(await outboxEvents('c1')).toHaveLength(1);
  });

  // fe#321: the store keeps a move's span as it opens, right behind the close before it.
  it("a move's span stored right behind the close before it is the one a kill leaves", async () => {
    await storeOpenSpan(span({ id: 'a' }));
    const at = { pos: 30000, file: 'Author/Book/09.mp3', filePos: 12 };
    const jump = span({
      id: 'b',
      from: at,
      to: at,
      start: 'jump',
      startedAt: '2026-10-25T07:33:30.000Z',
      endedAt: '2026-10-25T07:33:30.000Z',
    });
    // Neither awaited before the other starts, as the store calls them.
    await Promise.all([closeSpan(span({ id: 'a' })), storeOpenSpan(jump)]);
    resetOutboxForTests();
    await recoverOpenSpan();
    const events = (await outboxEvents('c1')).map((e) => e.event);
    expect(events.map((e) => e.id)).toEqual(['a', 'b']);
    expect(events[1]).toMatchObject({ start: 'jump', from_pos: 30000, to_pos: 30000 });
  });

  it('a span goes on the base acknowledged when it closes, never below the one it opened on', async () => {
    const row = {
      library_id: 3,
      path: 'Author/Book',
      position: 0,
      duration: 61200,
      finished: false,
      playback_speed: 1,
      version: 42,
      device_id: 'other',
      updated_at: '2026-10-25T07:00:00.000Z',
    };
    // Closed before its open's read came back (0), then acknowledged meanwhile (42).
    await ackVersion('c1', 3, 'Author/Book', 42, row);
    await closeSpan(span({ baseVersion: 0 }));
    await closeSpan(span({ baseVersion: 50 }));
    const events = (await outboxEvents('c1')).map((e) => e.event);
    expect(events.map((e) => (e.kind === 'listen' ? e.base_version : null))).toEqual([42, 50]);
  });

  // fe#689: a span a kill left open closes on the base its own tab had while it played. Read
  // at the recovery, the version another tab acknowledged after the kill (an old app's place
  // read back) made the span look as if it had seen that place, and it replaced it.
  describe('a recovered span goes on the base it was kept with', () => {
    const rowAt = (version: number) => ({
      library_id: 3,
      path: 'Author/Book',
      position: 60,
      duration: 61200,
      finished: false,
      playback_speed: 1,
      version,
      device_id: 'phone',
      updated_at: '2026-10-25T07:34:00.000Z',
    });
    const recoveredBase = async () => {
      const [entry] = await outboxEvents('c1');
      return entry.event.kind === 'listen' ? entry.event.base_version : null;
    };

    it('left open on version 3, another tab acknowledges 4: sent with base 3', async () => {
      await ackVersion('c1', 3, 'Author/Book', 3, rowAt(3));
      await storeOpenSpan(span({ id: 'killed', baseVersion: 3 }));
      // The tab is killed; another one resumes from the phone's row and acknowledges it.
      await ackVersion('c1', 3, 'Author/Book', 4, rowAt(4));
      resetOutboxForTests();
      await recoverOpenSpan();
      expect(await recoveredBase()).toBe(3);
    });

    it("kept current while its own tab acknowledges versions: a keep takes the tab's", async () => {
      // Opened before its read of the base came back (0), then acknowledged while it played.
      await ackVersion('c1', 3, 'Author/Book', 5, rowAt(5));
      await storeOpenSpan(span({ id: 'kept', baseVersion: 0 }));
      expect((await storedOpenSpan())?.baseVersion).toBe(5);
      await ackVersion('c1', 3, 'Author/Book', 6, rowAt(6));
      resetOutboxForTests();
      await recoverOpenSpan();
      expect(await recoveredBase()).toBe(5);
    });

    // Not another tab's: what this one acknowledged (here, before a relaunch) is in the mirror
    // only, and a keep that knows a base reads none there.
    it("a keep raises the base only by this tab's acknowledgements", async () => {
      await ackVersion('c1', 3, 'Author/Book', 6, rowAt(6));
      resetOutboxForTests();
      await storeOpenSpan(span({ id: 'kept', baseVersion: 3 }));
      expect((await storedOpenSpan())?.baseVersion).toBe(3);
    });

    // A keep before the open's read of the base came back (0) reads it as a close would.
    it('a keep with no base known reads the acknowledged one', async () => {
      await ackVersion('c1', 3, 'Author/Book', 6, rowAt(6));
      resetOutboxForTests();
      await storeOpenSpan(span({ id: 'kept', baseVersion: 0 }));
      expect((await storedOpenSpan())?.baseVersion).toBe(6);
    });

    it('never below the base it opened on', async () => {
      await ackVersion('c1', 3, 'Author/Book', 2, rowAt(2));
      await storeOpenSpan(span({ id: 'kept', baseVersion: 7 }));
      resetOutboxForTests();
      await recoverOpenSpan();
      expect(await recoveredBase()).toBe(7);
    });

    // A span an older build stored carries the base it opened with (0 when it was stored
    // before its read came back), never raised since: it goes on that one.
    it('a span stored by an older build goes on the base stored with it', async () => {
      await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify(span({ baseVersion: 0 })));
      await ackVersion('c1', 3, 'Author/Book', 9, rowAt(9));
      resetOutboxForTests();
      await recoverOpenSpan();
      expect(await recoveredBase()).toBe(0);
    });

    it("the normal close goes on its base raised by its own tab's acknowledgement", async () => {
      await storeOpenSpan(span({ id: 'live', baseVersion: 3 }));
      await ackVersion('c1', 3, 'Author/Book', 4, rowAt(4));
      await closeSpan(span({ id: 'live', baseVersion: 3 }));
      expect(await recoveredBase()).toBe(4);
    });

    // In the app (one process) the tab is the launch: every acknowledgement in the mirror was
    // there when the span's open read it, or is this launch's since. So a close goes on the
    // mirror's acknowledged version, as before fe#689, whatever the order of what happened.
    it.each([
      ['opened on 6, then 7', 6, 6, [7], false],
      ['opened on 6, an older row acknowledged since (never lowered)', 6, 6, [4], false],
      ['opened before its read came back, nothing since', 6, 0, [], false],
      ['opened before its read came back, kept, then 8', 6, 0, [8], true],
      ['a book with no acknowledgement yet, then 2', null, 0, [2], false],
    ] as const)(
      'in the app a close goes on the mirror: %s',
      async (_c, prior, opened, acks, kept) => {
        if (prior !== null) await ackVersion('c1', 3, 'Author/Book', prior, rowAt(prior));
        resetAckedForTests(); // a relaunch: the mirror holds it, this launch has noted none
        const playing = span({ id: 'native', baseVersion: opened });
        if (kept) await storeOpenSpan(playing);
        for (const v of acks) await ackVersion('c1', 3, 'Author/Book', v, rowAt(v));
        await closeSpan(playing);
        const mirror = await readMirror('c1', 3, 'Author/Book');
        expect(await recoveredBase()).toBe(mirror?.ack_version ?? 0);
      },
    );

    // Its keeps stood still and another tab took its copy: it goes on under a new id, on the
    // read its first keep made, never a version another tab acknowledged meanwhile.
    it('a span going on under a new id keeps the read of its first keep', async () => {
      const playing = span({ id: 'mine', baseVersion: 0 });
      await storeOpenSpan(playing);
      await ackVersion('c1', 3, 'Author/Book', 4, rowAt(4));
      resetAckedForTests(); // that acknowledgement was another tab's
      await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify([]));
      const kept = await storeOpenSpan({ ...playing, to: { pos: 17000 } });
      expect(kept?.id).not.toBe('mine');
      expect((await storedOpenSpan())?.baseVersion).toBe(0);
    });

    // The open's read came back with none: its keeps go on that, not on a read made later,
    // which takes a version another tab acknowledged after the span opened.
    it('a span opened on none keeps none though another tab acknowledges before its keep', async () => {
      const opened = span({ id: 'opened', baseVersion: 0 });
      noteOpeningBase(opened, 0);
      await ackVersion('c1', 3, 'Author/Book', 4, rowAt(4));
      resetAckedForTests(); // that acknowledgement was another tab's
      await storeOpenSpan(opened);
      expect((await storedOpenSpan())?.baseVersion).toBe(0);
    });

    // A move's span is stored as it opens, before its read of the base comes back: on what
    // that read gives, never below it for an older acknowledgement of this tab's.
    it("a move stored before its open's read is never below what that read gives", async () => {
      await ackVersion('c1', 3, 'Author/Book', 5, rowAt(5));
      resetAckedForTests(); // acknowledged by another tab, before this span opened
      await ackVersion('c1', 3, 'Author/Book', 3, rowAt(3)); // this tab's, older
      await storeOpenSpan(span({ id: 'moved', start: 'moved_back', baseVersion: 0 }));
      expect((await storedOpenSpan())?.baseVersion).toBe(5);
    });
  });

  it('a stored outbox that could not be read is never written over', async () => {
    await AsyncStorage.setItem(
      OUTBOX,
      JSON.stringify([{ connectionId: 'c1', event: listen('old') }]),
    );
    resetOutboxForTests();
    const getItem = AsyncStorage.getItem as jest.Mock;
    const original = getItem.getMockImplementation()!;
    const storedIds = async () =>
      (JSON.parse((await original(OUTBOX)) as string) as { event: { id: string } }[]).map(
        (e) => e.event.id,
      );
    getItem.mockImplementation(async (key: string) => {
      if (key === OUTBOX) throw new Error('storage unavailable');
      return original(key);
    });
    try {
      await appendEvents('c1', [listen('new')]);
      // Kept in memory meanwhile; the stored one is as it was.
      expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['new']);
      expect(await storedIds()).toEqual(['old']);
    } finally {
      getItem.mockImplementation(original);
    }
    // Read once it can be: the stored events first, then this launch's, written together.
    await appendEvents('c1', [listen('newer')]);
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['old', 'new', 'newer']);
    expect(await storedIds()).toEqual(['old', 'new', 'newer']);
  });

  it('an event is immutable once a send was tried: a later span is a new event', async () => {
    await appendEvents('c1', [listen('a')]);
    client(async () => {
      throw new TypeError('Network request failed');
    });
    await flushOutbox('c1');
    await appendEvents('c1', [listen('b', { to_pos: 17000 } as Partial<ListeningEvent>)]);
    const events = (await outboxEvents('c1')).map((e) => e.event);
    expect(events.map((e) => e.id)).toEqual(['a', 'b']);
    expect(events[0]).toEqual(listen('a'));
    // A repeated id is not appended twice.
    await appendEvents('c1', [listen('a')]);
    expect(await outboxEvents('c1')).toHaveLength(2);
  });

  it('counts its listens and an open span offline as pending (the pill)', async () => {
    await appendEvents('c1', [listen('a'), listen('b')]);
    await appendEvents('c2', [listen('c')]);
    await storeOpenSpan(span());
    expect(await pendingSaves('c1')).toEqual({ saves: 0, listens: 2, events: 2 });
    (reachability.isReachable as jest.Mock).mockReturnValue(false);
    expect(await pendingSaves('c1')).toEqual({ saves: 0, listens: 3, events: 3 });
    expect(await pendingSaves()).toEqual({ saves: 0, listens: 4, events: 4 });
  });

  // fe#258: a close or a finish on its way as the connection was removed was appended
  // after the purge, and sent once the same account signed in again.
  it('removing a connection: what was on its way for it is not appended after', async () => {
    await recoverOpenSpan();
    const before = connectionGeneration('c1');
    const closing = closeSpan(span({ id: 'late-close' }));
    const finishing = appendInTurn('c1', [
      { id: 'late-finish', kind: 'finish', library_id: 3, path: 'Author/Book', at: 'x' },
    ]);
    const removing = Promise.all(purges.map((purge) => purge('c1')));
    expect(connectionGeneration('c1')).toBe(before + 1);
    await Promise.all([closing, finishing, removing]);
    expect(await outboxEvents('c1')).toEqual([]);
    // Signed in again: its own events go in as ever.
    await closeSpan(span({ id: 'next' }));
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['next']);
  });

  it('an event waiting its turn shows in waitingInTurn for its connection only', async () => {
    await recoverOpenSpan();
    const finishing = appendInTurn('c1', [
      { id: 'in-turn', kind: 'finish', library_id: 3, path: 'Author/Book', at: 'x' },
    ]);
    expect(waitingInTurn('c1')).toBe(true);
    expect(waitingInTurn('c2')).toBe(false);
    await finishing;
    expect(waitingInTurn('c1')).toBe(false);
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['in-turn']);
  });

  // The page going queues a close that nothing sends after: counted, a close finishing
  // meanwhile left its send to it, and both waited for the next save tick.
  it('a close waiting its turn alone is not an event waiting in turn', async () => {
    await recoverOpenSpan();
    const closing = closeSpan(span({ id: 'close-only' }));
    expect(waitingInTurn('c1')).toBe(false);
    await closing;
  });

  it('removing a connection purges its events, open span and sync state', async () => {
    await appendEvents('c1', [listen('a')]);
    await appendEvents('c2', [listen('b')]);
    await storeOpenSpan(span());
    await AsyncStorage.setItem(SYNC, JSON.stringify({ c1: { lastSyncAt: 'x' }, c2: {} }));
    for (const purge of purges) await purge('c1');
    expect((await outboxEvents()).map((e) => e.event.id)).toEqual(['b']);
    expect(await storedOpenSpan()).toBeNull();
    expect(Object.keys(JSON.parse((await AsyncStorage.getItem(SYNC))!))).toEqual(['c2']);
  });
});

// The open span is stored every 5 s while a book plays, the mirror every 15 s: after a
// kill the span's end is this device's later word on the place (`mirrorSpanEnd`).
describe("a recovered span brings this device's record of the place up to its end", () => {
  /** This device's last capture of the book before the kill: 15 s before the span's keep. */
  const capture = (over: Partial<ProgressSave> = {}): ProgressSave => ({
    connectionId: 'c1',
    libraryId: 3,
    path: 'Author/Book',
    position: 16782,
    duration: 61200,
    finished: false,
    playback_speed: 1.2,
    device_id: 'old-id',
    updated_at: '2026-10-25T07:33:15.000Z',
    file: 'Author/Book/05.mp3',
    file_pos: 1185.9,
    ack_version: 41,
    answered: ['other|2026-10-20T00:00:00.000Z'],
    ...over,
  });
  /** A kill left `left` stored; the next launch recovers it. */
  async function relaunch(left: OpenSpan = span()) {
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify(left));
    resetOutboxForTests();
    await recoverOpenSpan();
  }
  const record = () => readMirror('c1', 3, 'Author/Book');

  it('moves a record older than the span and behind it, keeping what the mirror keeps', async () => {
    await writeMirror(capture());
    await relaunch();
    expect(await record()).toEqual({
      ...capture(),
      position: 16800,
      file: 'Author/Book/05.mp3',
      file_pos: 1203.9,
      updated_at: '2026-10-25T07:33:30.000Z',
      device_id: await getDeviceId(),
    });
    // The span itself still goes to the server.
    expect(await outboxEvents('c1')).toHaveLength(1);
  });

  it('a start offline then resumes where the span ended, by its file', async () => {
    await writeMirror(capture());
    await relaunch();
    // The server is not reached (`undefined`): only this device's own records.
    const lookup = resumeLookupOf(undefined, await readLocalPlaces(), 'c1', 3, 'Author/Book');
    expect(lookup).toMatchObject({
      kind: 'progress',
      progress: { position: 16800 },
      file: { path: 'Author/Book/05.mp3', pos: 1203.9 },
    });
  });

  it('leaves a record newer than the span: a place chosen since stands', async () => {
    // The listener went back just before the kill: the move saved at once, and the span
    // of before it was still stored.
    const chosen = capture({ position: 300, updated_at: '2026-10-25T07:33:31.000Z' });
    await writeMirror(chosen);
    await relaunch();
    expect(await record()).toEqual(chosen);
  });

  // fe#259: a server's row read back is stamped by its clock, here 20 s ahead: by this
  // device's it is from before the span's end.
  it("moves a server row older than the span by this device's clock", async () => {
    noteClockSkew('c1', 20_000);
    try {
      await writeMirror({
        ...capture({ updated_at: '2026-10-25T07:33:45.000Z' }),
        server_clock: true,
      });
      await relaunch();
      const moved = await record();
      expect(moved).toMatchObject({ position: 16800, updated_at: '2026-10-25T07:33:30.000Z' });
      // Stamped by this device now: no longer the server's clock.
      expect(moved).not.toHaveProperty('server_clock');
    } finally {
      noteClockSkew('c1', 0);
    }
  });

  it('never moves a place back', async () => {
    const further = capture({ position: 20000 });
    await writeMirror(further);
    await relaunch();
    expect(await record()).toEqual(further);
  });

  it('leaves a finished book', async () => {
    const done = capture({ position: 300, finished: true });
    await writeMirror(done);
    await relaunch();
    expect(await record()).toEqual(done);
  });

  it('creates the first mirror at the recovered file place for an offline resume', async () => {
    const left = span();
    await relaunch(left);
    expect(await record()).toEqual({
      connectionId: 'c1',
      libraryId: 3,
      path: left.path,
      position: left.to.pos,
      file: left.to.file,
      file_pos: left.to.filePos,
      duration: left.duration,
      finished: false,
      playback_speed: left.speed,
      updated_at: left.endedAt,
      device_id: await getDeviceId(),
      ack_version: left.baseVersion,
    });
    expect(resumeLookupOf(undefined, await readLocalPlaces(), 'c1', 3, left.path)).toMatchObject({
      kind: 'progress',
      file: { path: left.to.file, pos: left.to.filePos },
    });
    expect(await outboxEvents('c1')).toHaveLength(1);
  });

  it('creates no first mirror from a span that heard nothing', async () => {
    // A span begun again where the engine was as an offer's answer landed (`answerAfterSpan`):
    // kept before the move reached the engine, it is no word on the place.
    const at = { pos: 16800, file: 'Author/Book/05.mp3', filePos: 1203.9 };
    const now = '2026-10-25T07:33:30.000Z';
    await relaunch(span({ from: at, to: at, startedAt: now, endedAt: now, start: 'continue' }));
    expect(await record()).toBeNull();
    expect(await outboxEvents('c1')).toEqual([]);
  });

  it('never stamps the record later than now (the clock set back since the keep)', async () => {
    await writeMirror(capture());
    const ahead = new Date(Date.now() + 3_600_000).toISOString();
    await relaunch(span({ endedAt: ahead }));
    const moved = await record();
    expect(moved).toMatchObject({ position: 16800 });
    expect(Date.parse(moved!.updated_at)).toBeLessThanOrEqual(Date.now());
  });

  it('reads the mirror once more when a read fails, so the recovered place still lands', async () => {
    await writeMirror(capture());
    const getItem = AsyncStorage.getItem as jest.Mock;
    const read = getItem.getMockImplementation()!;
    // Armed as the recovery asks the downloads registry, just before it changes the mirror.
    let failNext = false;
    let failed = false;
    setDownloadEndCheck(async () => {
      failNext = true;
      return undefined;
    });
    getItem.mockImplementation((key: string) => {
      if (key === PROGRESS_MIRROR_KEY && failNext) {
        failNext = false;
        failed = true;
        return Promise.reject(new Error('busy'));
      }
      return read(key);
    });
    try {
      await relaunch();
    } finally {
      getItem.mockImplementation(read);
      setDownloadEndCheck(async () => undefined);
    }
    expect(failed).toBe(true);
    expect(await record()).toMatchObject({ position: 16800 });
  });

  it('never creates a finished first mirror: the span measures the audio, not the book', async () => {
    // Within 5 s of the audio's end, where a book whose chapters run past it is not finished.
    await relaunch(span({ to: { pos: 61198, file: 'Author/Book/05.mp3', filePos: 3000 } }));
    expect(await record()).toMatchObject({ position: 61198, finished: false });
  });

  it('a removal during recovery clears the old listen and leaves no mirror for the next sign-in', async () => {
    let reading!: () => void;
    let finishRead!: () => void;
    const started = new Promise<void>((resolve) => (reading = resolve));
    const ready = new Promise<void>((resolve) => (finishRead = resolve));
    setDownloadEndCheck(async () => {
      reading();
      await ready;
      return undefined;
    });
    try {
      const recovering = relaunch();
      await started;
      const removing = Promise.all(purges.map((purge) => purge('c1')));
      finishRead();
      await Promise.all([recovering, removing]);
      expect(await record()).toBeNull();
      expect(await outboxEvents('c1')).toEqual([]);
    } finally {
      setDownloadEndCheck(async () => undefined);
    }
  });

  it('drops the file place of the older capture when the span has none', async () => {
    await writeMirror(capture());
    await relaunch(span({ to: { pos: 16800 } }));
    const moved = await record();
    expect(moved).toMatchObject({ position: 16800 });
    expect(moved).not.toHaveProperty('file');
    expect(moved).not.toHaveProperty('file_pos');
  });

  it('reads the end of the book as finished, as a capture there does', async () => {
    await writeMirror(capture({ duration: 16803 }));
    await relaunch();
    expect(await record()).toMatchObject({ position: 16800, finished: true });
  });

  it('never reads a place in a file of unknown length as the end (fe#663)', async () => {
    // Its whole-book seconds run past the book's total while still in that file.
    await writeMirror(capture({ duration: 16790 }));
    await relaunch(span({ endUnknown: true }));
    expect(await record()).toMatchObject({ position: 16800, finished: false });
  });

  it('never reads the end of a queue that ends before its book as finished (D3, fe#185)', async () => {
    // Captured playing a download that lacks the book's last file: its 16803 s are the
    // downloaded part's, and a kill in its last seconds leaves a span at that end.
    await writeMirror(capture({ duration: 16803, partial: true }));
    await relaunch();
    expect(await record()).toMatchObject({ position: 16800, finished: false, partial: true });
  });

  describe("a download that ends before its book, by the download's own fact (D3, fe#185)", () => {
    // This device's download of the book lacks its last file, 06.mp3 (`endsBefore`).
    beforeEach(() =>
      setDownloadEndCheck(async (_c, _l, path) =>
        path === 'Author/Book' ? 'Author/Book/06.mp3' : undefined,
      ),
    );
    afterEach(() => setDownloadEndCheck(async () => undefined));

    it('never reads its end as finished from a server row written into the mirror since the capture', async () => {
      // The server's row (this device's earlier save of the downloaded part's end, read back)
      // was written over the capture: it carries no `partial`.
      await writeMirror(capture({ duration: 16803, device_id: 'server-row' }));
      await relaunch();
      expect(await record()).toMatchObject({ position: 16800, finished: false });
    });

    it("reads the end of the book's last file as finished: that was streamed", async () => {
      await writeMirror(capture({ duration: 16803 }));
      await relaunch(span({ to: { pos: 16800, file: 'Author/Book/06.mp3', filePos: 1203.9 } }));
      expect(await record()).toMatchObject({ position: 16800, finished: true });
    });

    // fe#273: before the launch read the registry (or after a read that threw) the check
    // answered "no early end", as if the download held the book's end.
    it('never reads its end as finished while the downloads registry is not known', async () => {
      setDownloadEndCheck(async () => {
        throw new Error('the downloads registry is not read');
      });
      await writeMirror(capture({ duration: 16803 }));
      await relaunch();
      expect(await record()).toMatchObject({ position: 16800, finished: false });
    });
  });

  it("brings the shared record up to a closed tab's span, dated when that tab kept it", async () => {
    const os = Platform.OS;
    Platform.OS = 'web';
    try {
      await writeMirror(capture());
      const left = {
        ...span({ id: 'left' }),
        owner: 'tab-b',
        keptAt: Date.now() - LIVE_SPAN_MS - 1,
      };
      const live = {
        ...span({ id: 'live', path: 'Author/Other', to: { pos: 99999 } }),
        owner: 'tab-a',
        keptAt: Date.now(),
      };
      await writeMirror(capture({ path: 'Author/Other' }));
      await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify([live, left]));
      resetOutboxForTests();
      await recoverOpenSpan();
      // Not dated now: a tab that has played on since has the newer record.
      expect(await record()).toMatchObject({
        position: 16800,
        updated_at: '2026-10-25T07:33:30.000Z',
      });
      // A span its tab is still playing is that tab's to save.
      expect(await readMirror('c1', 3, 'Author/Other')).toMatchObject({ position: 16782 });
    } finally {
      Platform.OS = os;
    }
  });
});

describe('flushOutbox', () => {
  it('sends a fresh sent_at per attempt and the device id', async () => {
    await appendEvents('c1', [listen('a')]);
    let fail = true;
    const c = client(async (body) => {
      if (fail) throw new TypeError('Network request failed');
      return answer(body);
    });
    jest.useFakeTimers({ now: new Date('2026-10-25T08:00:00.000Z') });
    try {
      await flushOutbox('c1');
      jest.setSystemTime(new Date('2026-10-25T09:30:00.000Z'));
      fail = false;
      await flushOutbox('c1');
    } finally {
      jest.useRealTimers();
    }
    const [first, second] = sent(c);
    expect(first.sent_at).toBe('2026-10-25T08:00:00.000Z');
    expect(second.sent_at).toBe('2026-10-25T09:30:00.000Z');
    expect(second.device_id).toBe(await getDeviceId());
    expect(second).not.toHaveProperty('clock_offset');
    expect(await outboxEvents('c1')).toEqual([]);
  });

  it('keeps everything on a network error (a check, not a down mark) and on a 5xx', async () => {
    await appendEvents('c1', [listen('a')]);
    client(async () => {
      throw new TypeError('Network request failed');
    });
    await flushOutbox('c1');
    expect(reachability.noteFailure).toHaveBeenCalledWith('c1', expect.any(TypeError));
    client(async () => {
      throw new ApiError(503, 'unavailable');
    });
    await flushOutbox('c1');
    expect(await outboxEvents('c1')).toHaveLength(1);
    // The start gate's 503 keeps everything too, and asks for the check no answer does.
    const starting = new ApiError(503, 'the server is starting', 'server_starting');
    client(async () => {
      throw starting;
    });
    await flushOutbox('c1');
    expect(await outboxEvents('c1')).toHaveLength(1);
    expect(reachability.noteFailure).toHaveBeenCalledWith('c1', starting);
  });

  // fe#610: a proxy's 502 or 504, or Cloudflare's 52x, for a server that is down is no answer:
  // everything is kept and the server checked; marked down, the next flushes send nothing into
  // the error, and once it answers the same events go, in the same order, unchanged.
  it.each([502, 504, 520, 521, 522, 523, 524])(
    "holds what waits behind a gateway's %i until the server answers again",
    async (status) => {
      await appendEvents('c1', [listen('a'), listen('b')]);
      const gateway = new ApiError(status, 'Bad Gateway');
      const down = client(async () => {
        throw gateway;
      });
      await flushOutbox('c1');
      expect(down.syncListening).toHaveBeenCalledTimes(1);
      expect(reachability.noteFailure).toHaveBeenCalledWith('c1', gateway);
      const before = await outboxEvents('c1');
      expect(before.map((e) => e.event.id)).toEqual(['a', 'b']);
      // The check found it down: a pause, a cut or the foreground sends nothing meanwhile.
      (reachability.isReachable as jest.Mock).mockReturnValue(false);
      await flushOutbox('c1');
      await flushAllOutboxes();
      expect(down.syncListening).toHaveBeenCalledTimes(1);
      // Each held flush has the server checked instead: the probe's timer may be stopped
      // (the app's JS held in the background), and a mark gone stale must not hold them.
      expect(reachability.recheckReachability).toHaveBeenCalledWith('c1');
      // Back (`onReconnect`): the very events, in order.
      (reachability.isReachable as jest.Mock).mockReturnValue(true);
      const up = client(async (body) => answer(body));
      await flushOutbox('c1');
      expect(sent(up)).toHaveLength(1);
      expect(sent(up)[0].events).toEqual(before.map((e) => e.event));
      expect(await outboxEvents('c1')).toEqual([]);
    },
  );

  it("a sign-out's last chance still tries a server marked down", async () => {
    await appendEvents('c1', [listen('a')]);
    (reachability.isReachable as jest.Mock).mockReturnValue(false);
    const c = client(async (body) => answer(body));
    await flushOutbox('c1');
    expect(c.syncListening).not.toHaveBeenCalled();
    await flushOutbox('c1', { lastChance: true });
    expect(c.syncListening).toHaveBeenCalledTimes(1);
    expect(await outboxEvents('c1')).toEqual([]);
    // The last chance sent them, so it asked for no check.
    expect(reachability.recheckReachability).toHaveBeenCalledTimes(1);
  });

  it('sends in chunks of 200, round after round', async () => {
    await appendEvents(
      'c1',
      Array.from({ length: 450 }, (_, i) => listen(`e${i}`)),
    );
    const c = client(async (body) => answer(body));
    await flushOutbox('c1');
    expect(sent(c).map((b) => b.events.length)).toEqual([200, 200, 50]);
    expect(sent(c)[1].events[0].id).toBe('e200');
    expect(await outboxEvents('c1')).toEqual([]);
  });

  it("sends each round with the connection's client then (a re-pair mid-flush: its new token)", async () => {
    await appendEvents(
      'c1',
      Array.from({ length: 450 }, (_, i) => listen(`e${i}`)),
    );
    let repaired: ReturnType<typeof client> | null = null;
    const before = client(async (body) => {
      // The re-pair lands while the first round is out: the connection's client is another.
      repaired ??= client(async (later) => answer(later));
      return answer(body);
    });
    await flushOutbox('c1');
    expect(sent(before).map((b) => b.events.length)).toEqual([200]);
    expect(sent(repaired!).map((b) => b.events.length)).toEqual([200, 50]);
    expect(await outboxEvents('c1')).toEqual([]);
  });

  // The server's rate limit is the connection's (fe#173): its events wait out the 429's
  // `Retry-After`, rather than going again with every later save, then go by themselves.
  it("holds the connection's events through a 429's Retry-After, then sends them", async () => {
    await appendEvents('c1', [listen('a')]);
    let limited = true;
    const c = client(async (body) => {
      if (limited) throw new ApiError(429, 'slow down', undefined, 60);
      return answer(body);
    });
    jest.useFakeTimers({ now: new Date('2026-10-25T08:00:00.000Z') });
    try {
      await flushOutbox('c1');
      expect(c.syncListening).toHaveBeenCalledTimes(1);
      expect(rateLimited('c1')).toBe(true);
      limited = false;
      // A save during the wait sends nothing.
      await flushOutbox('c1');
      expect(c.syncListening).toHaveBeenCalledTimes(1);
      expect(await outboxEvents('c1')).toHaveLength(1);
      // The wait is over: the events held go without another save to send them.
      await jest.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 50 && c.syncListening.mock.calls.length < 2; i++) {
        await jest.advanceTimersByTimeAsync(10);
      }
      expect(c.syncListening).toHaveBeenCalledTimes(2);
      await flushOutbox('c1');
      expect(await outboxEvents('c1')).toEqual([]);
    } finally {
      jest.useRealTimers();
      forgetRateLimit('c1');
    }
  });

  // A proxy turning the device away (fe#295) holds the events; the server's own answer ends
  // the episode, and they go then, under every id they name, not at the next save.
  it("sends the events a proxy's refusals held once the episode ends", async () => {
    setConnectionAliases({ legacy: 'c1' });
    await appendEvents('c1', [listen('a')]);
    await appendEvents('legacy', [listen('b')]);
    let refusing = true;
    const c = client(async (body) => {
      if (refusing) throw new ApiError(403, 'Forbidden', undefined, undefined, true);
      return answer(body);
    });
    (resolveClient as jest.Mock).mockImplementation((cid: string) =>
      cid === 'c1' || cid === 'legacy' ? (c as unknown as ApiClient) : null,
    );
    try {
      await flushOutbox('c1');
      expect(c.syncListening).toHaveBeenCalled();
      expect(await outboxEvents('c1')).toHaveLength(1);
      refusing = false;
      c.syncListening.mockClear();
      proxyRefusalsOver('c1');
      for (let i = 0; i < 50 && c.syncListening.mock.calls.length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(c.syncListening).toHaveBeenCalledTimes(2);
      expect(await outboxEvents('c1')).toEqual([]);
      expect(await outboxEvents('legacy')).toEqual([]);
    } finally {
      setConnectionAliases({});
    }
  });

  // The wait is held under the connection's id now: events still naming the id the identity
  // migration moved it from were held by it, and went with nothing at its end.
  it("sends a moved connection's events under its old id when the wait is over", async () => {
    setConnectionAliases({ legacy: 'c1' });
    await appendEvents('legacy', [listen('a')]);
    let limited = true;
    const c = client(async (body) => {
      if (limited) throw new ApiError(429, 'slow down', undefined, 60);
      return answer(body);
    });
    (resolveClient as jest.Mock).mockImplementation((cid: string) =>
      cid === 'c1' || cid === 'legacy' ? (c as unknown as ApiClient) : null,
    );
    jest.useFakeTimers({ now: new Date('2026-10-25T08:00:00.000Z') });
    try {
      await flushOutbox('legacy');
      expect(c.syncListening).toHaveBeenCalledTimes(1);
      expect(rateLimited('c1')).toBe(true);
      limited = false;
      await jest.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 50 && c.syncListening.mock.calls.length < 2; i++) {
        await jest.advanceTimersByTimeAsync(10);
      }
      expect(c.syncListening).toHaveBeenCalledTimes(2);
      expect(await outboxEvents('legacy')).toEqual([]);
    } finally {
      jest.useRealTimers();
      setConnectionAliases({});
      forgetRateLimit('c1');
    }
  });

  // A sign-out's last send and the purge after it: events still naming the id the identity
  // migration moved the connection from were neither sent nor purged, left for good.
  describe("a moved connection's events under its old id at sign-out", () => {
    beforeEach(() => setConnectionAliases({ legacy: 'c1' }));
    afterEach(() => {
      setConnectionAliases({});
      forgetRateLimit('c1');
    });

    it('sends them in the last send, during a 429 too', async () => {
      await appendEvents('legacy', [listen('a')]);
      await appendEvents('c1', [listen('b')]);
      await appendEvents('c2', [listen('x')]);
      const c = client(async (body) => answer(body));
      (resolveClient as jest.Mock).mockImplementation((cid: string) =>
        cid === 'c1' || cid === 'legacy' ? (c as unknown as ApiClient) : null,
      );
      noteRateLimit('c1', new ApiError(429, 'slow down', undefined, 60));
      expect(await unsentListens('c1')).toBe(0);
      expect(
        sent(c)
          .flatMap((r) => r.events.map((e) => e.id))
          .sort(),
      ).toEqual(['a', 'b']);
      expect((await outboxEvents()).map((e) => e.event.id)).toEqual(['x']);
    });

    it('counts them as unsent, then purges them with the rest', async () => {
      await appendEvents('legacy', [listen('a')]);
      await appendEvents('c2', [listen('x')]);
      (reachability.isReachable as jest.Mock).mockReturnValue(false);
      expect(await unsentListens('c1')).toBe(1);
      for (const purge of purges) await purge('c1');
      expect((await outboxEvents()).map((e) => e.event.id)).toEqual(['x']);
    });
  });

  it('holds the connection after a 429 on an event sent alone', async () => {
    await appendEvents('c1', [listen('a'), listen('b')]);
    let calls = 0;
    client(async () => {
      calls++;
      throw calls === 1
        ? new ApiError(400, 'invalid request')
        : new ApiError(429, 'slow down', undefined, 60);
    });
    try {
      await flushOutbox('c1');
      expect(calls).toBe(2);
      expect(rateLimited('c1')).toBe(true);
      expect(await outboxEvents('c1')).toHaveLength(2);
    } finally {
      forgetRateLimit('c1');
    }
  });

  it('halves the chunk on a 413 or too_many_events', async () => {
    await appendEvents(
      'c1',
      Array.from({ length: 300 }, (_, i) => listen(`e${i}`)),
    );
    let calls = 0;
    const c = client(async (body) => {
      calls++;
      if (calls === 1) throw new ApiError(413, 'too large');
      if (calls === 2) throw new ApiError(400, 'too many events', 'too_many_events');
      return answer(body);
    });
    await flushOutbox('c1');
    expect(sent(c).map((b) => b.events.length)).toEqual([200, 100, 50, 50, 50, 50, 50, 50]);
    expect(await outboxEvents('c1')).toEqual([]);
  });

  it('a 400 on a batch resends one by one once; one still refused alone moves to the list', async () => {
    await appendEvents('c1', [listen('good'), listen('bad'), listen('also-good')]);
    const c = client(async (body) => {
      if (body.events.length > 1 || body.events[0].id === 'bad') {
        throw new ApiError(400, 'invalid request');
      }
      return answer(body);
    });
    await flushOutbox('c1');
    expect(sent(c).map((b) => b.events.map((e) => e.id))).toEqual([
      ['good', 'bad', 'also-good'],
      ['good'],
      ['bad'],
      ['also-good'],
    ]);
    expect(jest.mocked(reachability.noteSuccess).mock.calls).toEqual([['c1'], ['c1']]);
    expect(await outboxEvents('c1')).toEqual([]);
    const state = await syncStateOf('c1');
    expect(state.failed?.map((f) => [f.event.id, f.reason])).toEqual([['bad', 'invalid']]);
  });

  it("every status but rejected removes the event; rejected moves to the couldn't-sync list", async () => {
    const statuses: Record<string, Partial<ListeningSyncResult>> = {
      a: { status: 'applied' },
      b: { status: 'duplicate' },
      c: { status: 'diverged', kept: 'stored' },
      d: { status: 'not_applied', reason: 'resume_behind' },
      e: { status: 'rejected', reason: 'duration_mismatch' },
    };
    await appendEvents(
      'c1',
      Object.keys(statuses).map((id) => listen(id)),
    );
    client(async (body) => answer(body, (e) => statuses[e.id]));
    await flushOutbox('c1');
    expect(await outboxEvents('c1')).toEqual([]);
    const state = await syncStateOf('c1');
    expect(state.failed?.map((f) => [f.event.id, f.reason])).toEqual([['e', 'duration_mismatch']]);
    expect(state.lastSyncAt).toEqual(expect.any(String));
    // Discard takes it off the list.
    await discardFailed('c1', 'e');
    expect((await syncStateOf('c1')).failed).toEqual([]);
  });

  // Pixel 6a: listens over a download that ends before its book carried the downloaded
  // part's length, and the server refused them all; the list said so, the server had nothing.
  describe('a listen refused for its length over an early-ending download', () => {
    const at = new Date().toISOString();
    const refused = (
      id: string,
      reason = 'duration_mismatch',
      over: Partial<ListeningEvent> = {},
    ) => ({
      event: listen(id, { duration: 4501, ...over }),
      reason,
      at,
    });
    afterEach(() => setDownloadLengthCheck(async () => undefined));

    it("goes back to the outbox at the book's length, and off the list", async () => {
      setDownloadLengthCheck(async (_c, _l, path) => (path === 'Author/Book' ? 4561 : undefined));
      await AsyncStorage.setItem(
        SYNC,
        JSON.stringify({
          c1: {
            failed: [
              refused('a'),
              refused('other-book', 'duration_mismatch', { path: 'Other/Book' }),
              refused('gone', 'not_found'),
            ],
          },
        }),
      );
      await resendMismatched();
      const out = await outboxEvents('c1');
      expect(out.map((e) => [e.event.id, (e.event as { duration?: number }).duration])).toEqual([
        ['a', 4561],
      ]);
      expect((await syncStateOf('c1')).failed?.map((f) => f.event.id)).toEqual([
        'other-book',
        'gone',
      ]);
    });

    it('goes back with no length when the book length is not known, and never twice', async () => {
      setDownloadLengthCheck(async () => 0);
      await AsyncStorage.setItem(
        SYNC,
        JSON.stringify({
          c1: {
            failed: [refused('a'), refused('b', 'duration_mismatch', { duration: undefined })],
          },
        }),
      );
      await resendMismatched();
      const out = await outboxEvents('c1');
      expect(out.map((e) => e.event.id)).toEqual(['a']);
      expect(out[0].event).not.toHaveProperty('duration');
      // One refused again at the length it would be sent with stays on the list.
      expect((await syncStateOf('c1')).failed?.map((f) => f.event.id)).toEqual(['b']);
    });

    it('leaves on the list one refused again while it was being queued', async () => {
      const again = { ...refused('a'), at: new Date(Date.now() + 1000).toISOString() };
      const list = (f: object) =>
        AsyncStorage.setItem(SYNC, JSON.stringify({ c1: { failed: [f] } }));
      await list(refused('a'));
      // Asked between the list's read and its write.
      setDownloadLengthCheck(async () => {
        await list(again);
        return 4561;
      });
      await resendMismatched();
      expect((await syncStateOf('c1')).failed).toEqual([again]);
    });
  });

  // fe#737: server#776 accepts most of them since 2.8.0, and nothing sent them again.
  describe('a listen refused for its length over a complete download', () => {
    const minutesAgo = (n: number) => Date.now() - n * 60_000;
    /** On the list since an hour ago, as an app before v2.8.0 left it. */
    const refusedBefore = () =>
      AsyncStorage.setItem(
        SYNC,
        JSON.stringify({
          c1: {
            failed: [
              {
                event: listen('a'),
                reason: 'duration_mismatch',
                at: new Date(minutesAgo(60)).toISOString(),
              },
            ],
          },
        }),
      );
    const refuse = () =>
      client(async (body) =>
        answer(body, () => ({ status: 'rejected', reason: 'duration_mismatch' })),
      );
    const failed = async () => (await syncStateOf('c1')).failed ?? [];
    /** What a launch or the foreground sends of it: the events of each request. */
    const sentBy = async (c: ReturnType<typeof client>) => {
      c.syncListening.mockClear();
      await flushAllOutboxes();
      return sent(c).map((b) => b.events);
    };
    const chaptersRead = (duration: number, minutes: number) =>
      (mockChapters = { data: { duration }, dataUpdatedAt: minutesAgo(minutes) });

    it('is sent once more, as it is, once its server allows more, and is gone when taken', async () => {
      await refusedBefore();
      const c = client(async (body) => answer(body));
      // Not known yet, then as old as the one that refused it.
      expect(await sentBy(c)).toEqual([]);
      mockVersion = '2.7.1';
      expect(await sentBy(c)).toEqual([]);
      expect(await failed()).toHaveLength(1);
      mockVersion = '2.8.0';
      expect(await sentBy(c)).toEqual([[listen('a')]]);
      expect(await failed()).toEqual([]);
      expect(await outboxEvents('c1')).toEqual([]);
    });

    it.each(['2.8.0', 'dev-7dd76bb'])('refused again by %s, it stays on the list', async (v) => {
      await refusedBefore();
      const c = refuse();
      mockVersion = v;
      expect(await sentBy(c)).toHaveLength(1);
      expect(await failed()).toMatchObject([{ event: { id: 'a' }, by: { version: v } }]);
      expect(await sentBy(c)).toEqual([]);
      // As it does after a relaunch.
      resetOutboxForTests();
      expect(await sentBy(c)).toEqual([]);
      expect(await failed()).toHaveLength(1);
      // The next update may take it.
      mockVersion = '2.8.1';
      expect(await sentBy(c)).toHaveLength(1);
      expect(await sentBy(c)).toEqual([]);
    });

    it('is not sent again when that server refused it first', async () => {
      mockVersion = '2.8.0';
      const c = refuse();
      await appendEvents('c1', [listen('a')]);
      expect(await sentBy(c)).toHaveLength(1);
      expect(await sentBy(c)).toEqual([]);
      expect(await failed()).toHaveLength(1);
    });

    // Another tab's copy of the server's facts can be older than the one it was sent again by.
    it('remembers what it was sent again for, whichever tab hears the refusal', async () => {
      await refusedBefore();
      mockVersion = '2.8.0';
      await resendMismatched();
      mockVersion = '2.7.1';
      expect(await sentBy(refuse())).toHaveLength(1);
      mockVersion = '2.8.0';
      expect(await sentBy(refuse())).toEqual([]);
    });

    // Off the list with storage refusing the outbox, a kill before the send lost it.
    it('stays on the list too while storage will not hold it in the outbox', async () => {
      await refusedBefore();
      mockVersion = '2.8.0';
      const setItem = jest.mocked(AsyncStorage.setItem);
      const write = setItem.getMockImplementation()!;
      setItem.mockImplementation(async (key, value) => {
        if (key === OUTBOX) throw new Error('quota');
        return write(key, value);
      });
      try {
        await resendMismatched();
      } finally {
        setItem.mockImplementation(write);
      }
      expect((await failed()).map((f) => f.event.id)).toEqual(['a']);
      // Killed there and opened again: sent, once.
      resetOutboxForTests();
      const c = client(async (body) => answer(body));
      expect(await sentBy(c)).toEqual([[listen('a')]]);
      expect(await failed()).toEqual([]);
      expect(await sentBy(c)).toEqual([]);
    });

    it('is not queued for a connection removed meanwhile', async () => {
      await refusedBefore();
      mockVersion = '2.8.0';
      // Asked between the list's read and the outbox's write.
      setDownloadLengthCheck(async () => {
        await Promise.all(purges.map((purge) => purge('c1')));
        return undefined;
      });
      try {
        await resendMismatched();
      } finally {
        setDownloadLengthCheck(async () => undefined);
      }
      expect(await outboxEvents()).toEqual([]);
      expect(JSON.parse((await AsyncStorage.getItem(SYNC))!)).toEqual({});
    });

    it("is sent once more when the book's chapters were read again since, with another length", async () => {
      await refusedBefore();
      const c = refuse();
      mockVersion = '2.7.1';
      // Read before it was refused, then a download's own part of the book.
      chaptersRead(61180, 90);
      expect(await sentBy(c)).toEqual([]);
      notePartChapters(chaptersRead(30000, 1).data);
      expect(await sentBy(c)).toEqual([]);
      chaptersRead(61190, 1);
      expect(await sentBy(c)).toEqual([[listen('a')]]);
      expect(await failed()).toMatchObject([{ by: { version: '2.7.1', length: 61190 } }]);
      // Read again, the same; then another length.
      chaptersRead(61190, -1);
      expect(await sentBy(c)).toEqual([]);
      chaptersRead(61200, -1);
      expect(await sentBy(c)).toHaveLength(1);
    });
  });

  it("keeps the newest MAX_COULD_NOT_SYNC on the couldn't-sync list", async () => {
    const count = MAX_COULD_NOT_SYNC + 50;
    await appendEvents(
      'c1',
      Array.from({ length: count }, (_, i) => listen(`r${i}`)),
    );
    client(async (body) => answer(body, () => ({ status: 'rejected', reason: 'not_found' })));
    await flushOutbox('c1');
    const failed = (await syncStateOf('c1')).failed ?? [];
    expect(failed).toHaveLength(MAX_COULD_NOT_SYNC);
    expect(failed[failed.length - 1].event.id).toBe(`r${count - 1}`);
    expect(await outboxEvents('c1')).toEqual([]);
  });

  it("keeps a couldn't-sync entry 30 days", async () => {
    const at = '2026-10-01T00:00:00.000Z';
    await AsyncStorage.setItem(
      SYNC,
      JSON.stringify({ c1: { failed: [{ event: listen('old'), reason: 'too_old', at }] } }),
    );
    expect((await syncStateOf('c1', Date.parse(at) + 1000)).failed).toHaveLength(1);
    expect(await syncStateOf('c1', Date.parse(at) + COULD_NOT_SYNC_KEEP_MS)).toEqual({
      failed: [],
    });
  });

  it("puts the answer's rows in the cache and acknowledges a row that kept this device's event", async () => {
    const deviceId = await getDeviceId();
    await appendEvents('c1', [listen('a')]);
    const row: Progress = {
      library_id: 3,
      path: 'Author/Book',
      position: 16800,
      duration: 61200,
      finished: false,
      playback_speed: 1.2,
      version: 42,
      device_id: deviceId,
      updated_at: '2026-10-25T07:33:30.000Z',
    };
    client(async (body) => answer(body, () => ({ status: 'applied' }), [row]));
    await flushOutbox('c1');
    expect(queryClient.setQueryData).toHaveBeenCalledWith(
      ['progress', 'c1', 3, 'Author/Book'],
      row,
    );
    expect((await readMirror('c1', 3, 'Author/Book'))?.ack_version).toBe(42);
  });

  it('a mirror that cannot be read leaves the rest of the answer to land', async () => {
    const deviceId = await getDeviceId();
    await appendEvents('c1', [listen('a')]);
    const row: Progress = {
      library_id: 3,
      path: 'Author/Book',
      position: 16800,
      duration: 61200,
      finished: false,
      playback_speed: 1.2,
      version: 42,
      device_id: deviceId,
      updated_at: '2026-10-25T07:33:30.000Z',
    };
    client(async (body) => answer(body, () => ({ status: 'applied' }), [row]));
    const told: unknown[] = [];
    const stop = onSyncAnswer((_cid, rows) => told.push(rows));
    const getItem = AsyncStorage.getItem as jest.Mock;
    const read = getItem.getMockImplementation()!;
    getItem.mockImplementation((key: string) =>
      key === PROGRESS_MIRROR_KEY ? Promise.reject(new Error('unreadable')) : read(key),
    );
    try {
      await flushOutbox('c1');
    } finally {
      getItem.mockImplementation(read);
      stop();
    }
    expect(queryClient.setQueryData).toHaveBeenCalledWith(
      ['progress', 'c1', 3, 'Author/Book'],
      row,
    );
    expect(told).toEqual([[row]]);
  });

  it("caches this device's newer place, with the row, when the server kept another device's (fe#211)", async () => {
    const deviceId = await getDeviceId();
    // This device resumed behind another device's further place, and played on since.
    await writeMirror({
      connectionId: 'c1',
      libraryId: 3,
      path: 'Author/Book',
      position: 7200,
      duration: 61200,
      finished: false,
      playback_speed: 1,
      device_id: deviceId,
      updated_at: '2026-10-25T08:00:00.000Z',
    });
    await appendEvents('c1', [listen('a')]);
    const row: Progress = {
      library_id: 3,
      path: 'Author/Book',
      position: 16800,
      duration: 61200,
      finished: false,
      playback_speed: 1.2,
      version: 42,
      device_id: 'tablet',
      updated_at: '2026-10-25T07:33:30.000Z',
    };
    client(async (body) => ({
      ...answer(body, () => ({ status: 'not_applied', reason: 'resume_behind' }), [row]),
      server_time: body.sent_at,
    }));
    await flushOutbox('c1');
    // Where Resume plays, as the book's own read answers, never the row alone.
    expect(queryClient.setQueryData).toHaveBeenCalledWith(
      ['progress', 'c1', 3, 'Author/Book'],
      expect.objectContaining({ position: 7200, device_id: deviceId, version: 0, server: row }),
    );
    // Another device's row is not acknowledged by the answer.
    expect((await readMirror('c1', 3, 'Author/Book'))?.ack_version).toBeUndefined();
  });

  it('acknowledges the row an unfinish of a book another device finished hands this device', async () => {
    // The server's unfinish of a finished row takes it for this device (server 0b7ce0f).
    const deviceId = await getDeviceId();
    const unfinish = {
      id: 'u',
      kind: 'unfinish',
      library_id: 3,
      path: 'Author/Book',
      at: '2026-10-25T08:00:00.000Z',
      base_version: 9,
    } as ListeningEvent;
    await appendEvents('c1', [unfinish]);
    const row: Progress = {
      library_id: 3,
      path: 'Author/Book',
      position: 61200,
      duration: 61200,
      finished: false,
      playback_speed: 1,
      version: 10,
      device_id: deviceId,
      updated_at: '2026-10-25T08:00:00.000Z',
    };
    client(async (body) => answer(body, () => ({ status: 'applied' }), [row]));
    await flushOutbox('c1');
    expect((await readMirror('c1', 3, 'Author/Book'))?.ack_version).toBe(10);
  });

  it('one flush in flight per connection; a call meanwhile makes it go round again', async () => {
    await appendEvents('c1', [listen('a')]);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const c = client(async (body) => {
      await gate;
      return answer(body);
    });
    const first = flushOutbox('c1');
    while (c.syncListening.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 0));
    await appendEvents('c1', [listen('b')]);
    const second = flushOutbox('c1');
    await new Promise((r) => setTimeout(r, 0));
    expect(c.syncListening).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(sent(c).map((b) => b.events.map((e) => e.id))).toEqual([['a'], ['b']]);
  });

  // fe#208: an Undo's progress edit must not be followed by the finish it undoes.
  it('only a reply for the queued finish refreshes its book, once per batch', async () => {
    const delivered = jest.fn();
    const stop = onFinishDelivered(delivered);
    const finish = (id: string) => ({
      id,
      kind: 'finish' as const,
      library_id: 3,
      path: 'Author/Book',
      at: new Date().toISOString(),
    });
    const c = client(async (body) => answer(body, () => ({ status: 'duplicate' })));
    c.syncListening.mockRejectedValueOnce(new Error('offline'));
    try {
      await appendEvents('c1', [finish('one'), finish('two')]);
      await flushOutbox('c1');
      expect(delivered).not.toHaveBeenCalled();
      await flushOutbox('c1');
      expect(c.syncListening).toHaveBeenCalledTimes(2);
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(delivered).toHaveBeenCalledWith('c1', [{ libraryId: 3, path: 'Author/Book' }]);
    } finally {
      stop();
    }
  });

  describe("withdrawFinish (before an Undo's edit)", () => {
    const finish = (id: string, path = 'Author/Book') =>
      ({
        id,
        kind: 'finish',
        library_id: 3,
        path,
        at: '2026-10-25T08:00:00.000Z',
      }) as ListeningEvent;
    const tick = () => new Promise((r) => setTimeout(r, 0));

    it.each([true, false])(
      'publishes a finish once when flush and keepalive overlap (keepalive first: %s)',
      async (keepaliveFirst) => {
        await appendEvents('c1', [finish('f')]);
        const replies = new Map<boolean, () => void>();
        const c = client(async (body, opts) => {
          const keepalive = !!opts?.keepalive;
          await new Promise<void>((resolve) => replies.set(keepalive, resolve));
          return answer(body, () => ({
            status: keepalive === keepaliveFirst ? 'applied' : 'duplicate',
          }));
        });
        const delivered = jest.fn();
        const stop = onFinishDelivered(delivered);
        const answers = jest.fn();
        const stopAnswers = onSyncAnswer(answers);
        try {
          const flushing = flushOutbox('c1');
          while (c.syncListening.mock.calls.length === 0) await tick();
          sendOnPageHide([], 'dev');
          replies.get(keepaliveFirst)!();
          await until(() => answers.mock.calls.length === 1, 'the first reply');
          replies.get(!keepaliveFirst)!();
          await flushing;
          await until(() => answers.mock.calls.length === 2, 'both replies');
          expect(delivered.mock.calls).toEqual([['c1', [{ libraryId: 3, path: 'Author/Book' }]]]);
        } finally {
          stop();
          stopAnswers();
        }
      },
    );

    it('publishes a keepalive finish answered before its append and leaves no duplicate to send', async () => {
      await recoverOpenSpan();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const c = client(async (body) => answer(body));
      const delivered = jest.fn();
      const stop = onFinishDelivered(delivered);
      const appending = appendInTurn('c1', [finish('f')], () => held.then(() => 1));
      try {
        sendOnPageHide([], 'dev');
        await until(() => delivered.mock.calls.length === 1, 'the keepalive reply');
        sendOnPageHide([], 'dev');
        release();
        await appending;
        await flushOutbox('c1');
        expect(c.syncListening).toHaveBeenCalledTimes(1);
        expect(delivered.mock.calls).toEqual([['c1', [{ libraryId: 3, path: 'Author/Book' }]]]);
        expect(await outboxEvents('c1')).toEqual([]);
      } finally {
        release();
        await appending;
        stop();
      }
    });

    it("takes the book's waiting finish back (only it); the restore sends it after all", async () => {
      await appendEvents('c1', [listen('a'), finish('f'), finish('g', 'Other/Book')]);
      const { unsent, restore } = await withdrawFinish('c1', 3, 'Author/Book');
      expect(unsent).toBe(true);
      expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['a', 'g']);
      const c = client(async (body) => answer(body));
      await flushOutbox('c1');
      expect(sent(c).flatMap((b) => b.events.map((e) => e.id))).toEqual(['a', 'g']);
      await restore();
      await flushOutbox('c1');
      expect(
        sent(c)
          .at(-1)
          ?.events.map((e) => e.id),
      ).toEqual(['f']);
    });

    it("rechecks this launch's withdrawn finish even when its chunk was already read", async () => {
      await appendEvents('c1', [listen('listen'), finish('f')]);
      const c = client(async (body) => answer(body));
      const sync = jest.requireActual<typeof import('./progress-sync')>('./progress-sync');
      let release!: (id: string) => void;
      const held = new Promise<string>((resolve) => {
        release = resolve;
      });
      const device = jest.spyOn(sync, 'getDeviceId').mockImplementationOnce(() => held);
      const flushing = flushOutbox('c1');
      try {
        while (device.mock.calls.length === 0) await tick();
        expect((await withdrawFinish('c1', 3, 'Author/Book')).unsent).toBe(true);
      } finally {
        release('dev-1');
        await flushing;
        device.mockRestore();
      }
      expect(sent(c).map((body) => body.events.map((event) => event.id))).toEqual([['listen']]);
    });

    it('a finish being sent is waited for: the withdrawal ends after its answer', async () => {
      await appendEvents('c1', [finish('f')]);
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const c = client(async (body) => {
        await gate;
        return answer(body);
      });
      const flushing = flushOutbox('c1');
      while (c.syncListening.mock.calls.length === 0) await tick();
      let done = false;
      const withdrawing = withdrawFinish('c1', 3, 'Author/Book').then((w) => {
        done = true;
        return w;
      });
      await tick();
      expect(done).toBe(false);
      release();
      const [, taken] = await Promise.all([flushing, withdrawing]);
      expect(await outboxEvents('c1')).toEqual([]);
      // The server has it: the Undo needs its edit.
      expect(taken.unsent).toBe(false);
    });

    it('one finish answered while another waited: the Undo still needs its edit', async () => {
      await appendEvents('c1', [finish('f')]);
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const c = client(async (body) => {
        await gate;
        return answer(body);
      });
      const flushing = flushOutbox('c1');
      while (c.syncListening.mock.calls.length === 0) await tick();
      await appendEvents('c1', [finish('g')]);
      const withdrawing = withdrawFinish('c1', 3, 'Author/Book');
      await tick();
      release();
      const [, taken] = await Promise.all([flushing, withdrawing]);
      expect(await outboxEvents('c1')).toEqual([]);
      expect(taken.unsent).toBe(false);
    });

    it("a rollback's PUT of the finish is waited for too", async () => {
      await appendEvents('c1', [finish('f')]);
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const c = client(async () => {
        throw new ApiError(404, 'not found');
      });
      c.saveProgress.mockImplementation(async () => {
        await gate;
        return {};
      });
      const flushing = flushOutbox('c1');
      while (c.saveProgress.mock.calls.length === 0) await tick();
      let done = false;
      const withdrawing = withdrawFinish('c1', 3, 'Author/Book').then(() => (done = true));
      await tick();
      expect(done).toBe(false);
      release();
      await Promise.all([flushing, withdrawing]);
      expect(await outboxEvents('c1')).toEqual([]);
    });

    // The lost answer: the request arrived, the server finished the book, and the answer
    // never came back. Counted as unsent, the Undo was done on this device alone and the
    // book stayed finished on the server.
    it('a finish whose send got no answer may be on the server: the Undo needs its edit', async () => {
      await appendEvents('c1', [finish('f')]);
      let fail: (e: Error) => void = () => {};
      const c = client(() => new Promise((_r, reject) => (fail = reject)));
      const flushing = flushOutbox('c1');
      while (c.syncListening.mock.calls.length === 0) await tick();
      const withdrawing = withdrawFinish('c1', 3, 'Author/Book');
      fail(new TypeError('Failed to fetch'));
      const [, taken] = await Promise.all([flushing, withdrawing]);
      expect(taken.unsent).toBe(false);
      // Taken back all the same: sent while the edit is out, it could land after it.
      expect(await outboxEvents('c1')).toEqual([]);
      await flushOutbox('c1');
      expect(c.syncListening).toHaveBeenCalledTimes(1);
    });

    it('an edit that failed puts that finish back: sent again, the book finished on both sides', async () => {
      await appendEvents('c1', [finish('f')]);
      let lost = true;
      const c = client(async (body) => {
        if (lost) throw new TimeoutError(15000);
        return answer(body);
      });
      await flushOutbox('c1');
      const taken = await withdrawFinish('c1', 3, 'Author/Book');
      expect(taken.unsent).toBe(false);
      lost = false;
      await taken.restore();
      await flushOutbox('c1');
      expect(sent(c).map((b) => b.events.map((e) => e.id))).toEqual([['f'], ['f']]);
      expect(await outboxEvents('c1')).toEqual([]);
    });

    it('a failed edit restores a memory-marked finish with its delivery history', async () => {
      await appendEvents('c1', [finish('f')]);
      const c = client(async () => {
        throw new TimeoutError(15000);
      });
      await flushOutbox('c1');
      const taken = await withdrawFinish('c1', 3, 'Author/Book');
      c.syncListening.mockRejectedValue(new ApiError(503, 'busy'));
      await taken.restore();
      await flushOutbox('c1');
      expect(await outboxEvents('c1')).toEqual([
        expect.objectContaining({
          maybeReached: true,
          event: expect.objectContaining({ id: 'f' }),
        }),
      ]);
      expect((await withdrawFinish('c1', 3, 'Author/Book')).unsent).toBe(false);
    });

    // Asked again after the take, a server marked down in between made the Undo one of this
    // device alone, over a finish the server may hold (fe#258).
    it('a carried finish taken while its server looked reachable still takes the edit', async () => {
      await appendEvents('c1', [finish('f')]);
      client(async () => {
        throw new ApiError(504, 'gateway timeout');
      });
      await flushOutbox('c1');
      (reachability.isReachable as jest.Mock).mockReturnValueOnce(true).mockReturnValue(false);
      try {
        const taken = await withdrawFinish('c1', 3, 'Author/Book');
        expect(taken).toMatchObject({ unsent: false });
        expect(taken.unreachable).toBeUndefined();
      } finally {
        (reachability.isReachable as jest.Mock).mockReturnValue(true);
      }
    });

    // A gateway lost the server, or a 2xx body could not be read.
    it.each([502, 504, 520, 524, 200])(
      'a %i is no answer from the server either: it may hold the finish',
      async (status) => {
        await appendEvents('c1', [finish('f')]);
        client(async () => {
          throw new ApiError(status, 'no answer');
        });
        await flushOutbox('c1');
        expect((await withdrawFinish('c1', 3, 'Author/Book')).unsent).toBe(false);
      },
    );

    // fe#258 (4a): undone here, a finish whose request did arrive stayed on the server,
    // which then won on reconnect. The Undo fails instead, the finish left as it was.
    it('the server down by the Undo: no edit can be made, so the Undo fails, nothing taken', async () => {
      await appendEvents('c1', [finish('f')]);
      client(async () => {
        throw new TypeError('Failed to fetch');
      });
      await flushOutbox('c1');
      // The check that follows a request with no answer marked the server down.
      (reachability.isReachable as jest.Mock).mockReturnValue(false);
      try {
        const taken = await withdrawFinish('c1', 3, 'Author/Book');
        expect(taken).toMatchObject({ unsent: false, unreachable: true });
        expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['f']);
      } finally {
        (reachability.isReachable as jest.Mock).mockReturnValue(true);
      }
      // Back: the Undo takes the finish and its edit.
      const taken = await withdrawFinish('c1', 3, 'Author/Book');
      expect(taken).toMatchObject({ unsent: false });
      expect(taken.unreachable).toBeUndefined();
      expect(await outboxEvents('c1')).toEqual([]);
    });

    // fe#258: counted as taken, the finish storage still held was sent after a restart, over
    // the Undo's edit.
    it('a withdrawal storage would not keep takes nothing and fails', async () => {
      await appendEvents('c1', [listen('a'), finish('f')]);
      jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('quota'));
      await expect(withdrawFinish('c1', 3, 'Author/Book')).rejects.toThrow();
      expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['a', 'f']);
      const stored = (
        JSON.parse((await AsyncStorage.getItem(OUTBOX))!) as { event: { id: string } }[]
      ).map((e) => e.event.id);
      expect(stored).toEqual(['a', 'f']);
      // Not withdrawn: a send leaves it in.
      const c = client(async (body) => answer(body));
      await flushOutbox('c1');
      expect(sent(c).flatMap((b) => b.events.map((e) => e.id))).toEqual(['a', 'f']);
    });

    // fe#258: put back at the end, the finish went after what was listened to since (an
    // unfinish and a restart included), and finished the book again over them.
    it('an edit that failed puts the finish back where it was, ahead of what came since', async () => {
      await appendEvents('c1', [listen('a'), finish('f'), listen('b')]);
      const taken = await withdrawFinish('c1', 3, 'Author/Book');
      await appendEvents('c1', [listen('c')]);
      await taken.restore();
      expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['a', 'f', 'b', 'c']);
    });

    it('put back with everything ahead of it sent: first', async () => {
      await appendEvents('c1', [listen('a'), finish('f')]);
      const taken = await withdrawFinish('c1', 3, 'Author/Book');
      client(async (body) => answer(body));
      await flushOutbox('c1');
      await appendEvents('c1', [listen('c')]);
      await taken.restore();
      expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['f', 'c']);
    });

    // fe#258: put back after a sign-out, the finish outlived the purge and was sent once
    // the same account signed in again.
    it('signed out before an edit failed: nothing is put back', async () => {
      await appendEvents('c1', [finish('f')]);
      const taken = await withdrawFinish('c1', 3, 'Author/Book');
      for (const purge of purges) await purge('c1');
      await taken.restore();
      expect(await outboxEvents('c1')).toEqual([]);
    });

    it('a finish whose send could not leave (its server marked down) is unsent', async () => {
      await appendEvents('c1', [finish('f')]);
      const c = client(async () => {
        throw new TypeError('Failed to fetch');
      });
      (reachability.isReachable as jest.Mock).mockReturnValue(false);
      try {
        await flushOutbox('c1');
      } finally {
        (reachability.isReachable as jest.Mock).mockReturnValue(true);
      }
      // Back since: the finish still never left this device (the flush held it, fe#610).
      const taken = await withdrawFinish('c1', 3, 'Author/Book');
      expect(taken.unsent).toBe(true);
      expect(await outboxEvents('c1')).toEqual([]);
      await flushOutbox('c1');
      expect(c.syncListening).not.toHaveBeenCalled();
    });

    it.each([500, 503, 521, 522, 523])('a finish refused with %i is unsent', async (status) => {
      await appendEvents('c1', [finish('f')]);
      client(async () => {
        throw new ApiError(status, 'refused');
      });
      await flushOutbox('c1');
      const taken = await withdrawFinish('c1', 3, 'Author/Book');
      expect(taken.unsent).toBe(true);
      expect(await outboxEvents('c1')).toEqual([]);
    });

    // fe#258: a page only hidden comes back (the back-forward cache) with its keepalive
    // request still out; the Undo took the finish back from under it.
    it("an Undo waits for the page's keepalive send: answered, the server has it", async () => {
      await appendEvents('c1', [finish('f')]);
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      client(async (body) => {
        await gate;
        return answer(body);
      });
      sendOnPageHide([], 'dev');
      let done = false;
      const withdrawing = withdrawFinish('c1', 3, 'Author/Book').then((w) => {
        done = true;
        return w;
      });
      await tick();
      expect(done).toBe(false);
      release();
      const taken = await withdrawing;
      expect(taken.unsent).toBe(false);
      expect(await outboxEvents('c1')).toEqual([]);
    });

    it('a finish the page sent as it went, with no answer, may be on the server', async () => {
      await appendEvents('c1', [finish('f')]);
      let fail: (e: Error) => void = () => {};
      client(() => new Promise((_r, reject) => (fail = reject)));
      sendOnPageHide([], 'dev');
      const withdrawing = withdrawFinish('c1', 3, 'Author/Book');
      fail(new TypeError('Failed to fetch'));
      const taken = await withdrawing;
      expect(taken.unsent).toBe(false);
      expect(await outboxEvents('c1')).toEqual([]);
    });

    // The keepalive's mark replaced the flush's: ended first (refused at once), it released
    // the finish while the flush's request still carried it, and once the page's stored
    // mark ran out (`PAGE_HIDE_MARK_MS`, before a slow request's timeout) the Undo took it
    // back from under that request, which could then land it after the edit.
    it("an Undo waits for a flush's request still out when the page's keepalive ends first", async () => {
      await appendEvents('c1', [finish('f')]);
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const c = client(async (body) => {
        if (c.syncListening.mock.calls.length > 1) throw new TypeError('Failed to fetch');
        await gate;
        return answer(body);
      });
      const flushing = flushOutbox('c1');
      while (c.syncListening.mock.calls.length === 0) await tick();
      sendOnPageHide([], 'dev');
      await tick();
      // Every stored `out` mark has run out by the Undo: only this tab's memory holds it.
      const later = Date.now() + 60_000;
      const now = jest.spyOn(Date, 'now').mockReturnValue(later);
      try {
        let done = false;
        const withdrawing = withdrawFinish('c1', 3, 'Author/Book').then((w) => {
          done = true;
          return w;
        });
        await tick();
        expect(done).toBe(false);
        release();
        const [, taken] = await Promise.all([flushing, withdrawing]);
        // Answered by the flush's request: the server has it, so the Undo takes its edit.
        expect(taken.unsent).toBe(false);
        expect(await outboxEvents('c1')).toEqual([]);
      } finally {
        now.mockRestore();
      }
    });
  });

  it('a 404/405 from anything but the rolled-back server keeps the outbox', async () => {
    await appendEvents('c1', [listen('a')]);
    // Another host at the address (its `/server` is no AudioSilo answer), or the server
    // itself still saying it takes listening events.
    for (const serverInfo of [
      async () => {
        throw new ApiError(404, 'not found');
      },
      async () => ({ capabilities: { listening_sync: true } }),
    ]) {
      const c = client(async () => {
        throw new ApiError(404, 'not found');
      }, serverInfo);
      await flushOutbox('c1');
      expect(c.serverInfo).toHaveBeenCalled();
      expect(c.saveProgress).not.toHaveBeenCalled();
      expect(await outboxEvents('c1')).toHaveLength(1);
      expect(usesListeningSync('c1')).toBe(true);
    }
  });

  it('a 404/405 (server rolled back) turns the outbox into one legacy save per book', async () => {
    const finish = {
      id: 'f',
      kind: 'finish',
      library_id: 3,
      path: 'Author/Book',
      at: '2026-10-25T08:00:00.000Z',
    } as ListeningEvent;
    await appendEvents('c1', [listen('a'), finish]);
    const c = client(async () => {
      throw new ApiError(404, 'not found');
    });
    expect(usesListeningSync('c1')).toBe(true);
    await flushOutbox('c1');
    expect(await outboxEvents('c1')).toEqual([]);
    expect(c.saveProgress).toHaveBeenCalledTimes(1);
    expect(c.saveProgress).toHaveBeenCalledWith(
      3,
      'Author/Book',
      expect.objectContaining({
        position: 61200,
        finished: true,
        updated_at: '2026-10-25T08:00:00.000Z',
      }),
    );
    // From now on this connection saves by PUT, and the answer that said so is the
    // connection's `/server` (in the cache and kept for the next launch).
    expect(usesListeningSync('c1')).toBe(false);
    expect(keepServerAnswer).toHaveBeenCalledWith('c1', { capabilities: {} }, 'https://server');
  });

  it("a rolled-back Mark as finished (no listen) is PUT at the book's end with its length", async () => {
    // The finish wrote this device's mirror (finishedSave) as it was queued.
    await writeMirror({
      connectionId: 'c1',
      libraryId: 3,
      path: 'Author/Book',
      position: 61200,
      duration: 61200,
      finished: true,
      playback_speed: 1.5,
      device_id: 'dev-1',
      updated_at: '2026-10-25T08:00:00.000Z',
    });
    await appendEvents('c1', [
      {
        id: 'f',
        kind: 'finish',
        library_id: 3,
        path: 'Author/Book',
        at: '2026-10-25T08:00:00.000Z',
      } as ListeningEvent,
    ]);
    const c = client(async () => {
      throw new ApiError(404, 'not found');
    });
    await flushOutbox('c1');
    expect(c.saveProgress).toHaveBeenCalledTimes(1);
    expect(c.saveProgress).toHaveBeenCalledWith(
      3,
      'Author/Book',
      expect.objectContaining({
        position: 61200,
        duration: 61200,
        finished: true,
        playback_speed: 1.5,
        updated_at: '2026-10-25T08:00:00.000Z',
      }),
    );
    expect(await outboxEvents('c1')).toEqual([]);
  });

  it('transfers a held rollback save to the legacy queue and sends it once the guard passes', async () => {
    await appendEvents('c1', [listen('a')]);
    const c = client(async () => {
      throw new ApiError(404, 'not found');
    });
    c.getProgress.mockResolvedValue({
      library_id: 3,
      path: 'Author/Book',
      position: 20000,
      duration: 61200,
      finished: false,
      version: 7,
      device_id: 'other-device',
      updated_at: '2026-10-25T09:00:00.000Z',
    });
    await flushOutbox('c1');
    expect(c.getProgress).toHaveBeenCalledWith(3, 'Author/Book');
    expect(c.saveProgress).not.toHaveBeenCalled();
    expect(await outboxEvents('c1')).toEqual([]);
    expect((await pendingSaves('c1')).saves).toBe(1);

    c.getProgress.mockResolvedValue(null);
    await flushConnection('c1');
    expect(c.saveProgress).toHaveBeenCalledWith(
      3,
      'Author/Book',
      expect.objectContaining({ position: 16800 }),
    );
    expect((await pendingSaves('c1')).saves).toBe(0);
  });

  it("a late rollback confirmation cannot transfer the next sign-in's events", async () => {
    await appendEvents('c1', [listen('old-sign-in')]);
    const confirming = Promise.withResolvers<void>();
    const confirmed = Promise.withResolvers<unknown>();
    const c = client(
      async () => {
        throw new ApiError(405, 'no route');
      },
      () => {
        confirming.resolve();
        return confirmed.promise;
      },
    );
    const sending = flushOutbox('c1');
    await confirming.promise;
    await Promise.all(purges.map((purge) => purge('c1')));
    await appendEvents('c1', [listen('new-sign-in')]);
    confirmed.resolve({ capabilities: {} });
    await sending;
    expect(await outboxEvents('c1')).toEqual([
      { connectionId: 'c1', event: listen('new-sign-in') },
    ]);
    expect(c.saveProgress).not.toHaveBeenCalled();
    expect(keepServerAnswer).not.toHaveBeenCalled();
    expect((await pendingSaves('c1')).saves).toBe(0);
  });

  it('retains the original rollback events when the held save could not be stored', async () => {
    await appendEvents('c1', [listen('a')]);
    const c = client(async () => {
      throw new ApiError(405, 'no route');
    });
    c.getProgress.mockResolvedValue({ device_id: 'other', position: 20000 });
    const setItem = jest.mocked(AsyncStorage.setItem);
    const write = setItem.getMockImplementation()!;
    setItem.mockImplementation(async (key, value) => {
      if (key === 'audiosilo.progressQueue') throw new Error('quota');
      return write(key, value);
    });
    try {
      await flushOutbox('c1');
      expect(c.saveProgress).not.toHaveBeenCalled();
      expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['a']);
      expect((await pendingSaves('c1')).saves).toBe(0);
    } finally {
      setItem.mockImplementation(write);
    }
  });

  it.each(['jump', 'moved_back', 'restart', 'stay'] as const)(
    'rolls a %s back to a PUT of the chosen place without checking the guard',
    async (start) => {
      await appendEvents('c1', [listen('move', { start, to_pos: 0 })]);
      const c = client(async () => {
        throw new ApiError(405, 'no route');
      });
      c.getProgress.mockResolvedValue({ device_id: 'other', position: 20000 });
      await flushOutbox('c1');
      expect(c.getProgress).not.toHaveBeenCalled();
      expect(c.saveProgress).toHaveBeenCalledWith(
        3,
        'Author/Book',
        expect.objectContaining({ position: 0, finished: false }),
      );
      expect(await outboxEvents('c1')).toEqual([]);
    },
  );

  it('unsentListens sends once more while reachable, else only counts', async () => {
    await appendEvents('c1', [listen('a')]);
    (reachability.isReachable as jest.Mock).mockReturnValue(false);
    const c = client(async (body) => answer(body));
    expect(await unsentListens('c1')).toBe(1);
    expect(c.syncListening).not.toHaveBeenCalled();
    (reachability.isReachable as jest.Mock).mockReturnValue(true);
    expect(await unsentListens('c1')).toBe(0);
  });

  // A sign-out's last chance: what a 429's wait held is tried once more, as the legacy
  // queue's last chance does, before the events are purged with the connection.
  it('unsentListens tries the events a 429 holds', async () => {
    await appendEvents('c1', [listen('a')]);
    const c = client(async (body) => answer(body));
    noteRateLimit('c1', new ApiError(429, 'slow down', undefined, 60));
    try {
      await flushOutbox('c1');
      expect(c.syncListening).not.toHaveBeenCalled();
      expect(await unsentListens('c1')).toBe(0);
      expect(c.syncListening).toHaveBeenCalledTimes(1);
    } finally {
      forgetRateLimit('c1');
    }
  });

  // A sign-out during a 429's wait still sends the playing span, and its stop's close.
  it('a sign-out during a 429 sends the playing span once, then the close of its stop', async () => {
    await appendEvents('c1', [listen('held')]);
    const c = client(async (body) => answer(body));
    noteRateLimit('c1', new ApiError(429, 'slow down', undefined, 60));
    const cuts: string[] = [];
    provideSpanCut((cid) => {
      cuts.push(cid);
      void closeSpan(span({ from: { pos: 100 }, to: { pos: 200 } }));
    });
    try {
      expect(await unsentListens('c1')).toBe(0);
      expect(cuts).toEqual(['c1']);
      expect(sent(c).map((b) => b.events.map((e) => e.kind === 'listen' && e.from_pos))).toEqual([
        [14400, 100],
      ]);
      // The sign-out's stop closes what played since the cut: an ordinary flush still waits
      // out the 429, the teardown's last send (`flushConnectionSaves`) does not.
      await closeSpan(span({ from: { pos: 200 }, to: { pos: 230 } }));
      await flushOutbox('c1');
      expect(c.syncListening).toHaveBeenCalledTimes(1);
      await flushOutbox('c1', { lastChance: true });
      expect(sent(c).map((b) => b.events.map((e) => e.kind === 'listen' && e.from_pos))).toEqual([
        [14400, 100],
        [200],
      ]);
      expect(await outboxEvents('c1')).toEqual([]);
      expect(rateLimited('c1')).toBe(true);
    } finally {
      provideSpanCut(null);
      forgetRateLimit('c1');
    }
  });

  // Two last sends overlapping on one connection: the first ending never takes the wait's
  // bypass from the second, begun as the first's flush ended.
  it("a last send begun as another ends still goes during a 429's wait", async () => {
    await appendEvents('c1', [listen('held')]);
    const c = client(async () => {
      throw new ApiError(429, 'slow down', undefined, 60);
    });
    noteRateLimit('c1', new ApiError(429, 'slow down', undefined, 60));
    try {
      let second: Promise<void> | undefined;
      let before = 0;
      const running = flushOutbox('c1');
      // Runs as the flush ends, before the first last send's own end.
      void running.then(() => {
        before = c.syncListening.mock.calls.length;
        second = flushOutbox('c1', { lastChance: true });
      });
      await flushOutbox('c1', { lastChance: true });
      await second;
      expect(before).toBeGreaterThan(0);
      // The second's own flush sent too, not held by the 429 its first answered.
      expect(c.syncListening).toHaveBeenCalledTimes(before + 1);
    } finally {
      forgetRateLimit('c1');
    }
  });

  // What the last send could not deliver is in the count the confirm names, the playing
  // span's listening too, not purged unseen.
  it('unsentListens counts the playing span when the last send fails', async () => {
    await appendEvents('c1', [listen('held')]);
    const c = client(async () => {
      throw new ApiError(429, 'slow down', undefined, 60);
    });
    noteRateLimit('c1', new ApiError(429, 'slow down', undefined, 60));
    provideSpanCut(() => void closeSpan(span({ from: { pos: 100 }, to: { pos: 200 } })));
    try {
      expect(await unsentListens('c1')).toBe(2);
      expect(c.syncListening).toHaveBeenCalledTimes(1);
      expect(sent(c)[0].events).toHaveLength(2);
      // Unreachable, nothing is tried, and a span cut then is counted too.
      (reachability.isReachable as jest.Mock).mockReturnValue(false);
      expect(await unsentListens('c1')).toBe(3);
      expect(c.syncListening).toHaveBeenCalledTimes(1);
    } finally {
      provideSpanCut(null);
      forgetRateLimit('c1');
    }
  });
});

describe('usesListeningSync', () => {
  it('follows the cached /server; unknown records events (the outbox), W2 F3', () => {
    mockCaps = { listening_sync: true };
    expect(usesListeningSync('c1')).toBe(true);
    mockCaps = { listening_sync: false };
    expect(usesListeningSync('c1')).toBe(false);
    mockCaps = {};
    expect(usesListeningSync('c1')).toBe(false);
    mockCaps = undefined; // unknown: events wait in the outbox (a 404 turns them into PUTs)
    expect(usesListeningSync('c1')).toBe(true);
  });
});

describe('usesListeningStay (row 9c-2)', () => {
  it('only a server that said listening_stay takes a stay; unknown is no', () => {
    mockCaps = { listening_sync: true, listening_stay: true };
    expect(usesListeningStay('c1')).toBe(true);
    mockCaps = { listening_sync: true };
    expect(usesListeningStay('c1')).toBe(false);
    mockCaps = undefined; // unknown: sync counts as on, a stay does not (it would be `invalid`)
    expect(usesListeningSync('c1')).toBe(true);
    expect(usesListeningStay('c1')).toBe(false);
  });
});

describe('a queued stay to a server without listening_stay (row 9c-2)', () => {
  const stay = (id = 's') => listen(id, { start: 'stay' } as Partial<ListeningEvent>);
  const starts = (body: ListeningSyncRequest) =>
    body.events.map((e) => (e.kind === 'listen' ? e.start : e.kind));

  it('goes as a jump once the flag is gone, and as a stay while it is there', async () => {
    await appendEvents('c1', [stay(), listen('a')]);
    let fail = true;
    const c = client(async (body) => {
      if (fail) throw new TypeError('Network request failed');
      return answer(body);
    });
    mockCaps = { listening_sync: true };
    await flushOutbox('c1');
    mockCaps = { listening_sync: true, listening_stay: true };
    fail = false;
    await flushOutbox('c1');
    expect(sent(c).map(starts)).toEqual([
      ['jump', 'resume'],
      ['stay', 'resume'],
    ]);
    // Same ids: the answer matched the stored events, which left the outbox.
    expect(sent(c)[0].events.map((e) => e.id)).toEqual(['s', 'a']);
    expect(await outboxEvents('c1')).toEqual([]);
  });

  it('the stored event keeps its stay; a batch sent one by one and the page going map it too', async () => {
    await appendEvents('c1', [stay(), listen('a')]);
    let calls = 0;
    const c = client(async (body) => {
      calls += 1;
      if (calls === 1) throw new ApiError(400, 'invalid request');
      return answer(body);
    });
    await flushOutbox('c1');
    expect(sent(c).map(starts)).toEqual([['jump', 'resume'], ['jump'], ['resume']]);

    await appendEvents('c1', [stay('s2')]);
    const waiting = await outboxEvents('c1');
    expect(waiting.map((e) => e.event.kind === 'listen' && e.event.start)).toEqual(['stay']);
    const h = client(() => new Promise(() => {}));
    sendOnPageHide([], 'dev');
    expect(sent(h).map(starts)).toEqual([['jump']]);
  });

  // fe#321: the cached flag was stale (the server rolled back to a build without it), so the
  // stay went as a stay and the old decoder refused it.
  it('a stay refused alone under a stale flag goes once more as a jump', async () => {
    mockCaps = { listening_sync: true, listening_stay: true };
    await appendEvents('c1', [listen('a'), stay()]);
    const c = client(async (body) => {
      if (body.events.some((e) => e.kind === 'listen' && e.start === 'stay')) {
        throw new ApiError(400, 'invalid request');
      }
      return answer(body);
    });
    await flushOutbox('c1');
    expect(sent(c).map(starts)).toEqual([['resume', 'stay'], ['resume'], ['stay'], ['jump']]);
    expect(sent(c)[3].events[0].id).toBe('s');
    expect(await outboxEvents('c1')).toEqual([]);
    expect((await syncStateOf('c1')).failed ?? []).toEqual([]);
    // The flag is asked again, so the next Stay goes as a jump from the start.
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['server', 'c1'] });
  });

  it('a stay alone refused as a jump too goes to the list as invalid', async () => {
    mockCaps = { listening_sync: true, listening_stay: true };
    await appendEvents('c1', [stay()]);
    const c = client(async () => {
      throw new ApiError(400, 'invalid request');
    });
    await flushOutbox('c1');
    expect(sent(c).map(starts)).toEqual([['stay'], ['jump']]);
    const state = await syncStateOf('c1');
    expect(state.failed?.map((f) => [f.event.id, f.reason])).toEqual([['s', 'invalid']]);
    // The list keeps the event as it was stored.
    expect(state.failed?.[0].event).toMatchObject({ start: 'stay' });
  });

  it('reports the held listen as sent even if the Stay capability changes before the answer', async () => {
    const told: string[][] = [];
    const stop = onSyncAnswer((_cid, _rows, held) => told.push([...held.values()]));
    try {
      await appendEvents('c1', [stay()]);
      client(async (body) => {
        mockCaps = { listening_sync: true, listening_stay: !mockCaps?.listening_stay };
        return answer(body, () => ({ status: 'diverged', kept: 'stored' }));
      });
      mockCaps = { listening_sync: true };
      await flushOutbox('c1');
      await appendEvents('c1', [stay('s2')]);
      mockCaps = { listening_sync: true, listening_stay: true };
      await flushOutbox('c1');
      expect(told).toEqual([['listen'], ['stay']]);
    } finally {
      stop();
    }
  });
});

// W2 F3: after an offline cold launch the query cache was empty, and the PUT path took over.
// The flag now comes from the connection's kept `/server` answer, seeded into the cache at
// launch (server-snapshots.test.ts: "the launch"); the outbox keeps no copy of its own.
describe("a connection's listening_sync across launches", () => {
  it('reads the cached /server alone: a seeded "no" is the PUT path, a seeded "yes" is events', () => {
    mockCaps = { listening_sync: false };
    expect(usesListeningSync('c1')).toBe(false);
    mockCaps = { listening_sync: true };
    expect(usesListeningSync('c1')).toBe(true);
  });

  it('keeps no flag of its own in the sync state', async () => {
    await appendEvents('c1', [listen('a')]);
    client(async (body) => answer(body));
    await flushOutbox('c1');
    await settleState();
    const state = JSON.parse((await AsyncStorage.getItem(SYNC)) ?? '{}') as Record<string, object>;
    expect(state.c1).not.toHaveProperty('listeningSync');
  });

  it('a sync answer from a server whose kept /server says no sets the flag', async () => {
    // An answer from before the server was updated: it took the events, so it has the
    // route, and the next listening goes by sync without waiting on a /server read (fe#270).
    mockCaps = { listening_sync: false };
    await appendEvents('c1', [listen('a')]);
    client(async (body) => answer(body));
    await flushOutbox('c1');
    expect(keepServerFlag).toHaveBeenCalledWith('c1', 'listening_sync');
  });

  it('a sync answer after a rollback this launch takes the sync route again', async () => {
    // Rolled back (the server had no route then), and a later send (another tab's events,
    // the server since updated) is taken: the next listening goes by sync.
    await appendEvents('c1', [listen('old')]);
    client(async () => {
      throw new ApiError(404, 'not found');
    });
    await flushOutbox('c1');
    mockCaps = { listening_sync: false };
    expect(usesListeningSync('c1')).toBe(false);
    await appendEvents('c1', [listen('new')]);
    client(async (body) => answer(body));
    await flushOutbox('c1');
    expect(keepServerFlag).toHaveBeenCalledWith('c1', 'listening_sync');
    mockCaps = { listening_sync: true };
    expect(usesListeningSync('c1')).toBe(true);
  });

  it('an event the server takes alone after a rollback takes the sync route again too', async () => {
    // The batch is refused as a whole (a 400), then each event is taken alone: that proves
    // the route as a taken batch does.
    await appendEvents('c1', [listen('old')]);
    client(async () => {
      throw new ApiError(404, 'not found');
    });
    await flushOutbox('c1');
    mockCaps = { listening_sync: false };
    expect(usesListeningSync('c1')).toBe(false);
    await appendEvents('c1', [listen('one'), listen('two')]);
    client(async (body) => {
      if (body.events.length > 1) throw new ApiError(400, 'invalid request');
      return answer(body);
    });
    await flushOutbox('c1');
    expect(keepServerFlag).toHaveBeenCalledWith('c1', 'listening_sync');
    mockCaps = { listening_sync: true };
    expect(usesListeningSync('c1')).toBe(true);
  });

  it('a sync answer changes no flag when the cached /server agrees or is unknown', async () => {
    for (const caps of [{ listening_sync: true }, undefined]) {
      mockCaps = caps;
      await appendEvents('c1', [listen(`a${caps ? 1 : 2}`)]);
      client(async (body) => answer(body));
      await flushOutbox('c1');
    }
    expect(keepServerFlag).not.toHaveBeenCalled();
  });

  it("a confirmed rollback keeps the server's own answer; an unconfirmed one keeps nothing", async () => {
    await appendEvents('c1', [listen('b')]);
    client(
      async () => {
        throw new ApiError(404, 'not found');
      },
      async () => ({ capabilities: { listening_sync: true } }),
    );
    await flushOutbox('c1');
    expect(keepServerAnswer).not.toHaveBeenCalled();
    resetOutboxForTests();
    const info = { capabilities: { queue: true } };
    client(
      async () => {
        throw new ApiError(404, 'not found');
      },
      async () => info,
    );
    await flushOutbox('c1');
    expect(keepServerAnswer).toHaveBeenCalledWith('c1', info, 'https://server');
  });

  it('a 404 from a server that was reset rolls nothing back (fe#270)', async () => {
    // Another server_id at the address: keepServerAnswer flags the reset and keeps nothing.
    jest.mocked(keepServerAnswer).mockReturnValueOnce(false);
    await appendEvents('c1', [listen('c')]);
    const c = client(
      async () => {
        throw new ApiError(404, 'not found');
      },
      async () => ({ capabilities: {} }),
    );
    await flushOutbox('c1');
    expect(keepServerAnswer).toHaveBeenCalled();
    expect(c.saveProgress).not.toHaveBeenCalled();
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['c']);
    expect(usesListeningSync('c1')).toBe(true);
  });

  it('events recorded while the flag is unknown wait in the outbox and go by sync', async () => {
    mockCaps = undefined;
    expect(usesListeningSync('c1')).toBe(true);
    await appendEvents('c1', [listen('offline')]);
    const c = client(async (body) => answer(body));
    await flushOutbox('c1');
    expect(sent(c).flatMap((b) => b.events.map((e) => e.id))).toEqual(['offline']);
  });
});

/** Let the sync state's queued writes land. */
async function settleState() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

describe('legacySaveOf', () => {
  const saveOf = (events: ListeningEvent[]) =>
    legacySaveOf(
      events.map((event) => ({ connectionId: 'c1', event })),
      'dev',
    );

  it('takes the newest listen end over an older finish', () => {
    const later = listen('b', { to_pos: 20000, ended_at: '2026-10-25T09:00:00.000Z' });
    const finish: ListeningEvent = {
      id: 'f',
      kind: 'finish',
      library_id: 3,
      path: 'Author/Book',
      at: '2026-10-25T08:30:00.000Z',
    };
    expect(saveOf([later, finish, listen('a')])).toEqual({
      connectionId: 'c1',
      libraryId: 3,
      path: 'Author/Book',
      position: 20000,
      duration: 61200,
      finished: false,
      playback_speed: 1.2,
      device_id: 'dev',
      updated_at: '2026-10-25T09:00:00.000Z',
      guard: true,
    });
  });

  it('guards a continuation according to the most recent play or move, even if an older span was appended last', () => {
    const move = listen('move', { start: 'jump' });
    const resume = listen('resume', { start: 'resume', ended_at: '2026-10-25T08:00:00.000Z' });
    const cut = listen('cut', {
      start: 'continue',
      from_pos: 16800,
      from_file: 'Author/Book/05.mp3',
      ended_at: '2026-10-25T09:00:00.000Z',
      to_pos: 16805,
    });
    expect(saveOf([cut, move])).toMatchObject({ position: 16805 });
    expect(saveOf([cut, move])).not.toHaveProperty('guard');
    expect(saveOf([resume, cut, move])).toMatchObject({ position: 16805, guard: true });
    expect(saveOf([cut])).toMatchObject({ position: 16805, guard: true });
    const unrelated = listen('other', { start: 'continue', ended_at: '2026-10-25T10:00:00.000Z' });
    expect(saveOf([move, unrelated])).toMatchObject({ guard: true });
  });
});

describe('keptMine (the ack rule)', () => {
  const row = { library_id: 3, path: 'Author/Book', device_id: 'me' };
  const events = [listen('a')];
  const results = (r: Partial<ListeningSyncResult>) =>
    new Map([['a', { id: 'a', status: 'applied', ...r } as ListeningSyncResult]]);

  it("acknowledges the row only when it is this device's and kept this device's event", () => {
    expect(keptMine(row, 'me', events, results({ status: 'applied' }))).toBe(true);
    expect(keptMine(row, 'me', events, results({ status: 'diverged', kept: 'event' }))).toBe(true);
    expect(keptMine(row, 'me', events, results({ status: 'diverged', kept: 'stored' }))).toBe(
      false,
    );
    expect(keptMine(row, 'me', events, results({ status: 'not_applied' }))).toBe(false);
    expect(keptMine({ ...row, device_id: 'other' }, 'me', events, results({}))).toBe(false);
    expect(keptMine({ ...row, path: 'Else' }, 'me', events, results({}))).toBe(false);
  });
});

// Stay wins (row 9c-2): a `stay` the server kept the stored row over (another device's Stay
// holds it) is named, so the player offers the kept place at once.
describe('heldListens', () => {
  it('names the held books once, with precedence for a Stay in the batch', () => {
    const sent = [
      listen('a', { start: 'stay' }),
      listen('b', { start: 'jump' }),
      listen('c', { path: 'Else', start: 'stay' }),
      listen('d', { path: 'Else', start: 'stay' }),
      listen('e', { path: 'Third', start: 'continue' }),
      listen('f', { path: 'Older', start: 'resume' }),
    ];
    const results = new Map<string, ListeningSyncResult>([
      ['a', { id: 'a', status: 'diverged', kept: 'stored' }],
      ['b', { id: 'b', status: 'diverged', kept: 'stored' }],
      ['c', { id: 'c', status: 'diverged', kept: 'event' }],
      ['d', { id: 'd', status: 'applied' }],
      ['e', { id: 'e', status: 'not_applied', reason: 'resume_behind' }],
      ['f', { id: 'f', status: 'not_applied', reason: 'older' }],
    ]);
    expect([...heldListens('c1', sent, results)]).toEqual([
      ['c1:3:Author/Book', 'stay'],
      ['c1:3:Third', 'listen'],
    ]);
  });
});

describe('fitKeepalive', () => {
  it('takes the oldest events that fit in the keepalive limit', () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({
      connectionId: 'c1',
      event: listen(`e${i}`),
    }));
    const one = JSON.stringify(entries[0].event).length + 1;
    expect(fitKeepalive(entries, 200 + one * 3)).toHaveLength(3);
    expect(fitKeepalive(entries)).toHaveLength(10);
  });
});

describe('a place that is not a number', () => {
  it('is never enqueued', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(eventIsFinite(listen('a'))).toBe(true);
    expect(eventIsFinite(listen('b', { to_pos: Number.NaN } as Partial<ListeningEvent>))).toBe(
      false,
    );
    expect(eventIsFinite(listen('c', { from_file_pos: Infinity } as Partial<ListeningEvent>))).toBe(
      false,
    );
    await appendEvents('c1', [
      listen('a'),
      listen('b', { to_pos: Number.NaN } as Partial<ListeningEvent>),
    ]);
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['a']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a stored open span without a place is not recovered', async () => {
    // JSON keeps NaN as null.
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify(span({ to: { pos: Number.NaN } })));
    resetOutboxForTests();
    await recoverOpenSpan();
    expect(await outboxEvents('c1')).toEqual([]);
  });
});

describe('several web tabs share the outbox', () => {
  // Node has Web Locks of its own (a getter on the prototype): shadow it to see the lock taken.
  const nav = globalThis.navigator as { locks?: unknown };
  let held: string[] = [];
  beforeEach(() => {
    held = [];
    Object.defineProperty(nav, 'locks', {
      configurable: true,
      value: {
        request: async (name: string, job: () => Promise<unknown>) => {
          held.push(name);
          return job();
        },
      },
    });
  });
  afterEach(() => {
    delete nav.locks;
  });

  it("re-reads the stored outbox under the shared lock, so another tab's events stay", async () => {
    await appendEvents('c1', [listen('mine')]);
    // Another tab adds an event to storage after this tab read it.
    const stored = JSON.parse((await AsyncStorage.getItem(OUTBOX))!) as unknown[];
    await AsyncStorage.setItem(
      OUTBOX,
      JSON.stringify([...stored, { connectionId: 'c1', event: listen('theirs') }]),
    );
    await appendEvents('c1', [listen('mine-2')]);
    const ids = (
      JSON.parse((await AsyncStorage.getItem(OUTBOX))!) as { event: { id: string } }[]
    ).map((e) => e.event.id);
    expect(ids).toEqual(['mine', 'theirs', 'mine-2']);
    expect(held.every((n) => n === OUTBOX)).toBe(true);
    expect(held.length).toBeGreaterThan(0);
  });

  it("another tab's send (removal) is not written back", async () => {
    await appendEvents('c1', [listen('a'), listen('b')]);
    // Another tab sent 'a' and wrote the outbox without it.
    await AsyncStorage.setItem(
      OUTBOX,
      JSON.stringify([{ connectionId: 'c1', event: listen('b') }]),
    );
    await appendEvents('c1', [listen('c')]);
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['b', 'c']);
  });

  it('keeps an event storage could not take, though the next read is from storage', async () => {
    await appendEvents('c1', [listen('a')]);
    // One write fails (a full storage); `Once` puts the mock back as it was.
    jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('quota'));
    await appendEvents('c1', [listen('b')]);
    await appendEvents('c1', [listen('c')]);
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['a', 'b', 'c']);
    const ids = (
      JSON.parse((await AsyncStorage.getItem(OUTBOX))!) as { event: { id: string } }[]
    ).map((e) => e.event.id);
    expect(ids).toEqual(['a', 'b', 'c']);
  });

  it("follows another tab's change through the storage event", async () => {
    await appendEvents('c1', [listen('a')]);
    refreshOutboxFrom(JSON.stringify([]));
    expect(await outboxEvents('c1')).toEqual([]);
    refreshOutboxFrom(JSON.stringify([{ connectionId: 'c1', event: listen('x') }]));
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['x']);
    // Garbage leaves the copy as it was.
    refreshOutboxFrom('{not json');
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['x']);
  });
});

// fe#208 and W2 F1.
describe('a span is one event, however often it is closed', () => {
  it('takes the id it was given when it opened', () => {
    expect(spanToEvent(span({ id: 'span-1' })).id).toBe('span-1');
  });

  it('a span recovered after its close was written goes once (a kill before the clear)', async () => {
    const s = span({ id: 'span-2' });
    await closeSpan(s);
    // The stored copy was not cleared (a kill between the outbox write and the clear).
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify(s));
    resetOutboxForTests();
    await recoverOpenSpan();
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['span-2']);
  });
});

describe('a span whose timers stood still', () => {
  it('never claims more than MAX_EVENT_SPAN_MS of wall clock (the server refuses 24 h)', () => {
    const long = span({
      startedAt: '2026-10-20T07:00:00.000Z',
      endedAt: '2026-10-22T07:00:00.000Z',
      from: { pos: 100 },
      to: { pos: 1300 },
      speed: 1.5,
    });
    const event = spanToEvent(long);
    expect(event.ended_at).toBe('2026-10-22T07:00:00.000Z');
    // 1200 s of audio at 1.5x took 800 s to play.
    expect(Date.parse(event.ended_at) - Date.parse(event.started_at)).toBe(800_000);
    // One that covered more than the bound keeps the bound.
    const most = spanToEvent({ ...long, to: { pos: 400_000 }, speed: 1 });
    expect(Date.parse(most.ended_at) - Date.parse(most.started_at)).toBe(MAX_EVENT_SPAN_MS);
    // An ordinary span is untouched.
    expect(spanToEvent(span()).started_at).toBe(span().startedAt);
  });
});

describe('giving up', () => {
  it("gives up at the server's own bound, the 90 days the list says (fe#211)", () => {
    expect(GIVE_UP_AGE_MS).toBe(90 * 24 * 60 * 60_000);
  });

  it(`moves an event older than ${GIVE_UP_AGE_MS / 86_400_000} days to the list unsent (too_old)`, async () => {
    const old = new Date(Date.now() - GIVE_UP_AGE_MS - 60_000).toISOString();
    await appendEvents('c1', [
      listen('old', { started_at: old, ended_at: old } as Partial<ListeningEvent>),
      { id: 'old-finish', kind: 'finish', library_id: 3, path: 'Author/Book', at: old },
      listen('new'),
    ]);
    const c = client(async (body) => answer(body));
    await flushOutbox('c1');
    expect(sent(c).flatMap((b) => b.events.map((e) => e.id))).toEqual(['new']);
    expect((await syncStateOf('c1')).failed?.map((f) => [f.event.id, f.reason])).toEqual([
      ['old', 'too_old'],
      ['old-finish', 'too_old'],
    ]);
    expect(await outboxEvents('c1')).toEqual([]);
  });

  it('a single event the server still finds too big goes to the list as too_large', async () => {
    await appendEvents('c1', [listen('big')]);
    client(async () => {
      throw new ApiError(413, 'request body too large');
    });
    await flushOutbox('c1');
    expect((await syncStateOf('c1')).failed?.map((f) => [f.event.id, f.reason])).toEqual([
      ['big', 'too_large'],
    ]);
  });
});

describe('the server clock', () => {
  it('clockSkewOf measures from the middle of the request', () => {
    const sentAt = Date.parse('2026-10-25T07:41:00.000Z');
    expect(clockSkewOf('2026-10-25T07:41:21.000Z', sentAt, sentAt + 2_000)).toBe(20_000);
    expect(clockSkewOf('not a time', sentAt, sentAt)).toBeUndefined();
    expect(clockSkewOf(undefined, sentAt, sentAt)).toBeUndefined();
  });

  it("keeps each sync answer's measurement in the sync state", async () => {
    await appendEvents('c1', [listen('a')]);
    client(async (body) => ({
      ...answer(body),
      server_time: new Date(Date.now() + 30_000).toISOString(),
    }));
    await flushOutbox('c1');
    const stored = JSON.parse((await AsyncStorage.getItem(SYNC))!) as {
      c1: { clockSkewMs: number };
    };
    expect(stored.c1.clockSkewMs).toBeGreaterThan(29_000);
    expect(stored.c1.clockSkewMs).toBeLessThan(31_000);
  });
});

describe('the stored clock skew has one reader (fe#211)', () => {
  it("is the outbox's: progress-sync's merges read the sync state through it", async () => {
    await AsyncStorage.setItem(SYNC, JSON.stringify({ c9: { clockSkewMs: 12_345 }, c8: {} }));
    const { skews } = await readLocalPlaces();
    expect(skews?.c9).toBe(12_345);
    expect(skews).not.toHaveProperty('c8');
  });
});

describe('the waiting count', () => {
  it('counts listens, not finish or unfinish', async () => {
    await appendEvents('c1', [
      listen('a'),
      { id: 'f', kind: 'finish', library_id: 3, path: 'Author/Book', at: span().endedAt },
      { id: 'u', kind: 'unfinish', library_id: 3, path: 'Author/Book', at: span().endedAt },
    ]);
    expect(await pendingSaves('c1')).toEqual({ saves: 0, listens: 1, events: 3 });
  });

  it('the removal warnings count a finish waiting alone: removal would drop it', async () => {
    (reachability.isReachable as jest.Mock).mockReturnValue(false);
    await appendEvents('c1', [
      { id: 'f', kind: 'finish', library_id: 3, path: 'Author/Book', at: span().endedAt },
    ]);
    expect(await unsentListens('c1')).toBe(1);
  });
});

describe('open spans of several web tabs', () => {
  const os = Platform.OS;
  beforeEach(() => {
    Platform.OS = 'web';
  });
  afterEach(() => {
    Platform.OS = os;
  });

  const stored = async () => JSON.parse((await AsyncStorage.getItem(OPEN_SPAN))!) as OpenSpan[];

  it("leaves another tab's live span alone at launch, and closes one left behind", async () => {
    const live = { ...span({ id: 'live' }), owner: 'tab-a', keptAt: Date.now() };
    const left = { ...span({ id: 'left' }), owner: 'tab-b', keptAt: Date.now() - LIVE_SPAN_MS - 1 };
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify([live, left]));
    await recoverOpenSpan();
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['left']);
    expect((await stored()).map((s) => s.id)).toEqual(['live']);
  });

  it("stores and clears this tab's span beside another tab's", async () => {
    const theirs = { ...span({ id: 'theirs' }), owner: 'tab-a', keptAt: Date.now() };
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify([theirs]));
    await storeOpenSpan(span({ id: 'mine' }));
    expect((await stored()).map((s) => s.id)).toEqual(['theirs', 'mine']);
    await closeSpan(span({ id: 'mine' }));
    expect((await stored()).map((s) => s.id)).toEqual(['theirs']);
    // Its listen counts as waiting only offline, the other tab's too.
    (reachability.isReachable as jest.Mock).mockReturnValue(false);
    expect((await pendingSaves('c1')).listens).toBe(2);
  });

  it('closes a span kept further ahead than a live one (the clock set back since)', async () => {
    // Well past the limit: real timers run on, so exactly LIVE_SPAN_MS is live after 1 ms.
    const keptAt = Date.now() + LIVE_SPAN_MS + 60_000;
    const ahead = { ...span({ id: 'ahead' }), owner: 'tab-a', keptAt };
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify([ahead]));
    const changed = jest.fn();
    const off = onOutboxChange(changed);
    await recoverOpenSpan();
    off();
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['ahead']);
    expect(await storedOpenSpan()).toBeNull();
    expect(changed).toHaveBeenCalled();
  });

  it('leaves the span of a tab on an older build alone while it keeps it (every 15 s)', async () => {
    const old = span({ endedAt: new Date(Date.now() - 20_000).toISOString() });
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify(old));
    await recoverOpenSpan();
    expect(await outboxEvents('c1')).toEqual([]);
    expect(await storedOpenSpan()).toEqual(old);
  });

  it('a span left by another tab is sent before a removal warning counts: removal drops it', async () => {
    await recoverOpenSpan();
    // That tab closed after this one's recovery, before its own close landed.
    const left = { ...span({ id: 'left' }), owner: 'tab-b', keptAt: Date.now() - LIVE_SPAN_MS };
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify([left]));
    const c = client(async (body) => answer(body));
    expect(await unsentListens('c1')).toBe(0);
    expect(sent(c).flatMap((b) => b.events.map((e) => e.id))).toEqual(['left']);
  });

  it('a span whose last copy another tab took plays on under a new id from that copy', async () => {
    await recoverOpenSpan();
    const playing = span({ id: 'mine' });
    expect(await storeOpenSpan(playing)).toBeNull();
    // This tab's keeps stood still (the computer slept): another tab sent its copy.
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify([]));
    const later = { ...playing, to: { pos: 17000 }, endedAt: '2026-10-25T07:40:00.000Z' };
    const kept = await storeOpenSpan(later);
    expect(kept).toMatchObject({
      from: playing.to,
      to: later.to,
      startedAt: playing.endedAt,
      start: 'continue',
    });
    expect(kept?.id).not.toBe('mine');
    expect(await storedOpenSpan()).toEqual(kept);
    // A close still under the old id (queued before the keep) goes as the new span.
    await closeSpan({ ...later, endedAt: '2026-10-25T07:41:00.000Z' });
    expect((await outboxEvents('c1')).map((e) => e.event)).toEqual([
      expect.objectContaining({
        id: kept?.id,
        from_pos: 16800,
        to_pos: 17000,
        started_at: playing.endedAt,
        start: 'continue',
      }),
    ]);
  });

  it('a close finds its last copy taken: what played since goes as its own event', async () => {
    await recoverOpenSpan();
    const playing = span({ id: 'mine' });
    await storeOpenSpan(playing);
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify([]));
    await closeSpan({ ...playing, to: { pos: 17000 }, endedAt: '2026-10-25T07:40:00.000Z' });
    const [event] = (await outboxEvents('c1')).map((e) => e.event);
    expect(event).toMatchObject({ from_pos: 16800, to_pos: 17000, start: 'continue' });
    expect(event.id).not.toBe('mine');
  });

  // fe#258: the finish waited in the store's memory for its span's close to land, where a
  // kill or the page going lost it (the server unfinished, this device finished).
  it('an event appended in turn lands behind a close queued before it, on its base then', async () => {
    await recoverOpenSpan();
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    // The close waits its turn behind the base read of the span before it.
    const order: string[] = [];
    const closing = closeSpan(span({ id: 'close' })).then(() => order.push('close'));
    const finishing = appendInTurn(
      'c1',
      [{ id: 'fin', kind: 'finish', library_id: 3, path: 'Author/Book', at: 'x' }],
      async () => {
        await held;
        return 57;
      },
    ).then(() => order.push('finish'));
    release();
    await Promise.all([closing, finishing]);
    expect(order).toEqual(['close', 'finish']);
    const events = (await outboxEvents('c1')).map((e) => e.event);
    expect(events.map((e) => e.id)).toEqual(['close', 'fin']);
    expect(events[1]).toMatchObject({ base_version: 57 });
  });

  // A Mark as finished, then Play at once: the unfinish of the restart came in by a plain
  // append, overtook the finish still waiting behind its close, and the book ended finished.
  it('an unfinish appended in turn lands behind a finish still waiting its turn', async () => {
    await recoverOpenSpan();
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const closing = closeSpan(span({ id: 'close' }));
    const finishing = appendInTurn(
      'c1',
      [{ id: 'fin', kind: 'finish', library_id: 3, path: 'Author/Book', at: 'x' }],
      async () => {
        await held;
        return 57;
      },
    );
    const unfinishing = appendInTurn('c1', [
      { id: 'unfin', kind: 'unfinish', library_id: 3, path: 'Author/Book', at: 'y' },
    ]);
    release();
    await Promise.all([closing, finishing, unfinishing]);
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['close', 'fin', 'unfin']);
  });

  it('the page going carries a finish still waiting behind its close', async () => {
    await recoverOpenSpan();
    const c = client(async (body) => answer(body));
    const closing = closeSpan(span({ id: 'queued' }));
    const finishing = appendInTurn('c1', [
      { id: 'fin', kind: 'finish', library_id: 3, path: 'Author/Book', at: 'x' },
    ]);
    sendOnPageHide([], 'dev');
    expect(sent(c).map((b) => b.events.map((e) => e.id))).toEqual([['queued', 'fin']]);
    await Promise.all([closing, finishing]);
  });

  // A move made while paused with no span open had no closed span to take a base from: its
  // copy waiting went with base 0, which the server reads as a place this device never saw
  // (the further place kept over a move back or a Stay), and the copy appended after, the
  // same id, was a `duplicate`.
  it('the page going carries a waiting move on the base read at the call, never 0', async () => {
    await recoverOpenSpan();
    const c = client(async (body) => answer(body));
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    // Something ahead holds the turn.
    const ahead = appendInTurn(
      'c1',
      [{ id: 'ahead', kind: 'unfinish', library_id: 3, path: 'Author/Book', at: 'x' }],
      () => held.then(() => undefined),
    );
    const move = spanToEvent({ ...span({ id: 'move', start: 'moved_back' }), baseVersion: 0 });
    const moving = appendInTurn('c1', [move], async () => 41);
    try {
      // The base read lands before the page can go (the web's storage answers in the same
      // turn).
      for (let i = 0; i < 5; i++) await Promise.resolve();
      sendOnPageHide([], 'dev');
      const events = sent(c)[0].events;
      expect(events.map((e) => e.id)).toEqual(['ahead', 'move']);
      expect(events[1]).toMatchObject({ base_version: 41 });
    } finally {
      release();
      await Promise.all([ahead, moving]);
    }
    expect((await outboxEvents('c1')).at(-1)?.event).toMatchObject({
      id: 'move',
      base_version: 41,
    });
  });

  it('a waiting copy made on a later base than the one read keeps its own', async () => {
    await recoverOpenSpan();
    const c = client(async (body) => answer(body));
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const ahead = appendInTurn(
      'c1',
      [{ id: 'ahead', kind: 'unfinish', library_id: 3, path: 'Author/Book', at: 'x' }],
      () => held.then(() => undefined),
    );
    const move = spanToEvent({ ...span({ id: 'move', start: 'jump' }), baseVersion: 41 });
    // A mirror that could not be read gives 0.
    const moving = appendInTurn('c1', [move], async () => 0);
    try {
      for (let i = 0; i < 5; i++) await Promise.resolve();
      sendOnPageHide([], 'dev');
      expect(sent(c)[0].events[1]).toMatchObject({ id: 'move', base_version: 41 });
    } finally {
      release();
      await Promise.all([ahead, moving]);
    }
  });

  it('the page going sends the closes still queued behind the lock too', async () => {
    await recoverOpenSpan();
    const c = client(async (body) => answer(body));
    const closing = closeSpan(span({ id: 'queued' }));
    sendOnPageHide([], 'dev');
    expect(sent(c).map((b) => b.events.map((e) => e.id))).toEqual([['queued']]);
    expect(c.syncListening.mock.calls[0][1]).toEqual({ keepalive: true });
    await closing;
  });

  it('a span stored before W2 (one bare span, no owner) is recovered', async () => {
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify(span({ id: 'legacy' })));
    await recoverOpenSpan();
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['legacy']);
  });

  it("the app recovers every span it finds: they are a previous launch's", async () => {
    Platform.OS = os;
    const fresh = { ...span({ id: 'previous' }), owner: 'launch-1', keptAt: Date.now() };
    await AsyncStorage.setItem(OPEN_SPAN, JSON.stringify([fresh]));
    await recoverOpenSpan();
    expect((await outboxEvents('c1')).map((e) => e.event.id)).toEqual(['previous']);
  });
});

describe('a plain-http web player (no Web Locks)', () => {
  const nav = globalThis.navigator as { locks?: unknown };
  const os = Platform.OS;
  const g = globalThis as { localStorage?: unknown };
  const had = Object.getOwnPropertyDescriptor(g, 'localStorage');
  let leases: Map<string, string>;
  beforeEach(() => {
    Platform.OS = 'web';
    Object.defineProperty(nav, 'locks', { configurable: true, value: undefined });
    leases = new Map();
    const setItem = jest.fn((k: string, v: string) => void leases.set(k, v));
    Object.defineProperty(g, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => leases.get(k) ?? null,
        setItem,
        removeItem: (k: string) => void leases.delete(k),
      },
    });
  });
  afterEach(() => {
    Platform.OS = os;
    delete nav.locks;
    if (had) Object.defineProperty(g, 'localStorage', had);
    else delete g.localStorage;
  });

  it("takes a lease and re-reads the stored outbox, so another tab's event stays", async () => {
    await appendEvents('c1', [listen('mine')]);
    const before = JSON.parse((await AsyncStorage.getItem(OUTBOX))!) as unknown[];
    await AsyncStorage.setItem(
      OUTBOX,
      JSON.stringify([...before, { connectionId: 'c1', event: listen('theirs') }]),
    );
    await appendEvents('c1', [listen('mine-2')]);
    const ids = (
      JSON.parse((await AsyncStorage.getItem(OUTBOX))!) as { event: { id: string } }[]
    ).map((e) => e.event.id);
    expect(ids).toEqual(['mine', 'theirs', 'mine-2']);
    const storage = g.localStorage as { setItem: jest.Mock };
    expect(storage.setItem).toHaveBeenCalledWith(
      `audiosilo-lock:${OUTBOX}`,
      expect.stringContaining('token'),
    );
    // Released when done.
    expect(leases.has(`audiosilo-lock:${OUTBOX}`)).toBe(false);
  });

  // A finish waiting its turn is in no stored outbox yet: it is not one another tab took
  // back.
  it('the page going carries a finish still waiting its turn', async () => {
    await appendEvents('c1', [listen('a')]);
    await recoverOpenSpan();
    const c = client(async (body) => answer(body));
    const closing = closeSpan(span({ id: 'queued' }));
    const finishing = appendInTurn('c1', [
      { id: 'fin', kind: 'finish', library_id: 3, path: 'Author/Book', at: 'x' },
    ]);
    sendOnPageHide([], 'dev');
    expect(sent(c).map((b) => b.events.map((e) => e.id))).toEqual([['a', 'queued', 'fin']]);
    await Promise.all([closing, finishing]);
  });

  it('the sync state takes its lease too', async () => {
    await discardFailed('c1', 'x');
    const storage = g.localStorage as { setItem: jest.Mock };
    expect(storage.setItem).toHaveBeenCalledWith(`audiosilo-lock:${SYNC}`, expect.any(String));
  });
});

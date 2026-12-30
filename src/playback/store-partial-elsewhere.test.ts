import { Platform } from 'react-native';

import type { ListeningSpanEvent, Progress } from '@/api/types';

// Another device's further place in a book played on past its partial download (fe#750): the real
// store, saves, outbox and reconcile over Android's engine as it reports and a server that resolves
// each listen as the real one does.

const mockEngine: { now: import('@/testing/android-engine').AndroidEngine | null } = { now: null };
jest.mock('../../modules/audiosilo-player', () => ({
  __esModule: true,
  get default() {
    return mockEngine.now!.module;
  },
}));
jest.mock('./service', () => jest.requireActual('./service.native'));
jest.mock('@/api/provider', () => {
  const { QueryClient } = jest.requireActual('@tanstack/react-query');
  return { queryClient: new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } }) };
});
jest.mock('@/lib/network', () => ({ canAutoDownload: jest.fn(async () => false) }));
/** Undefined: the system has not said yet, and the server answers all the same. */
let mockOnline: boolean | undefined = true;
jest.mock('@/lib/device-online', () => ({
  ...jest.requireActual('@/lib/device-online'),
  watchDeviceOnline: (listener: (online: boolean) => void) => {
    listener(mockOnline ?? true);
    return () => {};
  },
  isDeviceOnline: () => mockOnline,
  waitForDeviceOnline: async () => mockOnline,
}));
const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({
  toast: (o: unknown) => mockToast(o),
  dismissToast: () => {},
}));
jest.mock('@/lib/when-active', () => ({
  ...jest.requireActual('@/lib/when-active'),
  whenActive: (fn: () => void) => {
    fn();
    return () => {};
  },
}));

let mockListening = true;
let mockRow: Progress | null = null;
const mockSent: ListeningSpanEvent[] = [];
/** `resolveListen` over `ResolvePlace` (audiosilo-server `internal/catalog`), for one unfinished
 * book, each event on its own, with clocks that agree. */
function mockResolve(e: ListeningSpanEvent, device_id: string) {
  mockSent.push(e);
  const row = mockRow;
  const place = { position: e.to_pos, device_id, updated_at: e.ended_at };
  const apply = (other_place?: Progress['other_place']) => {
    mockRow = { ...at(e.to_pos, e.ended_at, (row?.version ?? 0) + 1), device_id, other_place };
  };
  const others = !!row && row.device_id !== device_id;
  const base = e.base_version;
  const diverged = !!row && base !== undefined && (base === 0 || (others && base !== row.version));
  // The backstop: never for a span that diverged from a place its device had seen.
  if (
    row &&
    (e.start === 'resume' || e.start === 'continue') &&
    e.to_pos < row.position - 60 &&
    !(diverged && base > 0)
  )
    return { id: e.id, status: 'not_applied', reason: 'resume_behind', other_place: place };
  if (diverged) {
    if (e.to_pos > row.position) {
      const { position, device_id: from = '', updated_at } = row;
      apply({ position, device_id: from, device_name: '', updated_at });
      return { id: e.id, status: 'diverged', kept: 'event' };
    }
    return { id: e.id, status: 'diverged', kept: 'stored', other_place: place };
  }
  if (row && !(others && base === row.version) && e.ended_at <= row.updated_at)
    return { id: e.id, status: 'not_applied', reason: 'older' };
  apply();
  return { id: e.id, status: 'applied' };
}
const mockAnswer = <T>(answer: () => T) => {
  if (mockOnline === false) throw new NetworkError('offline');
  return answer();
};
const mockClient = {
  coverUrl: () => 'cover',
  streamUrl: (_lib: number, path: string) => `stream:${path}`,
  authHeaders: () => ({}),
  addHistory: async () => {},
  serverInfo: async () => mockAnswer(() => ({ capabilities: { listening_sync: mockListening } })),
  chapters: async () => mockAnswer(() => served),
  getProgress: async () => mockAnswer(() => mockRow),
  // Last write wins.
  saveProgress: async (_lib: number, _path: string, save: Progress) =>
    mockAnswer(() => {
      if (save.updated_at > (mockRow?.updated_at ?? '')) mockRow = { ...mockRow!, ...save };
      return mockRow;
    }),
  syncListening: async (body: { device_id: string; events: ListeningSpanEvent[] }) =>
    mockAnswer(() => ({
      server_time: new Date().toISOString(),
      results: body.events.map((e) => mockResolve(e, body.device_id)),
      progress: mockRow ? [mockRow] : [],
    })),
};
jest.mock('@/api/connection-clients', () => ({
  ...jest.requireActual('@/api/connection-clients'),
  resolveClient: () => mockClient,
  sessionReady: () => true,
  whenSessionReady: () => () => {},
}));

/* eslint-disable import/first */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { NetworkError } from '@/api/client';
import { queryClient } from '@/api/provider';
import { qk } from '@/api/query-keys';
import { noteFailure, noteSuccess } from '@/api/reachability';
import { engine as downloadEngine } from '@/downloads/engine';
import { useDownloads } from '@/downloads/store';
import { contentKeyOf } from '@/lib/content-key';
import { AndroidEngine, turns } from '@/testing/android-engine';
import { download, ref, served, short } from '@/testing/partial-download';

import { resetAckedForTests } from './acked-here';
import { resetOutboxForTests } from './listening-outbox';
import { startListeningSync } from './listening-sync';
import { reconcileLoadedPlace, startPlaceReconcile } from './place-reconcile';
import { readMirror } from './progress-sync';
import { selectBookPosition, usePlayer } from './store';
/* eslint-enable import/first */

/** The tablet's row. */
const at = (position: number, updated_at: string, version = 9): Progress => ({
  library_id: 2,
  path: 'B',
  position,
  duration: 760,
  finished: false,
  playback_speed: 1,
  version,
  device_id: 'tablet',
  updated_at,
});
const now = () => new Date().toISOString();
const titles = () => mockToast.mock.calls.map(([t]) => (t as { title: string }).title);
const MOVED = 'Picked up your place from another device';
const OFFERED = expect.stringContaining('Jump there?');

let engine: AndroidEngine;
let stops: (() => void)[] = [];
const os = Platform.OS;
const settle = async () => {
  await turns(2000);
  await jest.advanceTimersByTimeAsync(10);
};
const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms);
const here = () => selectBookPosition(usePlayer.getState());

/** Starts the downloaded book with no network, from `position` (a chapter tap) or its own place. */
async function startOffline(entry = short(), position?: number) {
  useDownloads.setState({ entries: { [contentKeyOf(ref)]: entry } });
  mockOnline = false;
  const { book, chapters } = entry.manifest!;
  await usePlayer.getState().playBook('c1', 2, book, chapters ?? undefined, position);
  await settle();
  await wait(30_000);
  engine.playFor(30);
}
/** The network is back. `told`: the server was marked away, and the app hears of it at once. */
async function comeBack(told: boolean) {
  if (told) noteFailure('c1', new NetworkError('offline'));
  mockOnline = true;
  if (told) noteSuccess('c1');
  await settle();
}
/** The lists read the server's row into the cache. */
const refresh = () => queryClient.setQueryData(qk.progress('c1', 2, 'B'), mockRow);
/** Play pressed, a while heard, and paused. */
async function playOn(press: 'toggle' | 'retry' = 'toggle') {
  engine.heard = [];
  await usePlayer.getState()[press]();
  await settle();
  await wait(5_000);
  if (engine.playing) engine.playFor(5);
  await usePlayer.getState().pause();
  await settle();
}

beforeAll(() => {
  Platform.OS = 'android';
  engine = new AndroidEngine();
  mockEngine.now = engine;
});
afterAll(() => {
  Platform.OS = os;
});
let day = 0;
beforeEach(async () => {
  jest.useFakeTimers();
  // A day each: an offer is made once a launch for one place.
  jest.setSystemTime(Date.UTC(2026, 9, ++day, 10));
  jest.spyOn(downloadEngine, 'fileExists').mockResolvedValue(true);
  await AsyncStorage.clear();
  resetAckedForTests();
  resetOutboxForTests();
  queryClient.clear();
  mockListening = true;
  mockRow = null;
  mockSent.length = 0;
  mockToast.mockClear();
  stops = [startPlaceReconcile(), startListeningSync()];
});
afterEach(async () => {
  await usePlayer.getState().stop();
  await settle();
  for (const stop of stops) stop();
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe("another device's further place, past the end of a partial download", () => {
  const serverHas = (listening: boolean) => {
    mockListening = listening;
    queryClient.setQueryData(qk.server('c1'), {
      capabilities: { listening_sync: listening },
    } as never);
  };

  it.each([
    ['its row read by the lists', true, true, false],
    ['its row not read since', true, false, false],
    ['the server back before Play', true, true, true],
    ['its row read by the lists, on a server without listening_sync', false, true, false],
    ['the server back before Play, on one without listening_sync', false, true, true],
  ])('is moved to as the book plays on, %s', async (_how, listening, read, told) => {
    serverHas(listening);
    await startOffline();
    engine.playOut();
    await settle();
    await wait(600_000);
    const ended = (await readMirror('c1', 2, 'B'))!.updated_at;
    mockRow = at(500, now());
    await wait(60_000);
    if (read) refresh();
    engine.heard = [];
    await comeBack(told);
    // Silent where it stands, and not saved again as newer than the tablet's.
    expect(engine.heard).toEqual([]);
    expect(here()).toBe(160);
    expect((await readMirror('c1', 2, 'B'))!.updated_at).toBe(ended);
    expect(mockToast).not.toHaveBeenCalled();
    await playOn();
    expect(engine.heard).toEqual([
      ['B/3.mp3', 0],
      ['B/3.mp3', 340],
    ]);
    expect(mockRow.position).toBe(505);
    // The answer to the listens sent as it plays can offer that place just before.
    expect(titles().at(-1)).toBe(MOVED);
  });

  it('is kept and offered when this device listened later', async () => {
    serverHas(true);
    mockRow = at(500, now());
    await wait(60_000);
    await startOffline();
    engine.playOut();
    await settle();
    refresh();
    await comeBack(true);
    // A Jump could only land at the download's end.
    expect(mockToast).not.toHaveBeenCalled();
    await playOn();
    expect(mockRow).toMatchObject({ position: 500, device_id: 'tablet' });
    expect(titles()).toEqual([OFFERED]);
    mockToast.mock.calls[0][0].action.onPress();
    await settle();
    expect(here()).toBe(500);
    expect(mockRow.position).toBe(500);
  });

  it('gives way to an earlier place the listener chose over it', async () => {
    serverHas(true);
    mockRow = at(500, now());
    refresh();
    await wait(60_000);
    await startOffline(short(), 20);
    engine.playOut();
    await settle();
    await comeBack(true);
    await playOn();
    expect(mockSent[0]).toMatchObject({ start: 'jump', base_version: 9 });
    expect(engine.heard).toEqual([['B/3.mp3', 0]]);
    expect(mockRow).toMatchObject({
      position: 165,
      device_id: expect.not.stringMatching('tablet'),
    });
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('is not moved back by a start at that place, which the download alone cannot hold', async () => {
    serverHas(true);
    mockRow = at(500, now());
    refresh();
    await wait(60_000);
    await startOffline(short(), 500);
    engine.playOut();
    await settle();
    await comeBack(true);
    await playOn();
    expect(mockSent[0]).toMatchObject({ start: 'jump', base_version: 0 });
    expect(mockRow).toMatchObject({ position: 500, device_id: 'tablet' });
    expect(titles()).toEqual([OFFERED]);
  });

  it.each([
    ['', true],
    [' on a server without listening_sync', false],
  ])('is not moved back by a tap on a file the download lacks%s', async (_how, on) => {
    serverHas(on);
    mockRow = at(500, now());
    refresh();
    await wait(60_000);
    useDownloads.setState({ entries: { [contentKeyOf(ref)]: short() } });
    mockOnline = false;
    // A book with no chapters is started by the file's index: here its last file's start.
    await usePlayer.getState().playBook('c1', 2, short().manifest!.book, served, undefined, 2);
    await settle();
    await wait(30_000);
    engine.playFor(30);
    await usePlayer.getState().pause();
    await settle();
    expect(here()).toBe(130);
    await comeBack(true);
    await wait(5_000);
    if (on) expect(mockSent[0]).toMatchObject({ start: 'jump', base_version: 0 });
    expect(mockRow).toMatchObject({ position: 500, device_id: 'tablet' });
  });

  it.each([
    ['', true],
    [' on a server without listening_sync', false],
  ])('is not acknowledged by a resume that lands at the end of the part%s', async (_how, on) => {
    serverHas(on);
    mockRow = at(500, now());
    await wait(60_000);
    useDownloads.setState({ entries: { [contentKeyOf(ref)]: short() } });
    mockOnline = undefined;
    const { book, chapters } = short().manifest!;
    await usePlayer.getState().playBook('c1', 2, book, chapters ?? undefined);
    await settle();
    engine.playOut();
    await settle();
    expect((await readMirror('c1', 2, 'B'))?.ack_version).toBeUndefined();
    await wait(30_000);
    expect(mockRow).toMatchObject({ position: 500, device_id: 'tablet' });
    mockOnline = true;
    await playOn();
    expect(mockRow!.position).toBeGreaterThanOrEqual(500);
    expect(titles().length).toBeGreaterThan(0);
  });

  it.each([
    ['left alone past its end', 500, 30, []],
    ['moved to before it', 130, 130, [MOVED]],
  ])('paused inside the download, it is %s', async (_how, further, place, toasts) => {
    serverHas(true);
    await startOffline();
    await usePlayer.getState().pause();
    await settle();
    await wait(10_000);
    mockRow = at(further, now());
    await comeBack(true);
    expect(here()).toBe(place);
    expect(titles()).toEqual(toasts);
    expect(mockRow.position).toBe(further);
  });

  it.each([
    ['', true],
    [' on a server without listening_sync', false],
  ])('played on inside the download, it is kept, and offered past its end%s', async (_how, on) => {
    serverHas(on);
    await startOffline();
    await usePlayer.getState().pause();
    await settle();
    // This device's own place is in, and nothing further on: its saves go unchecked from here.
    await comeBack(true);
    expect(mockRow!.position).toBe(30);
    await wait(10_000);
    mockRow = at(500, now());
    await wait(10_000);
    await reconcileLoadedPlace('foreground');
    await playOn();
    expect(here()).toBe(35);
    expect(mockRow).toMatchObject({ position: 500, device_id: 'tablet' });
    await usePlayer.getState().toggle();
    await settle();
    engine.playOut();
    await settle();
    await wait(5_000);
    expect(mockRow).toMatchObject({ position: 500, device_id: 'tablet' });
    expect(titles()).toEqual([OFFERED]);
  });

  it.each([
    ['', true],
    [' on a server without listening_sync', false],
  ])('gives way to an Undo of the move to it%s', async (_how, on) => {
    serverHas(on);
    await startOffline();
    engine.playOut();
    await settle();
    await wait(600_000);
    mockRow = at(500, now());
    await wait(60_000);
    await comeBack(true);
    await usePlayer.getState().toggle();
    await settle();
    await wait(1_000);
    expect(titles().at(-1)).toBe(MOVED);
    mockToast.mock.calls.at(-1)![0].action.onPress();
    await settle();
    expect(here()).toBe(160);
    await wait(5_000);
    engine.playFor(5);
    await usePlayer.getState().pause();
    await settle();
    expect(mockRow).toMatchObject({
      position: 165,
      device_id: expect.not.stringMatching('tablet'),
    });
    // Not asked about again.
    expect(titles().at(-1)).toBe(MOVED);
  });

  it('keeps a speed set while the server was asked', async () => {
    serverHas(true);
    await startOffline();
    await usePlayer.getState().pause();
    await settle();
    await comeBack(true);
    await wait(10_000);
    mockRow = at(500, now());
    const check = reconcileLoadedPlace('foreground');
    await usePlayer.getState().setRate(1.5);
    await check;
    await settle();
    expect(await readMirror('c1', 2, 'B')).toMatchObject({ position: 30, playback_speed: 1.5 });
  });

  it.each(['toggle', 'retry'] as const)(
    'is kept and offered by a whole download started offline, its row read since (%s)',
    async (press) => {
      serverHas(true);
      mockRow = at(500, now());
      await startOffline(download(3));
      await usePlayer.getState().pause();
      await settle();
      await comeBack(true);
      refresh();
      await playOn(press);
      expect(mockSent.map((e) => [e.to_pos, e.base_version])).toEqual([
        [30, 0],
        [35, 0],
      ]);
      expect(mockRow).toMatchObject({ position: 500, device_id: 'tablet' });
      expect(titles()).toContainEqual(OFFERED);
    },
  );
});

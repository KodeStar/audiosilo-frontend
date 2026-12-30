import { Platform } from 'react-native';

import type { Book, ChaptersResponse } from '@/api/types';

import type { BookRef } from './types';

// The end of a partial download (D3, fe#748) over the real native bridge (`service.native.ts`)
// and Android's engine as it reports (`AndroidEngine`). The store's other suites push the reports
// they expect; here each comes of the engine, the bridge's own ones included (a speed set, a load's
// first place), which is where the end was lost.

const mockEngine: { now: import('@/testing/android-engine').AndroidEngine | null } = { now: null };
jest.mock('../../modules/audiosilo-player', () => ({
  __esModule: true,
  get default() {
    return mockEngine.now!.module;
  },
}));
jest.mock('./service', () => jest.requireActual('./service.native'));

const mockSaveProgress = jest.fn(async (..._args: unknown[]) => {});
const mockWriteMirror = jest.fn(async (..._args: unknown[]) => {});
const mockReadMirror = jest.fn(async (..._args: unknown[]): Promise<unknown> => null);
jest.mock('./progress-sync', () => ({
  saveProgress: (...args: unknown[]) => mockSaveProgress(...args),
  writeMirror: (...args: unknown[]) => mockWriteMirror(...args),
  readMirror: (...args: unknown[]) => mockReadMirror(...args),
  flushQueue: jest.fn(async () => {}),
  flushConnection: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
  loadInitialProgress: jest.fn(async () => ({ kind: 'empty' })),
  guardSettled: () => false,
}));

/** The server's chapters answer. */
const mockChapters = jest.fn<Promise<ChaptersResponse>, []>();
jest.mock('@/api/provider', () => ({
  queryClient: {
    getQueryCache: () => ({ subscribe: () => () => {} }),
    invalidateQueries: jest.fn(),
    setQueryData: jest.fn(),
    setQueryDefaults: jest.fn(),
    fetchQuery: () => mockChapters(),
    // A server without listening_sync (the PUT path).
    getQueryData: (k: readonly unknown[]) =>
      k?.[0] === 'server' ? { capabilities: {} } : undefined,
    cancelQueries: jest.fn(async () => {}),
  },
}));
jest.mock('@/lib/network', () => ({ canAutoDownload: jest.fn(async () => false) }));
const mockOnline = jest.fn(() => true);
const mockNetworkKnown = jest.fn(async () => mockOnline());
jest.mock('@/lib/device-online', () => ({
  ...jest.requireActual('@/lib/device-online'),
  watchDeviceOnline: (listener: (online: boolean) => void) => {
    listener(mockOnline());
    return () => {};
  },
  isDeviceOnline: () => mockOnline(),
  waitForDeviceOnline: () => mockNetworkKnown(),
}));
const mockClient = {
  coverUrl: () => 'cover',
  streamUrl: (_lib: number, path: string) => `stream:${path}`,
  authHeaders: () => ({}),
  addHistory: jest.fn(async () => {}),
};
jest.mock('@/api/connection-clients', () => ({
  resolveClient: () => mockClient,
  sessionReady: jest.fn(() => true),
}));

/* eslint-disable import/first */
import { engine as downloadEngine } from '@/downloads/engine';
import { useDownloads } from '@/downloads/store';
import type { DownloadEntry } from '@/downloads/types';
import { AndroidEngine, turns } from '@/testing/android-engine';

import { onPartialDownloadEnd, usePlayer } from './store';
/* eslint-enable import/first */

const ref: BookRef = { connectionId: 'c1', libraryId: 2, path: 'B' };
const FILES = [
  { rel_path: 'B/1.mp3', seq: 0, duration: 100, format: 'mp3', size: 1 },
  { rel_path: 'B/2.mp3', seq: 1, duration: 60, format: 'mp3', size: 1 },
  { rel_path: 'B/3.mp3', seq: 2, duration: 600, format: 'mp3', size: 1 },
];
const book = {
  id: 1,
  library_id: 2,
  rel_path: 'B',
  is_folder: true,
  title: 'B',
  author: 'Author',
  series: '',
  series_index: 0,
  narrator: '',
  duration: 760,
  format: 'mp3',
  size: 0,
} satisfies Partial<Book> as Book;
const chaptersOf = (files: typeof FILES): ChaptersResponse => ({
  library_id: 2,
  path: 'B',
  duration: files.reduce((sum, f) => sum + f.duration, 0),
  is_folder: true,
  files,
  chapters: [],
});
const served = chaptersOf(FILES);

/** A download of the first `count` files, made when the book had no more. */
function download(
  count: number,
  end: { endsBefore?: string; bookDuration?: number } = {},
): DownloadEntry {
  const files = FILES.slice(0, count);
  return {
    connectionId: 'c1',
    libraryId: 2,
    path: 'B',
    title: 'B',
    status: 'downloaded',
    progress: 1,
    bytes: 0,
    totalBytes: 0,
    manifest: {
      book: { ...book, duration: chaptersOf(files).duration },
      chapters: chaptersOf(files),
      files: files.map((f) => ({ relPath: f.rel_path, localUri: `file:///d/${f.rel_path}` })),
      coverUri: null,
      savedAt: '2026-01-01T00:00:00.000Z',
      ...end,
    },
  };
}
const short = () => download(2, { endsBefore: 'B/3.mp3', bookDuration: 760 });
const setDownload = async (entry: DownloadEntry | null) => {
  useDownloads.setState({ entries: entry ? { 'c1:2:B': entry } : {} });
  await settle();
};

/** Well past the engine's own delays. */
const settle = () => turns(600);

let engine: AndroidEngine;
const os = Platform.OS;
const told = jest.fn();
let stops: (() => void)[] = [];
/** Every state the player showed. */
let states: Set<string>;

/** What this device or the server was told of the book. */
const saved = () =>
  [
    ...mockSaveProgress.mock.calls.map(([, save]) => save),
    ...mockWriteMirror.mock.calls.map(([save]) => save),
  ] as { position: number; finished: boolean }[];
const shown = () => {
  const { snapshot } = usePlayer.getState();
  return [snapshot.state, snapshot.trackIndex, snapshot.position];
};

beforeAll(async () => {
  Platform.OS = 'android';
  engine = new AndroidEngine();
  mockEngine.now = engine;
});
afterAll(() => {
  Platform.OS = os;
});
beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(downloadEngine, 'fileExists').mockResolvedValue(true);
  mockOnline.mockReturnValue(true);
  mockChapters.mockImplementation(async () => served);
  mockReadMirror.mockResolvedValue(null);
  useDownloads.setState({ entries: { 'c1:2:B': short() } });
  states = new Set();
  stops = [
    onPartialDownloadEnd(told),
    usePlayer.subscribe(({ snapshot }) => void states.add(snapshot.state)),
  ];
});
afterEach(async () => {
  await usePlayer.getState().stop();
  await settle();
  for (const stop of stops) stop();
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.clearAllMocks();
  engine.heard = [];
  engine.loaded = [];
});

/** Resumed offline by the service with the app ended, played out and paused there (or its play still
 * `asked`), then taken over by the store as the app opens. */
async function adoptAtEnd(asked = false) {
  const loaded = engine.playedOutAlone(
    ref,
    FILES.slice(0, 2).map((f) => ({ path: f.rel_path, duration: f.duration })),
    asked,
  );
  expect(await usePlayer.getState().adoptLoaded(loaded)).toBe(true);
  await settle();
  expect(shown()).toEqual(['paused', 1, 60]);
}

/** Started offline in the app and played to the download's end. */
async function playToEnd() {
  mockOnline.mockReturnValue(false);
  await usePlayer.getState().playBook('c1', 2, book, undefined, undefined, 1);
  await settle();
  expect(engine.playing).toBe(true);
  engine.playOut();
  await settle();
  expect(shown()).toEqual(['paused', 1, 60]);
  mockOnline.mockReturnValue(true);
  engine.heard = [];
  engine.loaded = [];
}

describe('at the end of a partial download', () => {
  // The bridge told the adopted end as `paused` with the speed, and the next Play started the
  // last file over.
  it('streams on at the speed set there after a cold resume', async () => {
    await adoptAtEnd();
    await usePlayer.getState().setRate(2);
    await settle();
    await usePlayer.getState().toggle();
    await settle();
    expect(engine.heard).toEqual([['B/3.mp3', 0]]);
    expect(engine.rate).toBe(2);
  });

  it("keeps this device's later place when the download is removed and made again", async () => {
    mockReadMirror.mockResolvedValue({
      path: 'B',
      position: 224,
      file: 'B/3.mp3',
      file_pos: 64,
      finished: false,
      device_id: 'dev-1',
    });
    await adoptAtEnd();
    // Any press there has the engine tell its end to the bridge.
    engine.headsetPause();
    await setDownload(null);
    await setDownload(download(3));
    // The load's first report carried the old queue's end: the whole book's, by then.
    expect(engine.place).toEqual(['B/3.mp3', 64]);
    expect(shown()).toEqual(['paused', 2, 64]);
    expect(saved()).toEqual([]);
    expect([...states]).not.toContain('ended');
    expect(engine.heard).toEqual([]);
    await usePlayer.getState().toggle();
    await settle();
    expect(engine.heard).toEqual([['B/3.mp3', 64]]);
  });

  it('stays silent there when the download is removed, and Play streams on', async () => {
    await playToEnd();
    await setDownload(null);
    // Nothing is loaded there: an ended engine would play the load by itself.
    expect(engine.loaded).toEqual([]);
    expect(engine.heard).toEqual([]);
    expect(shown()).toEqual(['paused', 1, 60]);
    await usePlayer.getState().toggle();
    await settle();
    expect(engine.heard).toEqual([['B/3.mp3', 0]]);
  });

  it.each<[string, () => unknown]>([
    ['in the app', () => usePlayer.getState().toggle()],
    ['on a headset', () => engine.headsetPlayAtEnd()],
  ])('streams from a place moved back to once it is removed, Play %s', async (_from, press) => {
    await playToEnd();
    await setDownload(null);
    await usePlayer.getState().seekBook(150);
    await settle();
    await usePlayer.getState().seekBook(140);
    await settle();
    expect(shown()).toEqual(['paused', 1, 40]);
    // The engine still holds the removed files, and still wants to play.
    expect(engine.heard).toEqual([]);
    await press();
    await settle();
    expect(engine.heard).toEqual([['B/2.mp3', 40]]);
    expect(usePlayer.getState().nowPlaying?.queue.tracks[1].url).toBe('stream:B/2.mp3');
  });

  it('stays silent there when the download is made again whole, and Play goes on', async () => {
    await playToEnd();
    await setDownload(null);
    await setDownload(download(3));
    expect(engine.heard).toEqual([]);
    expect(shown()).toEqual(['paused', 1, 60]);
    await usePlayer.getState().toggle();
    await settle();
    expect(engine.heard).toEqual([['B/3.mp3', 0]]);
    expect(usePlayer.getState().nowPlaying?.queue.tracks[2].url).toBe('file:///d/B/3.mp3');
  });

  it('plays from a place moved back to once the download is made again whole', async () => {
    await playToEnd();
    await setDownload(null);
    await setDownload(download(3));
    await usePlayer.getState().seekBook(140);
    await settle();
    expect(shown()).toEqual(['paused', 1, 40]);
    expect(engine.heard).toEqual([]);
    await usePlayer.getState().toggle();
    await settle();
    expect(engine.heard).toEqual([['B/2.mp3', 40]]);
    expect(usePlayer.getState().nowPlaying?.queue.tracks[1].url).toBe('file:///d/B/2.mp3');
  });

  // Moved back, the book stands at that end no more, but its engine does, and still wants to play.
  it('stays silent moved back from there as the download is made again whole', async () => {
    await playToEnd();
    await setDownload(null);
    await usePlayer.getState().seekBook(140);
    await settle();
    await setDownload(download(3));
    expect(engine.heard).toEqual([]);
    expect(shown()).toEqual(['paused', 1, 40]);
    await usePlayer.getState().toggle();
    await settle();
    expect(engine.heard).toEqual([['B/2.mp3', 40]]);
  });

  it('plays on for a press still asking the server as the download is made again whole', async () => {
    await adoptAtEnd();
    mockChapters.mockImplementation(() => new Promise(() => {}));
    engine.headsetPlayAtEnd();
    await settle();
    expect(shown()[0]).toBe('loading');
    await setDownload(null);
    await setDownload(download(3));
    expect(engine.heard).toEqual([['B/3.mp3', 0]]);
    expect(shown()).toEqual(['playing', 2, 0]);
  });
});

describe("a download whose book's end the server tells while it plays", () => {
  it('pauses at its end, the book not finished, and Play streams on', async () => {
    useDownloads.setState({ entries: { 'c1:2:B': download(2) } });
    mockOnline.mockReturnValue(false);
    await usePlayer.getState().playBook('c1', 2, book, undefined, undefined, 1);
    await settle();
    // The answer that `startChapterRefresh` keeps on the download.
    await setDownload(short());
    engine.heard = [];
    engine.playOut();
    await settle();
    expect(shown()).toEqual(['paused', 1, 60]);
    expect(told).toHaveBeenCalledTimes(1);
    expect(saved().some((s) => s.finished)).toBe(false);
    mockOnline.mockReturnValue(true);
    await usePlayer.getState().toggle();
    await settle();
    expect(engine.heard).toEqual([['B/3.mp3', 0]]);
  });

  it('waits for a press when the book had ended there before', async () => {
    useDownloads.setState({ entries: { 'c1:2:B': download(2) } });
    mockOnline.mockReturnValue(false);
    await usePlayer.getState().playBook('c1', 2, book, undefined, undefined, 1);
    await settle();
    engine.playOut();
    await settle();
    expect(shown()).toEqual(['ended', 1, 60]);
    mockOnline.mockReturnValue(true);
    await setDownload(short());
    engine.heard = [];
    // Any report of the ended engine.
    await usePlayer.getState().setRate(2);
    await settle();
    expect(engine.heard).toEqual([]);
    await usePlayer.getState().toggle();
    await settle();
    expect(engine.heard).toEqual([['B/3.mp3', 0]]);
  });
});

it("lets a headset's pause win over a play the engine has reported nothing of", async () => {
  await usePlayer.getState().playBook('c1', 2, book, undefined, undefined, 1);
  await settle();
  await usePlayer.getState().toggle();
  await settle();
  expect(shown()[0]).toBe('paused');
  const { play } = engine.module;
  engine.module.play = async () => {
    // The engine took the pause first, and the app hears of it first.
    engine.headsetPause();
    await play();
  };
  await usePlayer.getState().toggle();
  engine.module.play = play;
  await settle();
  expect(engine.playing).toBe(false);
  expect(shown()[0]).toBe('paused');
});

it("lets a headset's pause win over a play on its way to the engine", async () => {
  await adoptAtEnd();
  engine.pauseCrossesPlay();
  engine.headsetPlayAtEnd();
  await settle();
  expect(engine.place).toEqual(['B/3.mp3', 0]);
  expect(engine.playing).toBe(false);
  expect(shown()).toEqual(['paused', 2, 0]);
  // Play pressed after it plays.
  await usePlayer.getState().toggle();
  await settle();
  expect(engine.playing).toBe(true);
});

describe("a headset's play/pause key at that end", () => {
  it('ends a play still asking the server, and starts one again', async () => {
    await adoptAtEnd();
    mockChapters.mockImplementation(() => new Promise(() => {}));
    engine.headsetPlayAtEnd(true);
    await settle();
    expect(shown()[0]).toBe('loading');
    // A Play asks for the same.
    engine.headsetPlayAtEnd();
    await settle();
    expect(shown()[0]).toBe('loading');
    engine.headsetPlayAtEnd(true);
    await settle();
    expect(shown()).toEqual(['paused', 1, 60]);
    mockChapters.mockImplementation(async () => served);
    engine.headsetPlayAtEnd(true);
    await settle();
    expect(engine.heard).toEqual([['B/3.mp3', 0]]);
  });

  it('ends a play adopted there that still waits for the network', async () => {
    let known!: (online: boolean) => void;
    mockNetworkKnown.mockReturnValueOnce(new Promise((resolve) => (known = resolve)));
    await adoptAtEnd(true);
    engine.headsetPlayAtEnd(true);
    await settle();
    known(true);
    await settle();
    expect(engine.heard).toEqual([]);
    expect(shown()).toEqual(['paused', 1, 60]);
  });
});

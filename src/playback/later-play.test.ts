import { Platform } from 'react-native';

import type { Book } from '@/api/types';

import type { PlaybackSnapshot, RemoteSeekHandler } from './types';

// fe#716: book P is loaded, a start of book Q is still being looked up (its item, chapters or
// place read from the server), and the listener plays or pauses P. The last press wins. The
// store and the starts are the real ones; the engine and the server are not.

type Handler = (() => void) | null;
const mockEngine = {
  push: (_s: PlaybackSnapshot) => {},
  playAsked: null as Handler,
  pauseAsked: null as Handler,
  remotePlay: null as Handler,
  remoteSeek: null as RemoteSeekHandler | null,
  remoteMove: null as ((trackIndex: number, position: number) => void) | null,
};
const mockSvc = {
  onRemoteSeek: jest.fn((h: typeof mockEngine.remoteSeek) => void (mockEngine.remoteSeek = h)),
  onRemoteMove: jest.fn((h: typeof mockEngine.remoteMove) => void (mockEngine.remoteMove = h)),
  onPlayAsked: jest.fn((h: Handler) => void (mockEngine.playAsked = h)),
  onPauseAsked: jest.fn((h: Handler) => void (mockEngine.pauseAsked = h)),
  onRemotePlay: jest.fn((h: Handler) => void (mockEngine.remotePlay = h)),
  setup: jest.fn(async () => {}),
  configure: jest.fn(async () => {}),
  load: jest.fn(async (..._a: unknown[]) => {}),
  play: jest.fn(async () => {}),
  pause: jest.fn(async () => {}),
  seekTo: jest.fn(async () => {}),
  skipToTrack: jest.fn(async () => {}),
  setRate: jest.fn(async () => {}),
  setVolume: jest.fn(async () => {}),
  reset: jest.fn(async () => {}),
  isCasting: jest.fn(() => false),
  // Undefined: an engine that names no book. Null: a route switch under way.
  reportedBook: jest.fn((): ReturnType<typeof at> | null | undefined => undefined),
  getSnapshot: jest.fn(),
  subscribe: jest.fn((listener: (s: PlaybackSnapshot) => void) => {
    mockEngine.push = listener;
    return () => {};
  }),
};
jest.mock('./service', () => ({ createPlaybackService: () => mockSvc }));

const mockSave = jest.fn(async (..._a: unknown[]) => {});
const mockPlace = jest.fn(async (..._a: unknown[]): Promise<unknown> => ({ kind: 'empty' }));
jest.mock('./progress-sync', () => ({
  ...jest.requireActual('./progress-sync'),
  saveProgress: (...a: unknown[]) => mockSave(...a),
  writeMirror: jest.fn(async () => {}),
  flushQueue: jest.fn(async () => {}),
  flushConnection: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
  loadInitialProgress: (...a: unknown[]) => mockPlace(...a),
  readMirror: jest.fn(async () => null),
}));
jest.mock('@/api/provider', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/api-provider-mock').apiProviderMock({}),
);
jest.mock('@/lib/network', () => ({ canAutoDownload: jest.fn(async () => false) }));
const mockDrop = jest.fn();
jest.mock('@/components/player/queue-drop', () => ({
  dropFromQueue: (...a: unknown[]) => mockDrop(...a),
}));
const mockItem = jest.fn();
const mockClient = {
  item: (...a: unknown[]) => mockItem(...a),
  chapters: async (_lib: number, path: string) => ({
    library_id: 2,
    path,
    duration: 1000,
    is_folder: false,
    files: [],
    chapters: [],
  }),
  coverUrl: () => 'cover:',
  streamUrl: (_lib: number, path: string) => `stream:${path}`,
  authHeaders: () => ({}),
  addHistory: jest.fn(async () => {}),
  // An episode's fetch, never answered here.
  prepareEpisodeStream: () => new Promise(() => {}),
  retryPodcastFetch: () => new Promise(() => {}),
};
jest.mock('@/api/connection-clients', () => ({
  resolveClient: () => mockClient,
  sessionReady: () => true,
}));

/* eslint-disable import/first */
import { qk } from '@/api/hooks';
import { queryClient } from '@/api/provider';
import { startBookInPlace, startUnderWay } from '@/components/player/start-book';
import { stepSegment } from '@/components/player/transport';
import { useDownloads } from '@/downloads/store';
import type { DownloadEntry } from '@/downloads/types';
import { narrationOf } from '@/reader/narration';
import { cancelEpisodeFetch, requestEpisodeFetch, useEpisodeFetch } from './episode-fetch';
import {
  noPress,
  playedOnByItself,
  playPressed,
  reportedByItself,
  startPressed,
} from './latest-press';
import { tellOutsidePress } from './outside-presses';
import { bookPlayPressed } from './playing-claim';
import { atShownPlace } from './shown-place';
import { useSleepTimer } from './sleep-timer';
import { engineOtherBook, onPickedUpAgain, selectBookPosition, usePlayer } from './store';
import { runTrackKey } from './track-keys';
/* eslint-enable import/first */

const book = (path: string): Book => ({
  id: 1,
  library_id: 2,
  rel_path: path,
  is_folder: false,
  title: path,
  author: 'Author',
  series: '',
  series_index: 0,
  narrator: '',
  duration: 1000,
  format: 'm4b',
  size: 0,
});
const at = (path: string) => ({ connectionId: 'c1', libraryId: 2, path });
const store = () => usePlayer.getState();
const loaded = () => store().nowPlaying?.path;
const report = (state: PlaybackSnapshot['state'], position = 40) =>
  mockEngine.push({ state, trackIndex: 0, position, duration: 1000, rate: 1 });

async function flush(turns = 40) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

/** What the engine reports as the app asks it to play and pause, as the real ones do. */
const enginePlays = () => mockSvc.play.mockImplementation(async () => report('playing'));

const os = Platform.OS;
/** Book P loaded, paused (or playing), with nothing on its way. */
async function loadP(state: 'paused' | 'playing' = 'paused') {
  await store().playBook('c1', 2, book('P'), undefined, 40);
  report('playing');
  if (state === 'paused') {
    await store().toggle();
    report('paused');
  }
  expect(loaded()).toBe('P');
  mockSvc.load.mockClear();
  mockSvc.play.mockClear();
  mockSvc.pause.mockClear();
  mockSave.mockClear();
}

/** Where a start of Q waits on its server: its item, or its place. */
type Held = 'item' | 'place';
async function startQ(held: Held) {
  let answer!: (fail?: Error) => void;
  const wait = (value: unknown) =>
    new Promise((resolve, reject) => {
      answer = (fail) => (fail ? reject(fail) : resolve(value));
    });
  if (held === 'item') mockItem.mockImplementationOnce(() => wait(book('Q')));
  else mockPlace.mockImplementationOnce(() => wait({ kind: 'empty' }));
  const start = startBookInPlace(at('Q'));
  await flush();
  expect(held === 'item' ? mockItem : mockPlace).toHaveBeenCalled();
  return { start, answer: (fail?: Error) => answer(fail) };
}

beforeEach(() => {
  queryClient.clear();
  // A server without `listening_sync`: the place goes as a save (`mockSave`).
  queryClient.setQueryData(qk.server('c1'), { capabilities: {} });
  mockItem.mockReset().mockImplementation(async (_lib: number, path: string) => book(path));
  mockPlace.mockReset().mockResolvedValue({ kind: 'empty' });
  mockDrop.mockClear();
  mockSvc.isCasting.mockReturnValue(false);
  mockSvc.reportedBook.mockReturnValue(undefined);
  enginePlays();
});
afterEach(async () => {
  await store().stop();
  Platform.OS = os;
});

describe.each<Held>(['item', 'place'])('a start still reading its %s', (held) => {
  it('gives way to a play of the loaded book pressed after it', async () => {
    await loadP();
    const q = await startQ(held);
    await store().toggle();
    q.answer();
    await expect(q.start).resolves.toBe(false);
    expect(loaded()).toBe('P');
    expect(store().snapshot.state).toBe('playing');
    expect(mockSvc.load).not.toHaveBeenCalled();
    // Nothing of Q was saved, and it stays on Up next.
    expect(mockSave.mock.calls.map(([, save]) => (save as { path: string }).path)).not.toContain(
      'Q',
    );
    expect(mockDrop).not.toHaveBeenCalled();
  });

  it('says nothing when it fails after that', async () => {
    await loadP();
    const q = await startQ(held);
    await store().toggle();
    q.answer(new Error('offline'));
    await expect(q.start).resolves.toBe(false);
    expect(loaded()).toBe('P');
    expect(store().snapshot.state).toBe('playing');
  });

  it('still fails aloud when nothing was pressed since', async () => {
    await loadP();
    const q = await startQ(held);
    q.answer(new Error('offline'));
    await expect(q.start).rejects.toThrow('offline');
  });

  it('leaves the loaded book playing and saved when it fails', async () => {
    await loadP('playing');
    const q = await startQ(held);
    q.answer(new Error('offline'));
    await expect(q.start).rejects.toThrow('offline');
    expect(loaded()).toBe('P');
    expect(store().snapshot.state).toBe('playing');
    // Its save loop still runs, and a pause still counts as one.
    mockSave.mockClear();
    const later = Date.now() + 2 * 60_000;
    const now = jest.spyOn(Date, 'now').mockImplementation(() => later);
    try {
      report('playing', 55);
      await flush();
      expect(mockSave).toHaveBeenCalledTimes(1);
      expect(mockSave.mock.calls[0][1]).toMatchObject({ path: 'P', position: 55 });
    } finally {
      now.mockRestore();
    }
  });

  it('plays when nothing was pressed since', async () => {
    await loadP();
    const q = await startQ(held);
    q.answer();
    await expect(q.start).resolves.toBe(true);
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).toHaveBeenCalledTimes(1);
  });

  it('loads paused when the loaded book was paused after it, and a press then plays it', async () => {
    await loadP('playing');
    const q = await startQ(held);
    await store().toggle();
    report('paused');
    q.answer();
    await expect(q.start).resolves.toBe(true);
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).not.toHaveBeenCalled();
    expect(store().snapshot.state).toBe('paused');
    await store().toggle();
    expect(mockSvc.play).toHaveBeenCalledTimes(1);
  });

  it('gives way to a play after a pause: Q, pause, play', async () => {
    await loadP('playing');
    const q = await startQ(held);
    await store().toggle();
    report('paused');
    await store().toggle();
    q.answer();
    await expect(q.start).resolves.toBe(false);
    expect(loaded()).toBe('P');
    expect(store().snapshot.state).toBe('playing');
  });

  it('is started again by a press after the play: Q, play, Q', async () => {
    await loadP();
    const q = await startQ(held);
    await store().toggle();
    const again = startBookInPlace(at('Q'));
    expect(again).not.toBe(q.start);
    q.answer();
    await expect(again).resolves.toBe(true);
    await q.start;
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).toHaveBeenCalled();
    expect(store().snapshot.state).toBe('playing');
  });

  it('gives way to a play the Android service answers from its own queue (the car)', async () => {
    Platform.OS = 'android';
    await loadP();
    const q = await startQ(held);
    mockEngine.playAsked?.();
    report('playing');
    q.answer();
    await expect(q.start).resolves.toBe(false);
    expect(loaded()).toBe('P');
    expect(mockSvc.load).not.toHaveBeenCalled();
  });

  it('gives way to a tap on the loaded book while it plays, which goes on being saved', async () => {
    await loadP('playing');
    const q = await startQ(held);
    // The car's or a story's tap on a book that plays: no engine is asked anything.
    playPressed();
    q.answer();
    await expect(q.start).resolves.toBe(false);
    expect(loaded()).toBe('P');
    // The save loop runs: a report past its period saves the place reached.
    mockSave.mockClear();
    const later = Date.now() + 2 * 60_000;
    const now = jest.spyOn(Date, 'now').mockImplementation(() => later);
    try {
      report('playing', 55);
      await flush();
      expect(mockSave).toHaveBeenCalled();
      expect(mockSave.mock.calls[0][1]).toMatchObject({ path: 'P' });
    } finally {
      now.mockRestore();
    }
  });
});

describe('a play that is no press of the listener', () => {
  it("the sleep timer's resume of a book still loading, with a later start on its way", async () => {
    await loadP();
    let land!: () => void;
    mockSvc.load.mockImplementationOnce(() => new Promise<void>((r) => (land = r)));
    const first = startBookInPlace(at('A'));
    await flush();
    expect(loaded()).toBe('A');
    await store().pause();
    const q = await startQ('item');
    playedOnByItself();
    await store().toggle(bookPlayPressed('c1'));
    q.answer();
    land();
    await first;
    await expect(q.start).resolves.toBe(true);
    expect(loaded()).toBe('Q');
  });

  it('Android: the audio focus back after a moment (the engine never stopped wanting to play)', async () => {
    Platform.OS = 'android';
    await loadP('playing');
    const q = await startQ('item');
    report('paused');
    report('playing');
    q.answer();
    await expect(q.start).resolves.toBe(true);
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).toHaveBeenCalled();
  });

  it('Android: a lost focus alone never holds the start paused', async () => {
    Platform.OS = 'android';
    await loadP('playing');
    const q = await startQ('item');
    report('paused');
    q.answer();
    await q.start;
    expect(mockSvc.play).toHaveBeenCalled();
  });

  it('iOS: a call that ends (paused and played by the engine, no telling who)', async () => {
    await loadP('playing');
    const q = await startQ('item');
    report('paused');
    report('playing');
    q.answer();
    await expect(q.start).resolves.toBe(true);
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).toHaveBeenCalled();
  });

  it('iOS: a call that began before the start and ends in it, which the engine says it resumed from', async () => {
    await loadP('playing');
    report('paused');
    const q = await startQ('item');
    reportedByItself(() => report('playing'));
    q.answer();
    await expect(q.start).resolves.toBe(true);
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).toHaveBeenCalled();
  });

  it("the sleep timer's resume", async () => {
    await loadP('playing');
    const q = await startQ('item');
    // The timer runs out, then a shake (`resumePlayback` in `sleep-timer.ts`).
    await store().pause();
    report('paused');
    playedOnByItself();
    await store().toggle(bookPlayPressed('c1'));
    q.answer();
    await q.start;
    expect(loaded()).toBe('Q');
    expect(store().snapshot.state).toBe('playing');
    expect(mockSvc.play).toHaveBeenCalledTimes(2);
  });
});

describe('a Cast session that begins, which pauses the loaded book here and plays it on there', () => {
  /** The route switch hands P to the receiver: no book is named until it landed. */
  const handOver = () => {
    mockSvc.isCasting.mockReturnValue(true);
    mockSvc.reportedBook.mockReturnValue(null);
    report('paused');
  };

  it('never loads a start on its way paused', async () => {
    await loadP('playing');
    const q = await startQ('item');
    handOver();
    q.answer();
    await q.start;
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).toHaveBeenCalledTimes(1);
  });

  it('ends no start asked for while the book is on its way there', async () => {
    await loadP('playing');
    handOver();
    const q = await startQ('item');
    mockSvc.reportedBook.mockReturnValue(undefined);
    report('playing');
    q.answer();
    await expect(q.start).resolves.toBe(true);
    expect(loaded()).toBe('Q');
  });
});

describe('a press outside the app', () => {
  it('Android: a play of a book in error is followed, once it ended the start', async () => {
    Platform.OS = 'android';
    await loadP();
    report('error');
    const q = await startQ('place');
    mockEngine.playAsked?.();
    // Its spinner and its stall watchdog, not an error held over a stream that hangs.
    report('loading');
    expect(store().snapshot.state).toBe('loading');
    q.answer();
    await expect(q.start).resolves.toBe(false);
    expect(loaded()).toBe('P');
  });

  it('iOS: a play from the lock screen or CarPlay of a book paused before the start', async () => {
    await loadP();
    const q = await startQ('item');
    report('playing');
    q.answer();
    await expect(q.start).resolves.toBe(false);
    expect(loaded()).toBe('P');
  });

  it('web: a play from the media keys', async () => {
    Platform.OS = 'web';
    await loadP();
    const q = await startQ('item');
    mockEngine.remotePlay?.();
    report('playing');
    q.answer();
    await expect(q.start).resolves.toBe(false);
    expect(loaded()).toBe('P');
  });

  it("casting: a play from the TV's own controls", async () => {
    Platform.OS = 'android';
    mockSvc.isCasting.mockReturnValue(true);
    await loadP();
    const q = await startQ('item');
    report('playing');
    q.answer();
    await expect(q.start).resolves.toBe(false);
    expect(loaded()).toBe('P');
  });

  it('casting: a pause in the app loads the start paused, never pausing it by hand first', async () => {
    mockSvc.isCasting.mockReturnValue(true);
    await loadP('playing');
    const q = await startQ('item');
    await store().toggle();
    report('paused');
    q.answer();
    await q.start;
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).not.toHaveBeenCalled();
    // The receiver took P's pause, then Q's once the queue landed: none in between.
    const order = mockSvc.pause.mock.invocationCallOrder;
    expect(order).toHaveLength(2);
    expect(order[1]).toBeGreaterThan(mockSvc.load.mock.invocationCallOrder[0]);
  });

  it.each(['android', 'ios'] as const)('%s: a pause from a headset holds it paused', async (on) => {
    Platform.OS = on;
    await loadP('playing');
    const q = await startQ('item');
    if (on === 'android') mockEngine.pauseAsked?.();
    report('paused');
    q.answer();
    await q.start;
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).not.toHaveBeenCalled();
  });

  it('the sleep timer running out holds it paused', async () => {
    await loadP('playing');
    const q = await startQ('item');
    await store().pause();
    report('paused');
    q.answer();
    await q.start;
    expect(mockSvc.play).not.toHaveBeenCalled();
  });
});

describe('a pause outside the app on Android (fe#723)', () => {
  it('holds a start whose book is on its way into the engine', async () => {
    Platform.OS = 'android';
    await loadP('playing');
    let land!: () => void;
    mockSvc.load.mockImplementationOnce(() => new Promise<void>((resolve) => (land = resolve)));
    const q = await startQ('item');
    q.answer();
    await flush();
    expect(mockSvc.load).toHaveBeenCalledTimes(1);
    tellOutsidePress('pause');
    await flush();
    expect(store().snapshot.state).toBe('paused');
    land();
    await q.start;
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).not.toHaveBeenCalled();
  });

  it('is over once Play is pressed there too, before that book has landed', async () => {
    Platform.OS = 'android';
    await loadP('playing');
    let land!: () => void;
    mockSvc.load.mockImplementationOnce(() => new Promise<void>((resolve) => (land = resolve)));
    const q = await startQ('item');
    q.answer();
    await flush();
    tellOutsidePress('pause');
    await flush();
    mockEngine.playAsked?.();
    await flush();
    expect(store().snapshot.state).toBe('loading');
    land();
    await q.start;
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).toHaveBeenCalledTimes(1);
  });

  // Media3 presses play itself as the car's load lands (the play it waits on): no press.
  it("holds a car's start that was paused while its book was looked up", async () => {
    Platform.OS = 'android';
    await loadP('playing');
    let land!: () => void;
    mockSvc.load.mockImplementationOnce(() => new Promise<void>((resolve) => (land = resolve)));
    const start = startBookInPlace(at('Q'), {}, { wanted: () => true });
    await store().toggle();
    await flush();
    expect(mockSvc.load).toHaveBeenCalledTimes(1);
    mockEngine.playAsked?.();
    land();
    await start;
    expect(loaded()).toBe('Q');
    expect(mockSvc.play).not.toHaveBeenCalled();
    expect(store().snapshot.state).toBe('paused');
  });

  it('of a playing book is left to its engine, which reports it', async () => {
    Platform.OS = 'android';
    await loadP('playing');
    mockSvc.pause.mockClear();
    tellOutsidePress('pause');
    await flush();
    expect(mockSvc.pause).not.toHaveBeenCalled();
  });
});

describe('the loaded book under a start that comes to nothing', () => {
  it('asks for a newer place on its next play, as before the start left it', async () => {
    const now = jest.spyOn(Date, 'now');
    const pickedUp = jest.fn();
    const off = onPickedUpAgain(pickedUp);
    try {
      await loadP();
      const later = Date.now() + 10 * 60_000;
      now.mockImplementation(() => later);
      const q = await startQ('place');
      await store().toggle();
      expect(pickedUp).toHaveBeenCalledTimes(1);
      q.answer();
      await q.start;
    } finally {
      off();
      now.mockRestore();
    }
  });

  it('asks for it too when the play is only reported (iOS: the lock screen, CarPlay)', async () => {
    const now = jest.spyOn(Date, 'now');
    const pickedUp = jest.fn();
    const off = onPickedUpAgain(pickedUp);
    try {
      await loadP();
      const later = Date.now() + 10 * 60_000;
      now.mockImplementation(() => later);
      const q = await startQ('place');
      report('playing');
      expect(pickedUp).toHaveBeenCalledTimes(1);
      q.answer();
      await expect(q.start).resolves.toBe(false);
    } finally {
      off();
      now.mockRestore();
    }
  });

  it('looks its place up again on Retry, never playing it from 0', async () => {
    // P's place could not be read: it shows its error, with nothing loaded in the engine.
    mockPlace.mockResolvedValueOnce({ kind: 'failed' });
    await store().playBook('c1', 2, book('P'));
    expect(store().snapshot.state).toBe('error');
    mockSvc.load.mockClear();
    const q = await startQ('place');
    mockPlace.mockResolvedValueOnce({
      kind: 'progress',
      progress: { position: 700, finished: false, version: 0, updated_at: '2026-01-01T00:00:00Z' },
    });
    await store().retry();
    q.answer();
    await expect(q.start).resolves.toBe(false);
    expect(loaded()).toBe('P');
    expect(mockSvc.load).toHaveBeenCalledTimes(1);
    expect(mockSvc.load.mock.calls[0].slice(1, 3)).toEqual([0, 700]);
  });
});

describe("a start whose place can't be read, while the engine is emptied for its error", () => {
  const place = {
    kind: 'progress',
    progress: { position: 700, finished: false, version: 0, updated_at: '2026-01-01T00:00:00Z' },
  };

  // It showed the loaded book until then, whose play was lost: Q's error took the player after it,
  // with a Retry that loaded Q at the loaded book's place.
  it('is the book a press plays, at its own place', async () => {
    await loadP('playing');
    let emptied!: () => void;
    mockSvc.reset.mockClear();
    mockSvc.reset.mockImplementationOnce(() => new Promise<void>((r) => (emptied = r)));
    mockPlace.mockResolvedValueOnce({ kind: 'failed' });
    const q = startBookInPlace(at('Q'));
    await flush();
    expect(mockSvc.reset).toHaveBeenCalled();
    expect(loaded()).toBe('Q');
    expect(store().snapshot.state).toBe('error');
    // P plays on until the engine is empty: nothing of it is Q's.
    mockSave.mockClear();
    report('playing', 55);
    expect(store().snapshot).toMatchObject({ state: 'error', position: 0 });
    let answer!: () => void;
    mockPlace.mockImplementationOnce(() => new Promise((r) => (answer = () => r(place))));
    const pressed = store().toggle();
    await flush();
    mockEngine.push({ state: 'idle', trackIndex: 0, position: 0, duration: 0, rate: 1 });
    emptied();
    await q;
    answer();
    await pressed;
    expect(loaded()).toBe('Q');
    expect(store().snapshot.state).toBe('playing');
    expect(mockSvc.load.mock.calls.map((c) => c.slice(1, 3))).toEqual([[0, 700]]);
    expect(mockSave).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ position: 55 }),
    );
  });

  // The car sync writes the book a headset's Play resumes as the player's book changes: it named P.
  it('leaves no other book for a headset to resume', async () => {
    await loadP('playing');
    mockSvc.reportedBook.mockReturnValue(at('P'));
    mockSvc.getSnapshot.mockReturnValue({ state: 'playing' });
    let emptied!: () => void;
    mockSvc.reset.mockImplementationOnce(() => new Promise<void>((r) => (emptied = r)));
    mockPlace.mockResolvedValueOnce({ kind: 'failed' });
    const named: unknown[] = [];
    const stop = usePlayer.subscribe(() => void named.push(engineOtherBook()));
    const q = startBookInPlace(at('Q'));
    await flush();
    stop();
    expect(loaded()).toBe('Q');
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((book) => book !== null)).toEqual([]);
    expect(engineOtherBook()).toBeNull();
    mockSvc.reportedBook.mockReturnValue(null);
    mockSvc.getSnapshot.mockReset();
    emptied();
    await q;
  });

  it('gives way to a later start, whose book stays', async () => {
    await loadP();
    let emptied!: () => void;
    mockSvc.reset.mockImplementationOnce(() => new Promise<void>((r) => (emptied = r)));
    mockPlace.mockResolvedValueOnce({ kind: 'failed' });
    const q = startBookInPlace(at('Q'));
    await flush();
    const r = startBookInPlace(at('R'));
    await flush();
    emptied();
    await Promise.all([q, r]);
    expect(loaded()).toBe('R');
    expect(store().snapshot.state).toBe('playing');
  });
});

// fe#729: the page and the dock said 0:00 and 0% of a book the listener was far into.
describe("a start whose place can't be read, of a book this device has a row of", () => {
  const row = {
    library_id: 2,
    path: 'P',
    position: 700,
    duration: 1000,
    finished: false,
    playback_speed: 1,
    version: 3,
    device_id: 'tablet',
    updated_at: '2026-01-01T00:00:00Z',
  };
  const shown = () => selectBookPosition(atShownPlace(store()));
  /** P's place could not be read. */
  async function failP() {
    queryClient.setQueryDefaults(['progress'], { gcTime: Infinity });
    mockPlace.mockResolvedValueOnce({ kind: 'failed' });
    await store().playBook('c1', 2, book('P'));
    expect(store().snapshot.state).toBe('error');
    mockSave.mockClear();
    mockSvc.load.mockClear();
    mockSvc.seekTo.mockClear();
    mockSvc.skipToTrack.mockClear();
  }

  it('shows the last place known, from its own row or the list, and saves none of it', async () => {
    queryClient.setQueryData(qk.allProgress('c1'), [{ ...row, path: 'Other' }, row]);
    await failP();
    expect(shown()).toBe(700);
    queryClient.setQueryData(qk.progress('c1', 2, 'P'), { ...row, position: 650 });
    await failP();
    expect(shown()).toBe(650);
    // The snapshot, which the saves read, holds no place.
    expect(selectBookPosition(store())).toBe(0);
    await store().stop();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('is not what Retry loads, which is asked for again', async () => {
    queryClient.setQueryData(qk.allProgress('c1'), [row]);
    await failP();
    mockPlace.mockResolvedValueOnce({ kind: 'progress', progress: { ...row, position: 900 } });
    await store().retry();
    expect(mockSvc.load.mock.calls.map((c) => c.slice(1, 3))).toEqual([[0, 900]]);
    report('playing', 900);
    expect(shown()).toBe(900);
  });

  // fe#734: no save holds a 0:00, so Retry found the place before it.
  it('loads the start when the listener chose it, whatever the server holds', async () => {
    queryClient.setQueryData(qk.allProgress('c1'), [row]);
    await failP();
    await store().seekBook(0);
    mockPlace.mockClear();
    await store().retry();
    expect(mockPlace).not.toHaveBeenCalled();
    expect(mockSvc.load.mock.calls.map((c) => c.slice(1, 3))).toEqual([[0, 0]]);
    report('playing', 0);
    expect(shown()).toBe(0);
  });

  // Counted from the last known place, a skip saved over a newer one of another device's.
  it.each([
    ['known', [row]],
    ['not known either', []],
  ])('moves and saves nothing on a skip, the last place %s', async (_, rows) => {
    queryClient.setQueryData(qk.allProgress('c1'), rows);
    await failP();
    const before = store().snapshot;
    await store().skipSeconds(30);
    await store().skipSeconds(-30);
    stepSegment(store(), 1);
    stepSegment(store(), -1);
    runTrackKey(store(), 1);
    mockEngine.remoteSeek!(30, true);
    await flush();
    expect(store().snapshot).toBe(before);
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockSvc.seekTo).not.toHaveBeenCalled();
    expect(mockSvc.skipToTrack).not.toHaveBeenCalled();
    // Still Retry's to read.
    mockPlace.mockResolvedValueOnce({ kind: 'progress', progress: { ...row, position: 900 } });
    await store().retry();
    report('playing', 900);
    await store().skipSeconds(30);
    expect(mockSvc.seekTo).toHaveBeenLastCalledWith(930, 0);
  });

  it('goes to a place the listener chooses, the start included, and skips count from there', async () => {
    queryClient.setQueryData(qk.allProgress('c1'), [row]);
    for (const [chosen, back] of [
      [200, 230],
      [0, 30],
    ]) {
      await failP();
      await store().seekBook(chosen);
      expect(shown()).toBe(chosen);
      await store().skipSeconds(30);
      expect(shown()).toBe(back);
    }
  });

  it('takes no move of the book the engine is being emptied of', async () => {
    queryClient.setQueryData(qk.allProgress('c1'), [row]);
    mockSvc.reset.mockImplementationOnce(async () => mockEngine.remoteMove!(0, 50));
    await failP();
    await flush();
    expect(shown()).toBe(700);
    expect(mockSave).not.toHaveBeenCalled();
  });

  // Previous over files sharing a start, a skip and the scrubber without a whole-book length.
  it('is the file a move within the file goes to', async () => {
    const file = (n: number, duration: number) => ({
      rel_path: `P/${n}.mp3`,
      seq: n,
      duration,
      format: 'mp3',
      size: 1,
    });
    const chapters = {
      library_id: 2,
      path: 'P',
      duration: 1000,
      is_folder: true,
      files: [file(1, 600), file(2, 400)],
      chapters: [],
    };
    queryClient.setQueryDefaults(['progress'], { gcTime: Infinity });
    queryClient.setQueryData(qk.allProgress('c1'), [row]);
    mockPlace.mockResolvedValueOnce({ kind: 'failed' });
    await store().playBook('c1', 2, book('P'), chapters);
    expect(store().landingPlace()).toEqual({ trackIndex: 1, position: 100 });
    await store().seekInTrack(0);
    expect(store().landingPlace()).toEqual({ trackIndex: 1, position: 0 });
    expect(shown()).toBe(600);
  });

  // Files of unknown length share a start: the seek bar's place there is the shown file's.
  it('is the file a seek to seconds two files share goes to', async () => {
    const file = (n: number, duration: number) => ({
      rel_path: `P/${n}.mp3`,
      seq: n,
      duration,
      format: 'mp3',
      size: 1,
    });
    const chapters = {
      library_id: 2,
      path: 'P',
      duration: 1000,
      is_folder: true,
      files: [file(1, 0), file(2, 1000)],
      chapters: [],
    };
    await store().playBook('c1', 2, book('P'), chapters, 0);
    // As a failed lookup leaves it, the place last known in the second file.
    store().nowPlaying!.unreadPlace = { trackIndex: 1, position: 40 };
    usePlayer.setState({
      snapshot: { state: 'error', trackIndex: 0, position: 0, duration: 0, rate: 1 },
    });
    await store().seekBook(0);
    expect(store().landingPlace().trackIndex).toBe(1);
  });

  // The palette's or the sheet's "End of chapter", and the reader beside the player.
  it('is where a chapter timer counts from, and what a reader follows', async () => {
    const chapters = {
      library_id: 2,
      path: 'P',
      duration: 1000,
      is_folder: false,
      files: [],
      chapters: [0, 500].map((start, index) => ({
        index,
        title: `Chapter ${index + 1}`,
        file_index: 0,
        file_path: 'P',
        start,
        end: start + 500,
        book_offset: start,
      })),
    };
    queryClient.setQueryDefaults(['progress'], { gcTime: Infinity });
    queryClient.setQueryData(qk.allProgress('c1'), [row]);
    mockPlace.mockResolvedValueOnce({ kind: 'failed' });
    await store().playBook('c1', 2, book('P'), chapters);
    const timer = useSleepTimer.getState();
    try {
      timer.startChapterTimer({ allowEndOfBook: true });
      expect(useSleepTimer.getState()).toMatchObject({ pauseAtPosition: 1000, remaining: 300 });
      timer.tick();
      expect(useSleepTimer.getState().remaining).toBe(300);
    } finally {
      timer.cancel();
    }
    expect(narrationOf(store(), 'c1:2:P')).toMatchObject({ t: 700, playing: false });
  });

  // A download landed: swapped in, its files were loaded at 0:00, which a lock-screen play then
  // played and saved.
  it('keeps the download that lands for Retry, never loading it at the start', async () => {
    queryClient.setQueryData(qk.allProgress('c1'), [row]);
    await failP();
    const downloaded: DownloadEntry = {
      status: 'downloaded',
      connectionId: 'c1',
      libraryId: 2,
      path: 'P',
      title: 'P',
      progress: 1,
      bytes: 0,
      totalBytes: 0,
      manifest: {
        book: book('P'),
        chapters: null,
        files: [{ relPath: 'P', localUri: 'file:///P' }],
        coverUri: null,
        savedAt: '',
      },
    };
    try {
      useDownloads.setState({ entries: { 'c1:2:P': downloaded } });
      await flush();
      expect(mockSvc.load).not.toHaveBeenCalled();
      expect(shown()).toBe(700);
      mockPlace.mockResolvedValueOnce({ kind: 'progress', progress: { ...row, position: 900 } });
      await store().retry();
      expect(mockSvc.load.mock.calls.map((c) => c.slice(1, 3))).toEqual([[0, 900]]);
      expect(store().nowPlaying?.queue.tracks[0]).toMatchObject({ local: true });
    } finally {
      await store().stop();
      useDownloads.setState({ entries: {} });
    }
  });

  it('is none for a finished book, or one never started', async () => {
    queryClient.setQueryData(qk.allProgress('c1'), [{ ...row, finished: true }]);
    await failP();
    expect(shown()).toBe(0);
    queryClient.clear();
    await failP();
    expect(shown()).toBe(0);
  });
});

describe('a Retry whose place is still looked up', () => {
  const place = {
    kind: 'progress',
    progress: { position: 820, finished: false, version: 0, updated_at: '2026-01-01T00:00:00Z' },
  };
  /** P shows its error (its place could not be read), and a Retry asks for it again. */
  async function retrying() {
    mockPlace.mockResolvedValueOnce({ kind: 'failed' });
    await store().playBook('c1', 2, book('P'));
    expect(store().snapshot.state).toBe('error');
    mockSvc.load.mockClear();
    const answers: (() => void)[] = [];
    mockPlace.mockImplementation(() => new Promise((r) => answers.push(() => r(place))));
    const first = store().retry();
    await flush();
    return { first, answer: () => answers.forEach((a) => a()) };
  }

  it.each(['retry', 'toggle'] as const)('looks it up again on a second press (%s)', async (via) => {
    const { first, answer } = await retrying();
    const second = store()[via]();
    await flush();
    answer();
    await Promise.all([first, second]);
    // Never from where the error shows it (0, or the floor of the book before it), which would
    // then be saved over the real place.
    expect(mockSvc.load.mock.calls.map((c) => c.slice(1, 3))).toEqual([[0, 820]]);
  });

  it('is not ended by a headset, with nothing in the engine to play', async () => {
    Platform.OS = 'android';
    const { first, answer } = await retrying();
    mockEngine.playAsked?.();
    answer();
    await first;
    expect(mockSvc.load.mock.calls.map((c) => c.slice(1, 3))).toEqual([[0, 820]]);
  });
});

describe('two starts, the first one slow', () => {
  type Via = 'app' | 'car' | 'route';
  const start = (via: Via, path: string): Promise<unknown> => {
    if (via === 'app') return startBookInPlace(at(path));
    // The player route hands the store its book itself.
    if (via === 'route') return store().playBook('c1', 2, book(path));
    return startBookInPlace(at(path), {}, { wanted: () => true, superseded: () => false });
  };
  const from = ['app', 'car', 'route'] as const;
  const cases = (['item', 'place'] as const).flatMap((held) =>
    from
      .filter((q) => held === 'place' || q !== 'route')
      .flatMap((q) => from.map((r) => [held, q, r] as const)),
  );
  it.each(cases)('its %s: Q from the %s, then R from the %s: R stays', async (held, q, r) => {
    await loadP();
    let answer!: () => void;
    const wait = (value: unknown) =>
      new Promise((resolve) => {
        answer = () => resolve(value);
      });
    if (held === 'item') mockItem.mockImplementationOnce(() => wait(book('Q')));
    else mockPlace.mockImplementationOnce(() => wait({ kind: 'empty' }));
    const first = start(q, 'Q');
    await flush();
    await start(r, 'R');
    expect(loaded()).toBe('R');
    answer();
    const ended = await first;
    if (q !== 'route') expect(ended).toBe(false);
    expect(loaded()).toBe('R');
    expect(mockSvc.load).toHaveBeenCalledTimes(1);
    expect(store().snapshot.state).toBe('playing');
  });

  // An Up next entry from before its book moved: the server answers with the loaded book.
  it.each(['playing', 'paused'] as const)(
    'Q, then the loaded book (%s) by an old path: it stays',
    async (state) => {
      await loadP(state);
      const q = await startQ('place');
      mockItem.mockResolvedValueOnce(book('P'));
      await expect(startBookInPlace(at('P/part 1'))).resolves.toBe(true);
      q.answer();
      await expect(q.start).resolves.toBe(false);
      expect(loaded()).toBe('P');
      expect(store().snapshot.state).toBe('playing');
      expect(mockSvc.load).not.toHaveBeenCalled();
    },
  );

  it('says nothing of the first one when it fails after the second', async () => {
    await loadP();
    const q = await startQ('item');
    await startBookInPlace(at('R'));
    q.answer(new Error('offline'));
    await expect(q.start).resolves.toBe(false);
  });

  it('ends one its caller was still reading for, leaving the later one alone', async () => {
    await loadP();
    const earlier = startPressed();
    const q = await startQ('item');
    await expect(startBookInPlace(at('R'), {}, { press: earlier })).resolves.toBe(false);
    q.answer();
    await expect(q.start).resolves.toBe(true);
    expect(loaded()).toBe('Q');
  });

  it("an episode's Try again ends one of another episode still being read", async () => {
    queryClient.setQueryData(qk.server('c1'), { capabilities: { podcast_fetch: true } });
    const episode = (path: string) =>
      ({ ...book(path), episode: { show_path: 'Show', downloaded: false } }) as unknown as Book;
    let answer!: (b: Book) => void;
    mockItem.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const first = startBookInPlace(at('Show/Y'));
    await flush();
    requestEpisodeFetch(at('Show/X'), episode('Show/X'), {}, { retry: true });
    answer(episode('Show/Y'));
    await expect(first).resolves.toBe(false);
    expect(useEpisodeFetch.getState().pending?.target.path).toBe('Show/X');
    cancelEpisodeFetch();
  });

  it("a start of the player's own never ends the listener's", async () => {
    await loadP();
    const q = await startQ('item');
    expect(startUnderWay()).toBe(true);
    await startBookInPlace(at('N'), {}, { press: noPress() });
    expect(loaded()).toBe('N');
    q.answer();
    await expect(q.start).resolves.toBe(true);
    expect(loaded()).toBe('Q');
    expect(startUnderWay()).toBe(false);
  });
});

it('a start over before it reached the store leaves none counted as on its way', async () => {
  await loadP();
  const press = startPressed();
  await store().toggle();
  await store().playBook(
    'c1',
    2,
    book('Q'),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    press,
  );
  expect(loaded()).toBe('P');
  // A play asked for outside the app is still followed (`playAskedFromOutside`): with a start
  // counted for good, a book in error never was again.
  Platform.OS = 'android';
  report('error');
  mockEngine.playAsked?.();
  report('loading');
  expect(store().snapshot.state).toBe('loading');
});

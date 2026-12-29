const mockItem = jest.fn();
const mockChapters = jest.fn();
let mockClient: object | null;
jest.mock('@/api/connection-clients', () => ({ resolveClient: () => mockClient }));
jest.mock('@/api/provider', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/api-provider-mock').apiProviderMock({}),
);
// The device's network and its server's reachability; a test turns either off.
let mockDeviceOnline: boolean | undefined = true;
const mockFirstNetwork = jest.fn<Promise<boolean | undefined>, []>();
jest.mock('@/lib/device-online', () => ({
  isDeviceOnline: () => mockDeviceOnline,
  waitForDeviceOnline: () => mockFirstNetwork(),
}));
let mockReachable = true;
jest.mock('@/api/reachability', () => ({ isReachable: () => mockReachable }));
const mockPlayBook = jest.fn();
const mockSetRate = jest.fn();
const mockToggle = jest.fn();
// The book loaded in the player (its content key) and the engine's state; a test sets them.
let mockLoadedKey: string | null = null;
let mockEngineState = 'playing';
jest.mock('@/playback/store', () => ({
  usePlayer: {
    getState: () => ({
      // The loaded book as `selectIsLoaded` reads it: the key's connection, library and path.
      nowPlaying: mockLoadedKey
        ? {
            connectionId: mockLoadedKey.split(':')[0],
            libraryId: Number(mockLoadedKey.split(':')[1]),
            path: mockLoadedKey.split(':').slice(2).join(':'),
          }
        : null,
      playBook: (...a: unknown[]) => mockPlayBook(...a),
      setRate: (r: number) => mockSetRate(r),
      toggle: () => mockToggle(),
      snapshot: { state: mockEngineState },
    }),
  },
  selectBookKey: () => mockLoadedKey,
  selectIsTransportLive: () => mockEngineState === 'playing',
}));

// The place read a downloaded book's start begins beside its item and chapters.
const mockReadEarly = jest.fn();
jest.mock('@/playback/progress-sync', () => ({
  ...jest.requireActual('@/playback/progress-sync'),
  readPlaceEarly: (...a: unknown[]) => mockReadEarly(...a),
}));

const mockDrop = jest.fn();
jest.mock('./drop-started', () => ({ dropStartedBook: (...a: unknown[]) => mockDrop(...a) }));
const mockRequestFetch = jest.fn();
const mockCancelUnless = jest.fn();
const mockCancelOf = jest.fn();
let mockFetchStarting = true;
jest.mock('@/playback/episode-fetch', () => ({
  needsEpisodeFetch: jest.requireActual('@/playback/episode-fetch').needsEpisodeFetch,
  requestEpisodeFetch: (...a: unknown[]) => mockRequestFetch(...a),
  cancelEpisodeFetchUnless: (key: string) => mockCancelUnless(key),
  cancelEpisodeFetchOf: (key: string) => mockCancelOf(key),
  isEpisodeFetchStarting: () => mockFetchStarting,
}));

/* eslint-disable import/first */
import { queryClient } from '@/api/provider';
import { useDownloads } from '@/downloads/store';
import type { DownloadEntry } from '@/downloads/types';
import { resetProfilesForTests, useProfiles } from '@/stores/profiles';

import { engineTick, nativeTick, tickNatively } from '@/playback/engine-ticks';
import { overtaken, pausePressed, playPressed, startPressed } from '@/playback/latest-press';
import {
  FRESH_SOURCE_WAIT_MS,
  rememberRouteStart,
  READ_WAIT_MS,
  ROUTE_START_WAIT_MS,
  routeStartPressed,
  startBookInPlace,
  startsSettled,
  startUnderWay,
  takeRouteStart,
} from './start-book';
/* eslint-enable import/first */

const target = { connectionId: 'c1', libraryId: 2, path: 'Weir/Project Hail Mary' };

function downloadedEntry(): DownloadEntry {
  return {
    connectionId: 'c1',
    libraryId: 2,
    path: target.path,
    title: 'Project Hail Mary',
    status: 'downloaded',
    progress: 1,
    bytes: 0,
    totalBytes: 0,
    manifest: {
      book: { rel_path: target.path, title: 'From the download' } as never,
      chapters: { chapters: [], files: [], from: 'download' } as never,
      files: [],
      coverUri: null,
      savedAt: '2026-01-01T00:00:00.000Z',
    },
  };
}

beforeEach(() => {
  queryClient.clear();
  useDownloads.setState({ entries: {} });
  mockClient = {
    item: (...a: unknown[]) => mockItem(...a),
    chapters: (...a: unknown[]) => mockChapters(...a),
  };
  mockItem.mockReset().mockResolvedValue({ rel_path: target.path });
  mockChapters.mockReset().mockResolvedValue({ chapters: [], files: [] });
  mockPlayBook.mockReset().mockResolvedValue(undefined);
  mockSetRate.mockReset();
  mockToggle.mockReset().mockResolvedValue(undefined);
  mockLoadedKey = null;
  mockEngineState = 'playing';
  mockDrop.mockReset().mockResolvedValue(undefined);
  mockReadEarly.mockReset();
  mockRequestFetch.mockReset();
  mockCancelUnless.mockReset();
  mockCancelOf.mockReset();
  mockFetchStarting = true;
});

/** Until `fn` has been called (a start reaches its reads after a few awaits). */
async function asked(fn: jest.Mock) {
  for (let i = 0; i < 50 && fn.mock.calls.length === 0; i++) await Promise.resolve();
}

describe('startBookInPlace', () => {
  it("refuses another person's book before fetching anything (the car's old items)", async () => {
    try {
      useProfiles.setState({
        hydrated: true,
        profiles: [
          { id: 'sam', name: 'Sam', connectionIds: ['c9'] },
          { id: 'alex', name: 'Alex', connectionIds: ['c1'] },
        ],
        activeProfileId: 'sam',
      });
      await expect(startBookInPlace(target)).resolves.toBe(false);
      expect(mockItem).not.toHaveBeenCalled();
      expect(mockPlayBook).not.toHaveBeenCalled();
    } finally {
      resetProfilesForTests();
    }
  });

  it('plays the book with its item and chapters, from the saved place', async () => {
    await expect(startBookInPlace(target)).resolves.toBe(true);
    expect(mockItem).toHaveBeenCalledWith(2, target.path, expect.anything());
    expect(mockPlayBook).toHaveBeenCalledWith(
      'c1',
      2,
      { rel_path: target.path },
      { chapters: [], files: [] },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Number),
      expect.any(Number),
    );
    // The resume lookup restores the saved speed itself.
    expect(mockSetRate).not.toHaveBeenCalled();
  });

  it('takes the book it starts off Up next, as Play now does (PLAYER-04)', async () => {
    await expect(startBookInPlace(target)).resolves.toBe(true);
    expect(mockDrop).toHaveBeenCalledWith('c1', 2, target.path, target.path);
  });

  it('drops both the book and the path it was asked for when the server moved it (#122)', async () => {
    // A queue entry that is no longer exactly a book (a part path the server now resolves
    // to the book folder) must leave Up next too once the book it names has started.
    mockItem.mockResolvedValue({ rel_path: 'Folder' });
    await expect(startBookInPlace({ ...target, path: 'Folder/Part 1' })).resolves.toBe(true);
    expect(mockDrop).toHaveBeenCalledWith('c1', 2, 'Folder', 'Folder/Part 1');
  });

  // fe#147: a stale Up next entry (a part path) of the book already loaded, asked for from
  // a tablet's Play now or the car, must not load the book a second time.
  describe('a path the server resolves to the book already loaded', () => {
    const part = { ...target, path: 'Folder/Part 1' };
    beforeEach(() => {
      mockItem.mockResolvedValue({ rel_path: 'Folder' });
      mockLoadedKey = 'c1:2:Folder';
    });

    it('plays on, never a second start, and takes both paths off Up next', async () => {
      await expect(startBookInPlace(part)).resolves.toBe(true);
      expect(mockPlayBook).not.toHaveBeenCalled();
      expect(mockToggle).not.toHaveBeenCalled();
      expect(mockDrop).toHaveBeenCalledWith('c1', 2, 'Folder', 'Folder/Part 1');
    });

    it('plays a paused one', async () => {
      mockEngineState = 'paused';
      await expect(startBookInPlace(part)).resolves.toBe(true);
      expect(mockPlayBook).not.toHaveBeenCalled();
      expect(mockToggle).toHaveBeenCalledTimes(1);
    });

    it.each(['ended', 'error'])('starts a book that has %s again', async (state) => {
      mockEngineState = state;
      await expect(startBookInPlace(part)).resolves.toBe(true);
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
    });

    it('leaves it paused when it was paused since', async () => {
      let answer: (v: unknown) => void = () => undefined;
      mockItem.mockReturnValueOnce(new Promise((r) => (answer = r)));
      const start = startBookInPlace(part);
      await asked(mockItem);
      pausePressed();
      mockEngineState = 'paused';
      answer({ rel_path: 'Folder' });
      await expect(start).resolves.toBe(true);
      expect(mockToggle).not.toHaveBeenCalled();
    });

    it('starts as asked when the start names a place', async () => {
      await expect(startBookInPlace(part, { position: 30 })).resolves.toBe(true);
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
    });

    it('starts the book when another one is loaded', async () => {
      mockLoadedKey = 'c1:2:Other';
      await expect(startBookInPlace(part)).resolves.toBe(true);
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves Up next alone when the book does not start', async () => {
    mockClient = null;
    await expect(startBookInPlace(target)).resolves.toBe(false);
    mockClient = { item: () => Promise.reject(new Error('offline')), chapters: mockChapters };
    await expect(startBookInPlace(target)).rejects.toThrow();
    expect(mockDrop).not.toHaveBeenCalled();
  });

  it('starts at a given place, at the speed the caller passes, from the start', async () => {
    await expect(startBookInPlace(target, { position: 1234, speed: 1.25 })).resolves.toBe(true);
    expect(mockPlayBook).toHaveBeenCalledWith(
      'c1',
      2,
      expect.anything(),
      expect.anything(),
      1234,
      undefined,
      1.25,
      undefined,
      undefined,
      expect.any(Number),
      expect.any(Number),
    );
    // Not a second speed change once the book is already playing (an audible flip).
    expect(mockSetRate).not.toHaveBeenCalled();
  });

  it('starts at a file by index, for a book whose durations are unknown', async () => {
    await startBookInPlace(target, { track: 2 });
    expect(mockPlayBook).toHaveBeenCalledWith(
      'c1',
      2,
      expect.anything(),
      expect.anything(),
      undefined,
      2,
      undefined,
      undefined,
      undefined,
      expect.any(Number),
      expect.any(Number),
    );
  });

  it('does nothing when the connection is gone', async () => {
    mockClient = null;
    await expect(startBookInPlace(target)).resolves.toBe(false);
    expect(mockPlayBook).not.toHaveBeenCalled();
  });

  // Phase 6: a downloaded book starts from its download, with no server: CarPlay (and any
  // other caller) can start it offline, and while its connection's token failed to hydrate.
  it('starts a downloaded book from its download, offline and with its connection gone', async () => {
    mockClient = null;
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    await expect(startBookInPlace(target)).resolves.toBe(true);
    expect(mockItem).not.toHaveBeenCalled();
    expect(mockChapters).not.toHaveBeenCalled();
    expect(mockPlayBook).toHaveBeenCalledWith(
      'c1',
      2,
      { rel_path: target.path, title: 'From the download' },
      { chapters: [], files: [], from: 'download' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Number),
      expect.any(Number),
    );
  });

  it("starts a downloaded book with its server's item and chapters when it answers", async () => {
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    mockChapters.mockResolvedValue({ chapters: [{ title: 'Ch 1' }], files: [] });
    await expect(startBookInPlace(target)).resolves.toBe(true);
    expect(mockPlayBook).toHaveBeenCalledWith(
      'c1',
      2,
      { rel_path: target.path },
      { chapters: [{ title: 'Ch 1' }], files: [] },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Number),
      expect.any(Number),
    );
  });

  it("starts a downloaded book from its download's copy when the server fails or is slow", async () => {
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    mockChapters.mockRejectedValueOnce(new TypeError('Network request failed'));
    await expect(startBookInPlace(target)).resolves.toBe(true);
    expect(mockPlayBook).toHaveBeenLastCalledWith(
      'c1',
      2,
      { rel_path: target.path, title: 'From the download' },
      { chapters: [], files: [], from: 'download' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Number),
      expect.any(Number),
    );

    queryClient.clear();
    jest.useFakeTimers();
    try {
      mockItem.mockImplementationOnce(() => new Promise(() => {})); // a server that never answers
      const starting = startBookInPlace(target);
      await jest.advanceTimersByTimeAsync(FRESH_SOURCE_WAIT_MS);
      await expect(starting).resolves.toBe(true);
      expect(mockPlayBook).toHaveBeenLastCalledWith(
        'c1',
        2,
        { rel_path: target.path, title: 'From the download' },
        { chapters: [], files: [], from: 'download' },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        expect.any(Number),
        expect.any(Number),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  // FE-ANDROID-3: on a frozen server a car's start of a downloaded book waited for its item
  // and chapters, then for its place: two waits of 3 s. The place is read beside them.
  it("reads a downloaded book's place beside its item and chapters, in the one wait", async () => {
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    mockItem.mockImplementationOnce(() => new Promise(() => {}));
    jest.useFakeTimers();
    try {
      const starting = startBookInPlace(target);
      await Promise.resolve();
      // Asked at once, before the item and chapters answer (they never do here).
      expect(mockReadEarly).toHaveBeenCalledWith(mockClient, 'c1', 2, target.path);
      expect(mockPlayBook).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(FRESH_SOURCE_WAIT_MS);
      await expect(starting).resolves.toBe(true);
      expect(mockReadEarly).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads no place early for a streamed book, a start at a given place, or with no one to ask', async () => {
    await startBookInPlace(target);
    expect(mockReadEarly).not.toHaveBeenCalled();
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    await startBookInPlace(target, { position: 30 });
    await startBookInPlace(target, { track: 1 });
    expect(mockReadEarly).not.toHaveBeenCalled();
    try {
      mockReachable = false;
      await startBookInPlace(target);
      expect(mockReadEarly).not.toHaveBeenCalled();
    } finally {
      mockReachable = true;
    }
  });

  it('chooses the manifest on a cold offline car start and abandons the wait if another book starts', async () => {
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    mockDeviceOnline = undefined;
    try {
      mockFirstNetwork.mockResolvedValueOnce(false);
      await expect(startBookInPlace(target)).resolves.toBe(true);
      expect(mockPlayBook.mock.calls[0][2].title).toBe('From the download');
      expect(mockReadEarly).not.toHaveBeenCalled();
      expect(mockItem).not.toHaveBeenCalled();
      let answer!: (online: boolean) => void;
      mockFirstNetwork.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      const waiting = startBookInPlace(target);
      await startBookInPlace({ ...target, path: 'Other' });
      answer(true);
      await expect(waiting).resolves.toBe(false);
      expect(mockPlayBook).toHaveBeenCalledTimes(2);
    } finally {
      mockDeviceOnline = true;
    }
  });

  // fe#468: the same book asked again from another place while the first start waited for
  // the network: the later start is the one that plays, never both, and the first ends as it
  // does (its caller asked for this book: Previously on's resume never says it failed).
  it('gives way to a start of the same book from another place made during the network wait', async () => {
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    mockDeviceOnline = undefined;
    try {
      let answer!: (online: boolean | undefined) => void;
      const reading = new Promise<boolean | undefined>((resolve) => {
        answer = resolve;
      });
      mockFirstNetwork.mockImplementation(() => reading);
      const waiting = startBookInPlace(target);
      const elsewhere = startBookInPlace(target, { position: 60 });
      expect(elsewhere).not.toBe(waiting);
      answer(undefined);
      await expect(waiting).resolves.toBe(true);
      await expect(elsewhere).resolves.toBe(true);
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
      // The later start's place (`playBook`'s fifth argument).
      expect(mockPlayBook.mock.calls[0][4]).toBe(60);
    } finally {
      mockDeviceOnline = true;
      mockFirstNetwork.mockReset();
    }
  });

  // The same start asked again after another book's, all during the wait: the same key, but
  // a new start (the first is no longer the last tap), so the book plays once.
  it('plays a book once when it is asked again after another book during the network wait', async () => {
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    mockDeviceOnline = undefined;
    try {
      let answer!: (online: boolean | undefined) => void;
      const reading = new Promise<boolean | undefined>((resolve) => {
        answer = resolve;
      });
      mockFirstNetwork.mockImplementation(() => reading);
      const first = startBookInPlace(target);
      await startBookInPlace({ ...target, path: 'Other' });
      const again = startBookInPlace(target);
      expect(again).not.toBe(first);
      answer(undefined);
      await expect(first).resolves.toBe(true);
      await expect(again).resolves.toBe(true);
      // The other book once, then this one once.
      expect(mockPlayBook).toHaveBeenCalledTimes(2);
    } finally {
      mockDeviceOnline = true;
      mockFirstNetwork.mockReset();
    }
  });

  // The store still asks the place while the network is unknown: begun here, its wait runs
  // beside the start instead of after it (a car's 10 s for a start).
  it('reads the place early from the download while the network stays unknown', async () => {
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    mockDeviceOnline = undefined;
    try {
      mockFirstNetwork.mockResolvedValueOnce(undefined);
      await expect(startBookInPlace(target)).resolves.toBe(true);
      expect(mockPlayBook.mock.calls[0][2].title).toBe('From the download');
      expect(mockItem).not.toHaveBeenCalled();
      expect(mockReadEarly).toHaveBeenCalledWith(mockClient, 'c1', 2, target.path);
    } finally {
      mockDeviceOnline = true;
    }
  });

  // iPhone airplane mode: Play on a downloaded book spun while the server was asked.
  it('starts a downloaded book from its download at once when there is no one to ask', async () => {
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    const fromDownload = [
      'c1',
      2,
      { rel_path: target.path, title: 'From the download' },
      { chapters: [], files: [], from: 'download' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ];
    try {
      mockDeviceOnline = false;
      await expect(startBookInPlace(target)).resolves.toBe(true);
      expect(mockPlayBook).toHaveBeenLastCalledWith(
        ...fromDownload,
        expect.any(Number),
        expect.any(Number),
      );
      mockDeviceOnline = true;
      mockReachable = false;
      await expect(startBookInPlace(target)).resolves.toBe(true);
      expect(mockPlayBook).toHaveBeenLastCalledWith(
        ...fromDownload,
        expect.any(Number),
        expect.any(Number),
      );
      expect(mockItem).not.toHaveBeenCalled();
      expect(mockChapters).not.toHaveBeenCalled();
    } finally {
      mockDeviceOnline = true;
      mockReachable = true;
    }
  });

  it('joins a start of the same book already on its way, never a second one (8b-1, D2)', async () => {
    let answer: (v: unknown) => void = () => undefined;
    mockItem.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const first = startBookInPlace(target);
    // A second tap while the item is looked up: the same start.
    expect(startBookInPlace(target)).toBe(first);
    // Another place in the same book is its own start.
    const elsewhere = startBookInPlace(target, { position: 60 });
    expect(elsewhere).not.toBe(first);
    await asked(mockItem);
    answer({ rel_path: target.path });
    await expect(first).resolves.toBe(true);
    await elsewhere;
    // The last tap's place is the one it starts from.
    expect(mockPlayBook.mock.calls.map((c) => c[4])).toEqual([60]);
    // Settled: a tap afterwards starts it again.
    await startBookInPlace(target);
    expect(mockPlayBook).toHaveBeenCalledTimes(2);
  });

  it('starts a book again when another book was started after it: the last tap wins', async () => {
    let answer: (v: unknown) => void = () => undefined;
    mockItem.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const first = startBookInPlace(target);
    // Story B, then A again while A's first start is still on its way: B's tap ended that one,
    // so joining it would drop the last tap.
    const other = startBookInPlace({ ...target, path: 'Other/Story' });
    const again = startBookInPlace(target);
    expect(again).not.toBe(first);
    await asked(mockItem);
    answer({ rel_path: target.path });
    await Promise.all([first, other, again]);
    // Only the last of the three loads anything, and the first ends as that one does.
    expect(mockPlayBook).toHaveBeenCalledTimes(1);
    await expect(Promise.all([first, other, again])).resolves.toEqual([true, false, true]);
    // Settled: the replaced start left no entry behind; a tap now is a fresh start.
    await startBookInPlace(target);
    expect(mockPlayBook).toHaveBeenCalledTimes(2);
  });

  // fe#716: the paused start would load over the book started after the pause.
  it('a start paused since loads nothing over one asked for after it', async () => {
    let answer: (v: unknown) => void = () => undefined;
    mockItem.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const first = startBookInPlace(target);
    await asked(mockItem);
    pausePressed();
    mockItem.mockResolvedValue({ rel_path: 'Other' });
    await startBookInPlace({ ...target, path: 'Other' });
    answer({ rel_path: target.path });
    await expect(first).resolves.toBe(false);
    expect(mockPlayBook.mock.calls.map((c) => c[2])).toEqual([{ rel_path: 'Other' }]);
  });

  it('joins a start that fails, then lets the next one try again', async () => {
    let fail: (e: Error) => void = () => undefined;
    mockChapters.mockImplementationOnce(() => new Promise((_, r) => (fail = r)));
    const first = startBookInPlace(target);
    const again = startBookInPlace(target);
    await asked(mockChapters);
    fail(new Error('offline'));
    await expect(first).rejects.toThrow('offline');
    await expect(again).rejects.toThrow('offline');
    await expect(startBookInPlace(target)).resolves.toBe(true);
  });

  // FE-13: a car play whose native wait ran out while a slow server held its start.
  it('a start no longer wanted when its book is read starts nothing', async () => {
    let wanted = true;
    let answer: (v: unknown) => void = () => undefined;
    mockItem.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const start = startBookInPlace(target, {}, { wanted: () => wanted });
    await asked(mockItem);
    wanted = false;
    answer({ rel_path: target.path });
    await expect(start).resolves.toBe(false);
    expect(mockPlayBook).not.toHaveBeenCalled();
  });

  it('hands the check on to playBook, which asks it again before it plays', async () => {
    const wanted = () => true;
    await startBookInPlace(target, {}, { wanted });
    expect(mockPlayBook.mock.calls[0][7]).toBe(wanted);
  });

  // fe#350: a car play another play replaced (the car's tap on the loaded book) loads nothing.
  it('hands playBook the replaced check too', async () => {
    const wanted = () => true;
    const superseded = () => false;
    await startBookInPlace(target, {}, { wanted, superseded });
    expect(mockPlayBook.mock.calls[0][8]).toBe(superseded);
  });

  it("never joins a start that may be called off with one that may not (the car's and a tap)", async () => {
    let answer: (v: unknown) => void = () => undefined;
    mockItem.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const car = startBookInPlace(target, {}, { wanted: () => false });
    const tap = startBookInPlace(target);
    expect(tap).not.toBe(car);
    await asked(mockItem);
    answer({ rel_path: target.path });
    await expect(car).resolves.toBe(false);
    await expect(tap).resolves.toBe(true);
    expect(mockPlayBook).toHaveBeenCalledTimes(1);
  });

  // fe#723: with the screen off on Android nothing ends a server's silence, and the end of the
  // loaded book waited for this start for good.
  it('is waited for no longer than its reads may take, and still starts once they answer', async () => {
    jest.useFakeTimers();
    try {
      let answer!: (book: unknown) => void;
      mockItem.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      let land!: () => void;
      mockPlayBook.mockReturnValueOnce(new Promise<void>((resolve) => (land = resolve)));
      const asks = jest.fn();
      tickNatively(asks);
      const started = startBookInPlace(target);
      expect(asks).toHaveBeenLastCalledWith(READ_WAIT_MS);
      const settled = jest.fn();
      void startsSettled().then(settled);
      // No JS timer and no engine event: the native tick alone.
      jest.setSystemTime(Date.now() + READ_WAIT_MS);
      nativeTick();
      expect(startUnderWay()).toBe(false);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(settled).toHaveBeenCalledWith(true);
      answer({ rel_path: target.path });
      await asked(mockPlayBook);
      land();
      await expect(started).resolves.toBe(true);
    } finally {
      tickNatively(() => {});
      jest.useRealTimers();
    }
  });

  it('leaves a later start of the same book on its way when its own wait runs out', async () => {
    jest.useFakeTimers();
    try {
      const lands: (() => void)[] = [];
      const held = () => new Promise<void>((resolve) => lands.push(resolve));
      mockPlayBook.mockImplementationOnce(held).mockImplementationOnce(held);
      const first = startBookInPlace(target);
      await asked(mockPlayBook);
      jest.setSystemTime(Date.now() + READ_WAIT_MS - 1);
      startPressed();
      const again = startBookInPlace(target);
      for (let i = 0; i < 20 && lands.length < 2; i++) await Promise.resolve();
      expect(lands).toHaveLength(2);
      jest.setSystemTime(Date.now() + 1);
      engineTick();
      expect(startUnderWay()).toBe(true);
      lands.forEach((land) => land());
      await expect(Promise.all([first, again])).resolves.toEqual([true, true]);
      expect(startUnderWay()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it("gives the store's read of its place as long again", async () => {
    jest.useFakeTimers();
    try {
      let land!: () => void;
      mockPlayBook.mockReturnValueOnce(new Promise<void>((resolve) => (land = resolve)));
      const started = startBookInPlace(target);
      jest.setSystemTime(Date.now() + READ_WAIT_MS - 1);
      await asked(mockPlayBook);
      jest.setSystemTime(Date.now() + READ_WAIT_MS - 1);
      engineTick();
      expect(startUnderWay()).toBe(true);
      jest.setSystemTime(Date.now() + 1);
      engineTick();
      expect(startUnderWay()).toBe(false);
      land();
      await started;
    } finally {
      jest.useRealTimers();
    }
  });

  it('a downloaded book starts from its download on a silent server with the timers stopped too', async () => {
    jest.useFakeTimers();
    try {
      useDownloads.setState({ entries: { 'c1:2:Weir/Project Hail Mary': downloadedEntry() } });
      mockItem.mockReturnValue(new Promise(() => {}));
      const started = startBookInPlace(target);
      await asked(mockItem);
      jest.setSystemTime(Date.now() + FRESH_SOURCE_WAIT_MS);
      nativeTick();
      await expect(started).resolves.toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects, without playing, when the book cannot be fetched', async () => {
    mockChapters.mockRejectedValue(new Error('offline'));
    await expect(startBookInPlace(target)).rejects.toThrow('offline');
    expect(mockPlayBook).not.toHaveBeenCalled();
  });
});

// Bridge Phase 2d-1: an episode its server has not fetched yet waits for the fetch.
describe('startBookInPlace, a podcast episode', () => {
  const episode = (downloaded: boolean) => ({
    rel_path: target.path,
    title: 'Monday',
    episode: { show_path: 'Weir', downloaded },
  });
  const serverFetches = (podcast_fetch: boolean) =>
    queryClient.setQueryData(['server', 'c1'], { capabilities: { podcast_fetch } });

  it('hands an episode not on its server to the fetch, never to playBook', async () => {
    serverFetches(true);
    mockItem.mockResolvedValue(episode(false));
    await expect(startBookInPlace(target, { position: 30 })).resolves.toBe(true);
    expect(mockPlayBook).not.toHaveBeenCalled();
    expect(mockRequestFetch).toHaveBeenCalledWith(
      target,
      episode(false),
      { position: 30 },
      { askedAt: expect.any(Number) },
    );
    // It leaves Up next when the fetch starts it (`fetched`), not before.
    expect(mockDrop).not.toHaveBeenCalled();
  });

  // FE-13: the car's start of such an episode, which its native side can give up on.
  it('hands the fetch the check of a start that may be called off', async () => {
    serverFetches(true);
    mockItem.mockResolvedValue(episode(false));
    const wanted = () => true;
    await expect(startBookInPlace(target, {}, { wanted })).resolves.toBe(true);
    expect(mockRequestFetch).toHaveBeenCalledWith(
      target,
      episode(false),
      {},
      { wanted, askedAt: expect.any(Number) },
    );
  });

  it('plays a downloaded episode at once', async () => {
    serverFetches(true);
    mockItem.mockResolvedValue(episode(true));
    await expect(startBookInPlace(target)).resolves.toBe(true);
    expect(mockRequestFetch).not.toHaveBeenCalled();
    expect(mockPlayBook).toHaveBeenCalledTimes(1);
  });

  it('plays an episode on this device from it, though its server no longer has it (fe#166)', async () => {
    serverFetches(true);
    mockItem.mockResolvedValue(episode(false));
    useDownloads.setState({ entries: { [`c1:2:${target.path}`]: downloadedEntry() } });
    await expect(startBookInPlace(target)).resolves.toBe(true);
    expect(mockRequestFetch).not.toHaveBeenCalled();
    expect(mockPlayBook).toHaveBeenCalledTimes(1);
  });

  it('plays it as before on a server that does not fetch on demand', async () => {
    serverFetches(false);
    mockItem.mockResolvedValue(episode(false));
    await startBookInPlace(target);
    expect(mockRequestFetch).not.toHaveBeenCalled();
    expect(mockPlayBook).toHaveBeenCalledTimes(1);
  });

  it('starts it once the fetch is done (`fetched`), never handing it back', async () => {
    serverFetches(true);
    mockItem.mockResolvedValue(episode(false));
    await expect(startBookInPlace(target, {}, { fetched: true })).resolves.toBe(true);
    expect(mockRequestFetch).not.toHaveBeenCalled();
    expect(mockPlayBook).toHaveBeenCalledTimes(1);
  });

  it('ends a fetch on its way for anything else it starts', async () => {
    await startBookInPlace(target);
    expect(mockCancelUnless).toHaveBeenCalledWith(`c1:2:${target.path}`);
  });

  it('ends a fetch of the same episode when it plays it itself (on its server now)', async () => {
    serverFetches(true);
    mockItem.mockResolvedValue(episode(true));
    await startBookInPlace(target);
    expect(mockCancelOf).toHaveBeenCalledWith(`c1:2:${target.path}`);
    expect(mockPlayBook).toHaveBeenCalledTimes(1);
  });

  it('hands nothing to the fetch once a start of another book took over', async () => {
    serverFetches(true);
    let release: (b: unknown) => void = () => {};
    mockItem.mockReturnValueOnce(new Promise((r) => (release = r)));
    const first = startBookInPlace(target);
    await asked(mockItem);
    // A tap on another book while the episode is looked up.
    const other = { ...target, path: 'Weir/Artemis' };
    mockItem.mockResolvedValue({ rel_path: other.path });
    await startBookInPlace(other);
    release(episode(false));
    await expect(first).resolves.toBe(false);
    expect(mockRequestFetch).not.toHaveBeenCalled();
    expect(mockPlayBook).toHaveBeenCalledTimes(1);
    expect(mockPlayBook.mock.calls[0][2]).toEqual({ rel_path: other.path });
  });

  // fe#716: nothing of it can load paused, and it would sound once its fetch is ready.
  it.each([
    ['played', playPressed],
    ['paused', pausePressed],
  ])('hands nothing to the fetch once the loaded book was %s', async (_, press) => {
    serverFetches(true);
    let release: (b: unknown) => void = () => {};
    mockItem.mockReturnValueOnce(new Promise((r) => (release = r)));
    const start = startBookInPlace(target);
    await asked(mockItem);
    press();
    release(episode(false));
    await expect(start).resolves.toBe(false);
    expect(mockRequestFetch).not.toHaveBeenCalled();
    expect(mockPlayBook).not.toHaveBeenCalled();
  });

  it("plays the fetch's own start only while it stands (no Cancel or other start since)", async () => {
    serverFetches(true);
    mockItem.mockResolvedValue(episode(false));
    mockFetchStarting = false;
    await expect(startBookInPlace(target, {}, { fetched: true })).resolves.toBe(false);
    expect(mockPlayBook).not.toHaveBeenCalled();
  });
});

// fe#716, fe#731: the route reads its book itself, once it is on screen.
describe('a start through the player route', () => {
  it('is dated at the press, not once the route is on screen', () => {
    rememberRouteStart('c:1:Q');
    playPressed();
    const start = takeRouteStart('c:1:Q')!;
    expect(overtaken(start.press)).toBe(true);
    // Taken once: the route opened again is a new press.
    expect(takeRouteStart('c:1:Q')).toBeUndefined();
    start.end(false);
  });

  it('knows no press for a book nothing pressed (a link), and drops the other one', () => {
    rememberRouteStart('c:1:Q');
    expect(takeRouteStart('c:1:Other')).toBeUndefined();
    expect(startUnderWay()).toBe(false);
    expect(takeRouteStart('c:1:Q')).toBeUndefined();
  });

  it('is on its way until the route says it is over, and waited for', async () => {
    rememberRouteStart('c:1:Q');
    expect(startUnderWay()).toBe(true);
    const start = takeRouteStart('c:1:Q')!;
    const settled = jest.fn();
    const waiting = startsSettled().then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    start.end(false);
    expect(startUnderWay()).toBe(false);
    await waiting;
    expect(settled).toHaveBeenCalledWith(true);
  });

  it('is over for a play of the loaded book since', async () => {
    const start = routeStartPressed('c:1:Q');
    playPressed();
    expect(startUnderWay()).toBe(false);
    await expect(startsSettled()).resolves.toBe(false);
    start.end(false);
  });

  it('is over by itself when no route takes it', () => {
    jest.useFakeTimers();
    try {
      rememberRouteStart('c:1:Q');
      jest.advanceTimersByTime(ROUTE_START_WAIT_MS - 1);
      expect(startUnderWay()).toBe(true);
      jest.advanceTimersByTime(1);
      expect(startUnderWay()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  // Android stops JS timers with the screen off, while the loaded book plays on to its end: the
  // next book waited for a start that never ended.
  it('is over at an engine event past the wait, with the timers stopped', () => {
    jest.useFakeTimers();
    try {
      rememberRouteStart('c:1:Q');
      const pressed = Date.now();
      jest.setSystemTime(pressed + ROUTE_START_WAIT_MS - 1);
      engineTick();
      expect(startUnderWay()).toBe(true);
      jest.setSystemTime(pressed + ROUTE_START_WAIT_MS);
      engineTick();
      expect(startUnderWay()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  // A link, a Retry or a tap the route took: the client's own timeout and its retry are plain
  // timers, so with the screen off the route's read of its book never ended.
  it('is over at an engine event once the route reads its book too long', () => {
    jest.useFakeTimers();
    try {
      const pressed = Date.now();
      const link = routeStartPressed('c:1:Q');
      jest.setSystemTime(pressed + READ_WAIT_MS - 1);
      engineTick();
      expect(startUnderWay()).toBe(true);
      jest.setSystemTime(pressed + READ_WAIT_MS);
      engineTick();
      expect(startUnderWay()).toBe(false);
      link.end(false);
      // Read in time, the store's read of its place has as long again.
      const read = routeStartPressed('c:1:Q');
      jest.setSystemTime(Date.now() + READ_WAIT_MS - 1);
      read.read();
      jest.setSystemTime(Date.now() + READ_WAIT_MS - 1);
      engineTick();
      expect(startUnderWay()).toBe(true);
      jest.setSystemTime(Date.now() + 1);
      engineTick();
      expect(startUnderWay()).toBe(false);
      // Over already: nothing stands again.
      read.read();
      expect(startUnderWay()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves the one after it on its way when it ends', () => {
    const first = routeStartPressed('c:1:Q');
    const second = routeStartPressed('c:1:R');
    first.end(false);
    expect(startUnderWay()).toBe(true);
    second.end(true);
    expect(startUnderWay()).toBe(false);
  });
});

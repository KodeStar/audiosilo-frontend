import { renderHook } from '@testing-library/react-native';

import type { Book, ChaptersResponse, ListeningEvent } from '@/api/types';
import { INITIAL_SNAPSHOT, type PlaybackService, type PlaybackSnapshot } from '@/playback/types';

// The REAL player store driving a cast through the route switch (decision 7: the store is
// unchanged and never knows it is casting). The phone's engine is a fake; the cast engine is
// the real `CastPlaybackService` over a fake receiver.

function mockEngine() {
  let snap: PlaybackSnapshot = { ...INITIAL_SNAPSHOT };
  const listeners = new Set<(s: PlaybackSnapshot) => void>();
  const emit = (patch: Partial<PlaybackSnapshot>) => {
    snap = { ...snap, ...patch };
    for (const l of listeners) l(snap);
  };
  const engine = {
    emit,
    setup: jest.fn(async () => {}),
    configure: jest.fn(async () => {}),
    load: jest.fn(async (_t: unknown, index: number, position: number) => {
      emit({ state: 'ready', trackIndex: index, position });
    }),
    play: jest.fn(async () => emit({ state: 'playing' })),
    pause: jest.fn(async () => emit({ state: 'paused' })),
    seekTo: jest.fn(async (position: number) => emit({ position })),
    skipToTrack: jest.fn(async (trackIndex: number, position = 0) =>
      emit({ trackIndex, position }),
    ),
    setRate: jest.fn(async (rate: number) => emit({ rate })),
    setVolume: jest.fn(async () => {}),
    reset: jest.fn(async () => emit({ ...INITIAL_SNAPSHOT, rate: snap.rate })),
    getSnapshot: () => snap,
    subscribe: (l: (s: PlaybackSnapshot) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  return engine;
}
const mockLocal = mockEngine();

jest.mock('@/playback/service', () => ({
  createPlaybackService: () =>
    jest.requireActual('@/cast/routed-service').routed(mockLocal as unknown as PlaybackService),
}));

let mockSync = false;
const mockSaveProgress = jest.fn(async (..._args: unknown[]) => {});
const mockLoadInitial = jest.fn(async (..._args: unknown[]): Promise<unknown> => ({
  kind: 'empty',
}));
jest.mock('@/playback/progress-sync', () => ({
  saveProgress: (...args: unknown[]) => mockSaveProgress(...args),
  writeMirror: jest.fn(async () => {}),
  flushQueue: jest.fn(async () => {}),
  flushConnection: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
  loadInitialProgress: (...args: unknown[]) => mockLoadInitial(...args),
  readMirror: jest.fn(async () => null),
}));
// A move made paused, as it waits to be sent.
const mockSent: ListeningEvent[] = [];
jest.mock('@/playback/listening-outbox', () => ({
  ...jest.requireActual('@/playback/listening-outbox'),
  appendInTurn: async (_cid: string, events: ListeningEvent[]) => void mockSent.push(...events),
  flushOutbox: async () => {},
}));
jest.mock('@/api/provider', () => ({
  queryClient: {
    invalidateQueries: jest.fn(),
    setQueryData: jest.fn(),
    // A server without listening_sync (`mockSync`): the place is saved by PUT.
    getQueryData: jest.fn((k: readonly unknown[]) =>
      k?.[0] === 'server' ? { capabilities: { listening_sync: mockSync } } : undefined,
    ),
    fetchQuery: jest.fn(async () => ({})),
  },
}));
jest.mock('@/lib/network', () => ({ canAutoDownload: jest.fn(async () => false) }));
const mockClient = {
  coverUrl: (lib: number, path: string) => `cover:${lib}:${path}`,
  streamUrl: (lib: number, path: string) => `stream:${lib}:${path}?token=SESSION`,
  authHeaders: () => ({ Authorization: 'Bearer x' }),
  addHistory: jest.fn(async () => {}),
};
jest.mock('@/api/connection-clients', () => ({
  resolveClient: () => mockClient,
  sessionReady: () => true,
}));
// The save's client, read at each call (its own tests: `live-client.test.ts`): the same one.
jest.mock('@/api/live-client', () => ({ liveClient: () => mockClient }));
// A chapter row's tap (`usePlayBook`), with the shell under the dock.
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => 'desktop',
}));
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/lib/root-stack', () => ({
  ...jest.requireActual('@/lib/root-stack'),
  currentNavState: () => ({ index: 0, routes: [{ name: '(app)', state: { routes: [] } }] }),
}));

/* eslint-disable import/first */
import { usePlayBook } from '@/components/player/use-play-book';
import { initializePlayback, usePlayer } from '@/playback/store';

import type { PrepareCast } from './cast-prepare';
import { createCastTokenCache } from './cast-token';
import { buildCastItems } from './cast-media';
import { CastPlaybackService } from './cast-service';
import { androidReceiver } from '@/testing/android-cast-receiver';
import { currentRouter } from './routed-service';
import type { CastMediaStatus, CastQueueLoad, CastRemote } from './types';
/* eslint-enable import/first */

const book: Book = {
  id: 1,
  library_id: 2,
  rel_path: 'B',
  is_folder: true,
  title: 'B',
  author: 'Author',
  series: '',
  series_index: 0,
  narrator: '',
  duration: 200,
  format: 'mp3',
  size: 0,
};
const chapters: ChaptersResponse = {
  library_id: 2,
  path: 'B',
  duration: 200,
  is_folder: true,
  files: [
    { rel_path: 'B/1.mp3', seq: 0, duration: 100, format: 'mp3', size: 1 },
    { rel_path: 'B/2.mp3', seq: 1, duration: 100, format: 'mp3', size: 1 },
  ],
  chapters: [],
};

function fakeReceiver(prepare?: PrepareCast) {
  let onStatus: ((s: CastMediaStatus | null) => void) | null = null;
  const loads: CastQueueLoad[] = [];
  const remote: CastRemote = {
    load: jest.fn(async (r: CastQueueLoad) => {
      loads.push(r);
    }),
    play: jest.fn(async () => {}),
    pause: jest.fn(async () => {}),
    seek: jest.fn(async () => {}),
    setRate: jest.fn(async () => {}),
    stop: jest.fn(async () => {}),
    readStatus: jest.fn(async () => null),
    onStatus: (h) => {
      onStatus = h;
      return () => {};
    },
    onProgress: () => () => {},
  };
  const urls = {
    streamUrl: (lib: number, path: string) => `https://h/${lib}/${path}?token=CAST`,
    coverUrl: () => 'https://h/cover?token=CAST',
  };
  const cast = new CastPlaybackService(
    remote,
    prepare ??
      (async (tracks, b) => ({
        items: buildCastItems(tracks, b, urls, false),
      })),
  );
  return {
    cast,
    remote,
    loads,
    status: (s: Partial<CastMediaStatus> | null) =>
      onStatus?.(s && { playerState: 'playing', position: 0, rate: 1, ...s }),
  };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('the store, casting through the route switch', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockSaveProgress.mockClear();
  });
  afterEach(() => jest.useRealTimers());

  it('saves the place on handover, plays on the receiver, and saves the receiver place on the way back', async () => {
    await usePlayer.getState().playBook('c1', 2, book, chapters, 150);
    await flush();
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'playing', trackIndex: 1 });
    mockLocal.emit({ position: 60 });

    const rx = fakeReceiver();
    await currentRouter()!.beginCast(rx.cast);
    await flush();
    // The handover read as a pause at the place: saved (whole-book 160).
    expect(mockSaveProgress).toHaveBeenLastCalledWith(
      mockClient,
      expect.objectContaining({ path: 'B', position: 160 }),
    );
    // The receiver got the book at that place, with the cast token, and plays.
    expect(rx.loads[0]).toMatchObject({ startIndex: 1, startTime: 60 });
    expect(rx.loads[0].items[1].url).toBe('https://h/2/B/2.mp3?token=CAST');
    expect(rx.remote.play).toHaveBeenCalled();
    rx.status({
      playerState: 'playing',
      contentId: 'https://h/2/B/2.mp3?token=CAST',
      position: 61,
    });
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'playing', position: 61 });

    // No stall error: the store's watchdog was never armed by the handover.
    jest.advanceTimersByTime(4_000);
    expect(usePlayer.getState().snapshot.state).toBe('playing');

    // The store drives the receiver: pause, seek, speed.
    await usePlayer.getState().toggle();
    expect(rx.remote.pause).toHaveBeenCalled();
    await usePlayer.getState().seekBook(170);
    expect(rx.remote.seek).toHaveBeenCalledWith(70);
    await usePlayer.getState().setRate(1.25);
    expect(rx.remote.setRate).toHaveBeenCalledWith(1.25);
    // The sleep timer's fade never reaches the TV's volume.
    await usePlayer.getState().setOutputVolume(0.3);
    expect(mockLocal.setVolume).not.toHaveBeenCalledWith(0.3);

    // The TV played on; the session ends: the place comes back, saved, paused.
    rx.status({
      playerState: 'playing',
      contentId: 'https://h/2/B/2.mp3?token=CAST',
      position: 90,
    });
    mockSaveProgress.mockClear();
    await currentRouter()!.endCast();
    await flush();
    expect(mockSaveProgress).toHaveBeenCalledWith(
      mockClient,
      expect.objectContaining({ position: 190 }),
    );
    expect(mockLocal.load).toHaveBeenLastCalledWith(
      expect.any(Array),
      1,
      90,
      expect.anything(),
      expect.objectContaining({ path: 'B' }),
    );
    expect(usePlayer.getState().snapshot.state).toBe('paused');
    expect(mockLocal.play).toHaveBeenCalledTimes(1); // only the original start
  });

  it('a resume whose token was ended ends playing at the asked place, never "Playback stopped"', async () => {
    // Device log 20:38:48 and 20:40:01 (Pixel 6a, Default Media Receiver): the book finished on
    // the TV and the store let it go; another device left it at file 2, 0:20; the cached cast
    // token was ended. Resume: the receiver takes the load (Android answers it then), is
    // refused both files, the queue goes again with a new token, and the receiver lands it
    // PAUSED. A play that reaches it before it has loaded the file is lost.
    await usePlayer.getState().stop();
    await flush();
    let onStatus: ((s: CastMediaStatus | null) => void) | null = null;
    const loads: CastQueueLoad[] = [];
    const answers: (() => void)[] = [];
    const rateAnswers: (() => void)[] = [];
    let loaded!: () => void;
    const firstLoad = new Promise<void>((resolve) => (loaded = resolve));
    let landed = false;
    const remote: CastRemote = {
      load: jest.fn(
        (r: CastQueueLoad) =>
          new Promise<void>((resolve) => {
            loads.push(r);
            loaded();
            landed = false;
            answers.push(resolve);
          }),
      ),
      // Taken only once the receiver has loaded the file; its status comes a moment later.
      play: jest.fn(async () => {
        if (!landed) return;
        await Promise.resolve();
        status({ playerState: 'playing', contentId: url(1), position: 19.9 });
      }),
      pause: jest.fn(async () => {}),
      seek: jest.fn(async () => {}),
      // The speed's round trip: the store plays once it is answered.
      setRate: jest.fn(() => new Promise<void>((resolve) => rateAnswers.push(resolve))),
      stop: jest.fn(async () => {}),
      readStatus: jest.fn(async () => null),
      onStatus: (h) => {
        onStatus = h;
        return () => {};
      },
      onProgress: () => () => {},
    };
    let minted = 0;
    const cast = new CastPlaybackService(remote, async (tracks, b, opts) => {
      if (opts?.freshToken) minted++;
      const token = `CAST${minted}`;
      return {
        items: buildCastItems(
          tracks,
          b,
          {
            streamUrl: (lib: number, path: string) => `https://h/${lib}/${path}?token=${token}`,
            coverUrl: () => 'https://h/cover',
          },
          false,
        ),
      };
    });
    const url = (i: number) => loads.at(-1)!.items[i].url;
    const status = (s: Partial<CastMediaStatus>) =>
      onStatus?.({ playerState: 'playing', position: 0, rate: 1, ...s });
    await initializePlayback();
    await currentRouter()!.beginCast(cast);

    mockLoadInitial.mockResolvedValueOnce({
      kind: 'progress',
      progress: { position: 120, finished: false, version: 0, playback_speed: 1 },
    });
    const resume = usePlayer.getState().playBook('c1', 2, book, chapters);
    await firstLoad;
    expect(loads[0]).toMatchObject({ startIndex: 1, startTime: 20 });
    const old = loads[0].items.map((i) => i.url);
    status({ playerState: 'idle', idleReason: null, contentId: old[1] });
    answers.shift()!();
    await flush();
    status({ playerState: 'idle', idleReason: 'error', contentId: old[1] });
    await flush();
    expect(minted).toBe(1);
    status({ playerState: 'idle', idleReason: 'error', contentId: old[1] });
    // The reload goes out paused; the store's play comes as the receiver takes it.
    expect(loads[1]).toMatchObject({ startIndex: 1, startTime: 20, autoplay: false });
    status({ playerState: 'idle', idleReason: null, contentId: url(1) });
    for (const answer of rateAnswers.splice(0)) answer();
    await flush();
    status({ playerState: 'buffering', contentId: url(1) });
    answers.shift()!();
    await flush();
    await resume;
    // The reload lands paused, as sent.
    landed = true;
    status({ playerState: 'paused', contentId: url(1), position: 19.9 });
    await flush();
    jest.advanceTimersByTime(4_000);
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'playing', trackIndex: 1 });
    expect(minted).toBe(1);
  });
});

describe('casting a book the TV stalls on or refuses', () => {
  /** The receiver's refusal of the book's first file: IDLE ERROR at 0. */
  const refused = {
    customIndex: 0,
    position: 0,
    rate: 1,
    playerState: 'idle',
    idleReason: 'error',
  } as const;

  beforeEach(async () => {
    jest.useFakeTimers();
    await currentRouter()?.endCast();
    await usePlayer.getState().stop();
  });
  afterEach(() => jest.useRealTimers());

  it('finishes the one fresh load when Play on the evicted token rejects', async () => {
    await usePlayer.getState().playBook('c1', 2, book, chapters, 25);
    const cache = createCastTokenCache();
    const expiry = new Date(Date.now() + 86_400_000).toISOString();
    const source = {
      castToken: jest
        .fn()
        .mockResolvedValueOnce({ token: 'evicted', expires_at: expiry })
        .mockResolvedValueOnce({ token: 'fresh', expires_at: expiry }),
    };
    await cache.get(source, 'c1', 2, 'B');
    const rx = fakeReceiver(async (tracks, ref, opts) => {
      const token = await cache.get(source, ref.connectionId, ref.libraryId, ref.path, {
        fresh: opts?.freshToken,
      });
      return {
        items: buildCastItems(
          tracks,
          ref,
          {
            streamUrl: (lib, path) => `https://h/${lib}/${path}?token=${token}`,
            coverUrl: () => `https://h/cover?token=${token}`,
          },
          false,
        ),
      };
    });
    let rejectPlay!: (err: Error) => void;
    jest.mocked(rx.remote.play).mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectPlay = reject;
        }),
    );
    const router = currentRouter()!;
    const transfer = router.beginCast(rx.cast);
    await flush();
    await flush();
    expect(rx.remote.play).toHaveBeenCalled();
    rx.status({ customIndex: 0, playerState: 'idle', idleReason: 'error' });
    rejectPlay(new Error('No media selected'));
    await transfer;
    await flush();
    expect(router.castRoute()).toBe(rx.cast);
    expect(rx.loads.map((load) => load.items[0].url)).toEqual([
      'https://h/2/B/1.mp3?token=evicted',
      'https://h/2/B/1.mp3?token=fresh',
    ]);
    expect(await cache.get(source, 'c1', 2, 'B')).toBe('fresh');
    expect(source.castToken).toHaveBeenCalledTimes(2);
    rx.status({ customIndex: 0, position: 26 });
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'playing', position: 26 });
    await router.endCast();
  });

  it('keeps the receiver connected when the read after its error gets no answer', async () => {
    await usePlayer.getState().playBook('c1', 2, book, chapters, 25);
    const rx = fakeReceiver();
    const router = currentRouter()!;
    await router.beginCast(rx.cast);
    jest.mocked(rx.remote.readStatus).mockRejectedValue(new Error('status timed out'));
    rx.status(refused);
    await flush();
    rx.status(refused);
    await flush();
    await flush();
    expect(router.isCasting()).toBe(true);
    rx.status({ customIndex: 1, position: 4 });
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'playing', trackIndex: 1 });
    await router.endCast();
  });

  it('hands a book refused after both load acknowledgements back paused', async () => {
    await usePlayer.getState().playBook('c1', 2, book, chapters, 25);
    const rx = fakeReceiver();
    const router = currentRouter()!;
    await router.beginCast(rx.cast);
    jest.mocked(rx.remote.readStatus).mockResolvedValue(refused);
    rx.status(refused);
    await flush();
    expect(rx.loads).toHaveLength(2);
    rx.status(refused);
    await flush();
    await flush();
    expect(router.isCasting()).toBe(false);
    expect(mockLocal.getSnapshot()).toMatchObject({ position: 25 });
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'paused', position: 25 });
  });

  it('shows Retry at the last reported place about 63 seconds into a silent cast stall', async () => {
    await usePlayer.getState().playBook('c1', 2, book, chapters, 60);
    const rx = fakeReceiver();
    const router = currentRouter()!;
    await router.beginCast(rx.cast);
    const frozen = { playerState: 'playing', customIndex: 0, position: 69.59, rate: 1 } as const;
    rx.status(frozen);
    jest.mocked(rx.remote.readStatus).mockResolvedValue(frozen);
    mockSaveProgress.mockClear();
    for (let s = 0; s < 60; s++) {
      jest.advanceTimersByTime(1_000);
      await rx.cast.refresh();
    }
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'loading', position: 69.59 });
    rx.status({ ...frozen, playerState: 'idle' });
    jest.advanceTimersByTime(3_000);
    await flush();
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'error', position: 69.59 });
    expect(rx.remote.pause).toHaveBeenCalled();
    expect(mockSaveProgress).toHaveBeenCalled();
    for (const [, save] of mockSaveProgress.mock.calls) {
      expect((save as { position: number }).position).toBeLessThanOrEqual(69.59);
    }
    await router.endCast();
  });

  it('keeps the store and receiver controls on the playable item after a boundary refusal', async () => {
    const three = {
      ...chapters,
      duration: 300,
      files: [...chapters.files, { ...chapters.files[1], seq: 2, rel_path: 'B/3.mp3' }],
    };
    await usePlayer.getState().playBook('c1', 2, { ...book, duration: 300 }, three, 95);
    const rx = fakeReceiver();
    const router = currentRouter()!;
    await router.beginCast(rx.cast);
    rx.status({ customIndex: 0, position: 99 });
    rx.status({ customIndex: 0, playerState: 'idle', idleReason: 'finished', position: 0 });
    const refused = {
      customIndex: 1,
      playerState: 'idle',
      idleReason: 'error',
      loadingItemId: 12,
    } as const;
    rx.status(refused);
    await flush();
    expect(rx.loads).toHaveLength(2);
    rx.status(refused);
    // Buffering Part 3 on a slow network for longer than the store's 3 s stall grace: shown
    // playing (a buffer the receiver plays through), never paused by the watchdog.
    rx.status({ customIndex: 2, playerState: 'buffering', position: 0 });
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'playing', trackIndex: 2 });
    jest.advanceTimersByTime(4_000);
    await flush();
    expect(usePlayer.getState().snapshot.state).toBe('playing');
    expect(rx.remote.pause).not.toHaveBeenCalled();
    rx.status({ customIndex: 2, position: 0 });
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'playing', trackIndex: 2 });
    await usePlayer.getState().toggle();
    expect(rx.remote.pause).toHaveBeenCalledTimes(1);
    rx.status({ customIndex: 2, playerState: 'paused', position: 0.1 });
    expect(usePlayer.getState().snapshot.state).toBe('paused');
    const plays = jest.mocked(rx.remote.play).mock.calls.length;
    await usePlayer.getState().toggle();
    expect(rx.remote.play).toHaveBeenCalledTimes(plays + 1);
    rx.status({ customIndex: 2, position: 0.2 });
    rx.status({ customIndex: 2, playerState: 'idle', idleReason: 'cancelled' });
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'paused', trackIndex: 2 });
    await usePlayer.getState().toggle();
    expect(rx.loads.at(-1)).toMatchObject({ startIndex: 2, startTime: 0.2, autoplay: true });
    await router.endCast();
  });

  it('leaves a book paused locally when a Retry on the receiver is refused to the end', async () => {
    await usePlayer.getState().playBook('c1', 2, book, chapters, 25);
    const rx = fakeReceiver();
    const router = currentRouter()!;
    await router.beginCast(rx.cast);
    // Taken there, never played on the receiver.
    rx.status({ customIndex: 0, playerState: 'paused', position: 26 });
    jest.mocked(rx.remote.load).mockImplementation(async () => rx.status(refused));
    jest.mocked(rx.remote.readStatus).mockResolvedValue(refused);
    const localPlays = mockLocal.play.mock.calls.length;
    await usePlayer.getState().retry();
    await flush();
    expect(router.isCasting()).toBe(false);
    expect(mockLocal.play).toHaveBeenCalledTimes(localPlays);
    expect(usePlayer.getState().snapshot.state).toBe('paused');
  });

  it('offers Retry again, still casting, when a Retry of a book the receiver played is refused', async () => {
    await usePlayer.getState().playBook('c1', 2, book, chapters, 25);
    const rx = fakeReceiver();
    const router = currentRouter()!;
    await router.beginCast(rx.cast);
    rx.status({ customIndex: 0, position: 26 });
    jest.mocked(rx.remote.load).mockImplementation(async () => rx.status(refused));
    jest.mocked(rx.remote.readStatus).mockResolvedValue(refused);
    const localPlays = mockLocal.play.mock.calls.length;
    await usePlayer.getState().retry();
    await flush();
    jest.advanceTimersByTime(4_000);
    await flush();
    expect(router.isCasting()).toBe(true);
    expect(mockLocal.play).toHaveBeenCalledTimes(localPlays);
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'error', position: 26 });
    await router.endCast();
  });

  it('leaves a new book paused locally when both cast loads were refused in flight', async () => {
    await initializePlayback();
    const rx = fakeReceiver();
    const router = currentRouter()!;
    await router.beginCast(rx.cast);
    jest.mocked(rx.remote.load).mockImplementation(async () => rx.status(refused));
    jest.mocked(rx.remote.readStatus).mockResolvedValue(refused);
    const localPlays = mockLocal.play.mock.calls.length;
    await usePlayer.getState().playBook('c1', 2, book, chapters, 25);
    expect(rx.remote.load).toHaveBeenCalledTimes(2);
    expect(router.isCasting()).toBe(false);
    expect(mockLocal.play).toHaveBeenCalledTimes(localPlays);
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'paused', position: 25 });
    await usePlayer.getState().toggle();
    expect(mockLocal.play).toHaveBeenCalledTimes(localPlays + 1);
  });
});

describe('a cast book refused twice through the store (FE-CAST-3 r1a, r1b)', () => {
  beforeEach(async () => {
    jest.useFakeTimers();
    await currentRouter()?.endCast();
    await usePlayer.getState().stop();
  });
  afterEach(() => jest.useRealTimers());

  it('reloads playing the second time as the first, four minutes later', async () => {
    const files = [0, 1, 2].map((seq) => ({
      rel_path: `B/${seq + 1}.mp3`,
      seq,
      duration: 900,
      format: 'mp3',
      size: 1,
    }));
    await usePlayer
      .getState()
      .playBook('c1', 2, { ...book, duration: 2700 }, { ...chapters, duration: 2700, files }, 100);
    await flush();
    let minted = 0;
    const rx = fakeReceiver(async (tracks, ref, opts) => {
      if (opts?.freshToken) minted++;
      return {
        items: buildCastItems(
          tracks,
          ref,
          {
            streamUrl: (lib, path) => `https://h/${lib}/${path}?token=CAST${minted}`,
            coverUrl: () => `https://h/cover?token=CAST${minted}`,
          },
          false,
        ),
      };
    });
    const tv = androidReceiver({
      remote: rx.remote,
      loads: rx.loads,
      status: rx.status,
      tick: (ms) => jest.advanceTimersByTime(ms),
    });
    const router = currentRouter()!;
    await router.beginCast(rx.cast);
    await flush();
    await tv.land(100);
    await tv.playFor(100, 20_000);
    for (const at of [120, 360]) {
      await tv.refuse(at);
      expect(rx.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: at, autoplay: true });
      await tv.land(at);
      expect(usePlayer.getState().snapshot).toMatchObject({ state: 'playing', position: at });
      await tv.playFor(at, 240_000);
    }
    expect(minted).toBe(2);
    expect(rx.remote.pause).not.toHaveBeenCalled();
    expect(rx.remote.stop).not.toHaveBeenCalled();
    await router.endCast();
  });
});

// fe#558: the last press and what the player shows stand over a load still out on the receiver.
describe('a load still out on the receiver', () => {
  beforeEach(async () => {
    jest.useFakeTimers();
    await currentRouter()?.endCast();
    await usePlayer.getState().stop();
    await flush();
  });
  afterEach(async () => {
    await currentRouter()?.endCast();
    await usePlayer.getState().stop();
    mockSync = false;
    jest.useRealTimers();
  });

  /** Book A cast, then paused there; loads from then on wait for their answer (`answers`). */
  async function castPaused() {
    const rx = fakeReceiver();
    await initializePlayback();
    await currentRouter()!.beginCast(rx.cast);
    const first = { ...book, rel_path: 'A', title: 'A' };
    const files = chapters.files.map((f) => ({ ...f, rel_path: f.rel_path.replace('B', 'A') }));
    await usePlayer.getState().playBook('c1', 2, first, { ...chapters, path: 'A', files }, 10);
    await flush();
    const url = () => rx.loads.at(-1)!.items[rx.loads.at(-1)!.startIndex].url;
    rx.status({ playerState: 'playing', contentId: url(), position: 10 });
    await usePlayer.getState().toggle();
    rx.status({ playerState: 'paused', contentId: url(), position: 12 });
    await flush();
    const answers: (() => void)[] = [];
    jest.mocked(rx.remote.load).mockImplementation(
      (r) =>
        new Promise<void>((resolve) => {
          rx.loads.push(r);
          answers.push(resolve);
        }),
    );
    for (const fn of [rx.remote.play, rx.remote.pause, rx.remote.setRate, rx.remote.seek])
      jest.mocked(fn).mockClear();
    return { rx, answers, url };
  }

  it.each([
    ['the start answered first', [0, 1]],
    ['the chapter answered first', [1, 0]],
  ])('a pause pressed after a chapter tap stands (%s)', async (_name, order) => {
    const { rx, answers, url } = await castPaused();
    const { result } = await renderHook(() => usePlayBook());
    const starting = usePlayer.getState().playBook('c1', 2, book, chapters, 0);
    await flush();
    const tap = result.current(
      { connectionId: 'c1', libraryId: 2, path: 'B' },
      { at: { position: 100 } },
    );
    await flush();
    expect(rx.loads.slice(-2).map((l) => l.startIndex)).toEqual([0, 1]);
    expect(answers).toHaveLength(2);
    expect(usePlayer.getState().snapshot.state).toBe('loading');
    await usePlayer.getState().toggle();
    expect(usePlayer.getState().snapshot.state).toBe('paused');
    for (const i of order) {
      answers[i]();
      await flush();
      await flush();
    }
    await Promise.all([starting, tap]);
    rx.status({ playerState: 'paused', contentId: url(), position: 0 });
    await flush();
    expect(rx.remote.play).not.toHaveBeenCalled();
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'paused', trackIndex: 1 });
  });

  it('a chapter tap on the loaded book, paused before the receiver took it, stays paused', async () => {
    const { rx, answers, url } = await castPaused();
    const { result } = await renderHook(() => usePlayBook());
    const a = { connectionId: 'c1', libraryId: 2, path: 'A' };
    await usePlayer.getState().toggle();
    rx.status({ playerState: 'playing', contentId: url(), position: 12 });
    jest.mocked(rx.remote.play).mockClear();
    const was = url();
    const tap = result.current(a, { at: { position: 100 } });
    await flush();
    await usePlayer.getState().toggle();
    // Slow to take it: the pause shows meanwhile, on the file the queue replaces.
    await jest.advanceTimersByTimeAsync(9_000);
    rx.status({ playerState: 'paused', contentId: was, position: 14 });
    expect(usePlayer.getState().snapshot.state).toBe('paused');
    answers[0]();
    await flush();
    await tap;
    rx.status({ playerState: 'paused', contentId: url(), position: 0 });
    expect(rx.remote.play).not.toHaveBeenCalled();
    expect(usePlayer.getState().snapshot.state).toBe('paused');
    // Nothing pressed since: the tap of a paused book still plays it once taken.
    const again = result.current(a, { at: { position: 20 } });
    await flush();
    answers[1]();
    await flush();
    await again;
    expect(rx.remote.play).toHaveBeenCalledTimes(1);
  });

  /** A book playing on the phone, handed over to a receiver that never answers its load. */
  async function unansweredHandover() {
    await initializePlayback();
    await usePlayer.getState().playBook('c1', 2, book, chapters, 10);
    await flush();
    mockLocal.emit({ state: 'playing', position: 12, duration: 60 });
    await flush();
    const rx = fakeReceiver();
    jest.mocked(rx.remote.load).mockImplementation(async (r) => {
      rx.loads.push(r);
      await new Promise<void>(() => {});
    });
    const begun = currentRouter()!.beginCast(rx.cast);
    await jest.advanceTimersByTimeAsync(20_000);
    await begun;
    return rx;
  }

  it('a handover never answered shows its play on its way, then a Retry, never a plain Play', async () => {
    const rx = await unansweredHandover();
    expect(rx.remote.play).not.toHaveBeenCalled();
    expect(usePlayer.getState().snapshot.state).toBe('loading');
    await jest.advanceTimersByTimeAsync(4_000);
    expect(usePlayer.getState().snapshot.state).toBe('error');
  });

  it('never answered, it sends nothing to the media it replaces, the Retry still shown', async () => {
    const { rx, url } = await castPaused();
    const starting = usePlayer.getState().playBook('c1', 2, book, chapters, 0);
    await flush();
    await jest.advanceTimersByTimeAsync(4_000);
    expect(usePlayer.getState().snapshot.state).toBe('error');
    jest.mocked(rx.remote.pause).mockClear(); // the stall watchdog's own
    await jest.advanceTimersByTimeAsync(16_000);
    await starting;
    const { play, pause, setRate, seek } = rx.remote;
    for (const fn of [play, pause, setRate, seek]) expect(fn).not.toHaveBeenCalled();
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'error', trackIndex: 0 });
    expect(usePlayer.getState().nowPlaying?.path).toBe('B');
    // Taken long after: it lands paused, and the Retry stands.
    await jest.advanceTimersByTimeAsync(6_000);
    rx.status({ playerState: 'paused', contentId: url(), position: 0 });
    await flush();
    expect(play).not.toHaveBeenCalled();
    expect(usePlayer.getState().snapshot.state).toBe('error');
  });

  /** Book A playing on the receiver, B started over it and its load never answered: at 20.3 s the
   * spinner is the loaded book's, its 3 s watchdog running. */
  async function unansweredStart() {
    const cast = await castPaused();
    const { rx, url } = cast;
    await usePlayer.getState().toggle();
    const aUrl = url();
    rx.status({ playerState: 'playing', contentId: aUrl, position: 12 });
    const a = (s: Partial<CastMediaStatus>) => rx.status({ contentId: aUrl, ...s });
    // The receiver answers a pause of A with its status.
    jest.mocked(rx.remote.pause).mockImplementation(async () => {
      if (url() !== aUrl) a({ playerState: 'paused', position: 33 });
    });
    const starting = usePlayer.getState().playBook('c1', 2, book, chapters, 0);
    await flush();
    await jest.advanceTimersByTimeAsync(20_300);
    await starting;
    expect(usePlayer.getState().snapshot.state).toBe('loading');
    for (const fn of [rx.remote.play, rx.remote.pause]) jest.mocked(fn).mockClear();
    const land = async (playerState: CastMediaStatus['playerState'] = 'paused') => {
      rx.status({ playerState, contentId: url(), position: 0 });
      await flush();
    };
    return { ...cast, a, land };
  }
  const shown = () => usePlayer.getState().snapshot.state;

  it.each([
    ['the press', () => usePlayer.getState().toggle()],
    ['the sleep timer', () => usePlayer.getState().pause()],
  ])('turned off on the spinner after 20 s by %s, it shows Play and stays off', async (_n, off) => {
    const { rx, land } = await unansweredStart();
    await off();
    expect(shown()).toBe('paused');
    await jest.advanceTimersByTimeAsync(25_000);
    expect(shown()).toBe('paused');
    expect(rx.remote.pause).toHaveBeenCalledTimes(1);
    await land();
    expect(rx.remote.play).not.toHaveBeenCalled();
    expect(rx.remote.pause).toHaveBeenCalledTimes(1);
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'paused', trackIndex: 0 });
    expect(usePlayer.getState().nowPlaying?.path).toBe('B');
  });

  it('turned off and on again on that spinner, it plays as it lands', async () => {
    const { rx, land } = await unansweredStart();
    await usePlayer.getState().toggle();
    await usePlayer.getState().toggle();
    expect(shown()).toBe('loading');
    expect(rx.remote.play).not.toHaveBeenCalled();
    await land();
    expect(rx.remote.play).toHaveBeenCalledTimes(1);
    await land('playing');
    expect(shown()).toBe('playing');
    expect(rx.remote.pause).toHaveBeenCalledTimes(1);
  });

  it('turned off, on and off there, A is paused once and B lands paused', async () => {
    const { rx, land } = await unansweredStart();
    for (let i = 0; i < 3; i++) await usePlayer.getState().toggle();
    expect(shown()).toBe('paused');
    expect(rx.remote.pause).toHaveBeenCalledTimes(1);
    await land();
    expect(rx.remote.play).not.toHaveBeenCalled();
    expect(shown()).toBe('paused');
  });

  it.each([
    ['playing', {}],
    ['buffering', {}],
    ['idle', { idleReason: 'error', loadingItemId: 4 }],
  ] as const)('a pause A did not take (%s) is sent again', async (playerState, more) => {
    const { rx, a } = await unansweredStart();
    await usePlayer.getState().toggle();
    a({ playerState, position: 34, ...more });
    await usePlayer.getState().toggle();
    await usePlayer.getState().toggle();
    expect(rx.remote.pause).toHaveBeenCalledTimes(2);
  });

  it('turned on again and never taken, it shows the Retry, A not paused again', async () => {
    const { rx } = await unansweredStart();
    await usePlayer.getState().toggle();
    await usePlayer.getState().toggle();
    await jest.advanceTimersByTimeAsync(4_000);
    expect(shown()).toBe('error');
    expect(rx.remote.pause).toHaveBeenCalledTimes(1);
  });

  it('turned on again past the hold, it goes again, and off in that load shows Play', async () => {
    const { rx } = await unansweredStart();
    await usePlayer.getState().toggle();
    await jest.advanceTimersByTimeAsync(6_000);
    const loads = rx.loads.length;
    void usePlayer.getState().toggle();
    await flush();
    expect(rx.loads).toHaveLength(loads + 1);
    expect(rx.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 0, autoplay: true });
    expect(shown()).toBe('loading');
    jest.mocked(rx.remote.pause).mockRejectedValue(new Error('No media on the receiver'));
    await usePlayer.getState().toggle();
    expect(shown()).toBe('paused');
    // On again while that load is out: its spinner, which the next press turns off.
    await usePlayer.getState().toggle();
    expect(shown()).toBe('loading');
    await usePlayer.getState().toggle();
    expect(shown()).toBe('paused');
    await jest.advanceTimersByTimeAsync(30_000);
    expect(shown()).toBe('paused');
    expect(rx.remote.play).not.toHaveBeenCalled();
  });

  it.each([
    ['answered', true],
    ['never answered', false],
  ])(
    'turned off in the load sent again past the hold, %s, A is not paused again',
    async (_n, ok) => {
      const { rx, answers, url } = await unansweredStart();
      await usePlayer.getState().toggle();
      await jest.advanceTimersByTimeAsync(6_000);
      const out = answers.length;
      void usePlayer.getState().toggle();
      await flush();
      await usePlayer.getState().toggle();
      expect(shown()).toBe('paused');
      expect(rx.remote.pause).toHaveBeenCalledTimes(1);
      // B is paused as it is taken: at its answer, or as it lands.
      if (ok) answers[out]();
      await jest.advanceTimersByTimeAsync(ok ? 100 : 20_000);
      rx.status({ playerState: 'playing', contentId: url(), position: 0 });
      await flush();
      expect(rx.remote.pause).toHaveBeenCalledTimes(2);
      expect(rx.remote.play).not.toHaveBeenCalled();
      rx.status({ playerState: 'paused', contentId: url(), position: 0 });
      expect(shown()).toBe('paused');
    },
  );

  it('a pause on the spinner of a handover never answered shows Play, its refusal no error', async () => {
    const rx = await unansweredHandover();
    jest.mocked(rx.remote.pause).mockRejectedValue(new Error('No media on the receiver'));
    expect(shown()).toBe('loading');
    await usePlayer.getState().toggle();
    expect(shown()).toBe('paused');
    await jest.advanceTimersByTimeAsync(20_000);
    expect(shown()).toBe('paused');
    expect(rx.remote.pause).toHaveBeenCalledTimes(1);
    // Taken at last: still off.
    const { items, startIndex } = rx.loads[0];
    rx.status({ playerState: 'paused', contentId: items[startIndex].url, position: 12 });
    await flush();
    expect(rx.remote.play).not.toHaveBeenCalled();
    expect(shown()).toBe('paused');
  });

  it('taken between 20 and 25 s with the Retry already shown, it plays, and is not paused again', async () => {
    const { rx, url } = await castPaused();
    const starting = usePlayer.getState().playBook('c1', 2, book, chapters, 0);
    await flush();
    await jest.advanceTimersByTimeAsync(20_000);
    await starting;
    expect(shown()).toBe('error');
    jest.mocked(rx.remote.pause).mockClear();
    jest.mocked(rx.remote.play).mockImplementation(async () => {
      await Promise.resolve();
      rx.status({ playerState: 'playing', contentId: url(), position: 0 });
    });
    await jest.advanceTimersByTimeAsync(1_800);
    rx.status({ playerState: 'buffering', contentId: url(), position: 0 });
    rx.status({ playerState: 'paused', contentId: url(), position: 0 });
    await flush();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(shown()).toBe('playing');
    expect(rx.remote.play).toHaveBeenCalledTimes(1);
    expect(rx.remote.pause).not.toHaveBeenCalled();
  });

  it('a row tapped in a paused book, off and on again on the spinner, plays as it lands', async () => {
    const { rx, url } = await castPaused();
    const aUrl = url();
    jest
      .mocked(rx.remote.pause)
      .mockImplementation(async () =>
        rx.status({ playerState: 'paused', contentId: aUrl, position: 12 }),
      );
    const { result } = await renderHook(() => usePlayBook());
    const a = { connectionId: 'c1', libraryId: 2, path: 'A' };
    const tap = result.current(a, { at: { position: 100 } });
    await flush();
    await jest.advanceTimersByTimeAsync(20_300);
    await tap;
    expect(shown()).toBe('loading');
    await usePlayer.getState().toggle();
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'paused', trackIndex: 1 });
    await usePlayer.getState().toggle();
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'loading', trackIndex: 1 });
    expect(rx.remote.pause).not.toHaveBeenCalled();
    expect(rx.remote.play).not.toHaveBeenCalled();
    rx.status({ playerState: 'buffering', contentId: url(), position: 0 });
    rx.status({ playerState: 'paused', contentId: url(), position: 0 });
    expect(rx.remote.play).toHaveBeenCalledTimes(1);
    rx.status({ playerState: 'playing', contentId: url(), position: 1 });
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'playing', trackIndex: 1 });
  });

  /** The book playing on the receiver at 12 s, its next file asked for and the load never answered:
   * the receiver plays on in the first file, and the player is back there (20.7 s). */
  async function unansweredNextFile() {
    const cast = await castPaused();
    const { rx, url } = cast;
    await usePlayer.getState().toggle();
    const aUrl = url();
    rx.status({ contentId: aUrl, position: 12, currentItemId: 1 });
    jest.mocked(rx.remote.pause).mockClear();
    const skipping = usePlayer.getState().seekBook(100);
    await flush();
    expect(rx.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 0 });
    await jest.advanceTimersByTimeAsync(20_700);
    await skipping;
    rx.status({ contentId: aUrl, position: 32, currentItemId: 1 });
    expect(usePlayer.getState().snapshot).toMatchObject({ trackIndex: 0, position: 32 });
    return { ...cast, aUrl };
  }

  /** Paused at 22 s, the queue taken `at` ms after the press, playing at once. */
  async function takenLate(at: number, buffers = true) {
    const { rx, url, aUrl } = await unansweredNextFile();
    await jest.advanceTimersByTimeAsync(1_300);
    await usePlayer.getState().toggle();
    rx.status({ playerState: 'paused', contentId: aUrl, position: 33, currentItemId: 1 });
    await flush();
    await jest.advanceTimersByTimeAsync(at - 22_000);
    mockSaveProgress.mockClear();
    mockSent.length = 0;
    jest.mocked(rx.remote.pause).mockClear();
    const took = (playerState: CastMediaStatus['playerState']) =>
      rx.status({ playerState, contentId: url(), position: 0, currentItemId: 8 });
    if (buffers) took('buffering');
    took('playing');
    expect(usePlayer.getState().snapshot).toMatchObject({ trackIndex: 1, position: 0 });
    expect(rx.remote.pause).toHaveBeenCalledTimes(1);
    took('paused');
    await flush();
    const landed = { state: 'paused', trackIndex: 1, position: 0 };
    expect(usePlayer.getState().snapshot).toMatchObject(landed);
  }

  it.each([
    ['buffering first', 24_000, true],
    ['settled at once', 24_000, false],
    ['long after', 36_000, true],
  ])(
    'a queue taken late, paused meanwhile, is the place shown and saved (%s)',
    async (_n, at, b) => {
      await takenLate(at, b);
      expect(mockSaveProgress).toHaveBeenLastCalledWith(
        mockClient,
        expect.objectContaining({ path: 'A', position: 100 }),
      );
    },
  );

  it.each([24_000, 36_000])(
    'a queue taken late, paused meanwhile, is the place sent as listening (%s)',
    async (at) => {
      mockSync = true;
      await takenLate(at);
      expect(mockSent.at(-1)).toMatchObject({ start: 'jump', from_pos: 100, to_pos: 100 });
    },
  );

  it('a queue taken late with nothing pressed is where it plays on from, at once', async () => {
    const { rx, url } = await unansweredNextFile();
    await jest.advanceTimersByTimeAsync(3_300);
    const took = (position: number, playerState: CastMediaStatus['playerState'] = 'playing') =>
      rx.status({ playerState, contentId: url(), position, currentItemId: 8 });
    took(0, 'buffering');
    took(0);
    expect(usePlayer.getState().snapshot).toMatchObject({ state: 'playing', trackIndex: 1 });
    expect(rx.remote.pause).not.toHaveBeenCalled();
  });
});

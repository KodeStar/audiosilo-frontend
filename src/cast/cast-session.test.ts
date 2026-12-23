import { INITIAL_SNAPSHOT, type PlaybackService, type PlaybackSnapshot } from '@/playback/types';

const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ toast: (o: unknown) => mockToast(o) }));
jest.mock('@/lib/bootstrap', () => ({ bootstrapPlayback: async () => {} }));
const mockAdopt = jest.fn(async () => false);
const mockPlayer = { nowPlaying: null as unknown, adoptLoaded: mockAdopt };
const mockInitialize = jest.fn(async () => {
  if (!currentRouter()) routed(localEngine());
});
jest.mock('@/playback/store', () => ({
  initializePlayback: () => mockInitialize(),
  usePlayer: { getState: () => mockPlayer },
}));
// This install's mark on what it casts: what the statuses below carry as `sender`.
jest.mock('./cast-rejoin', () => ({
  ...jest.requireActual('./cast-rejoin'),
  castSender: { id: () => 'me', ready: async () => 'me' },
}));
jest.mock('@/stores/session', () => {
  // Every `onConnectionRemoved` handler (modules register theirs as they load).
  const removed: ((id: string) => void)[] = [];
  return {
    onConnectionRemoved: (fn: (id: string) => void) => {
      removed.push(fn);
      return () => {};
    },
    onConnectionRenamed: () => () => {},
    useSession: { subscribe: () => () => {} },
    removedHandlers: removed,
  };
});

/* eslint-disable import/first */
import { driveAppState } from '@/testing/app-state';

import { CastBlockedError } from './cast-prepare';
import { createRejoinRecords, REJOIN_MAX_AGE_MS, type RejoinRecord } from './cast-rejoin';
import {
  ENDING_STALE_MS,
  endCastForCar,
  SDK_RESUME_WAIT_MS,
  startCastSync,
  stopCasting,
  SUPPORT_RETRY_MS,
} from './cast-session';
import { useCast } from './cast-state';
import { setCastTrailSink } from './cast-trail';
import { currentRouter, forgetRouter, routed } from './routed-service';
import type { CastDriver, CastRemote, CastSessionEvent } from './types';
/* eslint-enable import/first */

function localEngine(): PlaybackService {
  const snap: PlaybackSnapshot = { ...INITIAL_SNAPSHOT };
  return {
    setup: async () => {},
    configure: async () => {},
    load: async () => {},
    play: async () => {},
    pause: async () => {},
    seekTo: async () => {},
    skipToTrack: async () => {},
    setRate: async () => {},
    setVolume: async () => {},
    reset: async () => {},
    getSnapshot: () => snap,
    subscribe: () => () => {},
  };
}

function remote(): CastRemote {
  return {
    load: jest.fn(async () => {}),
    play: jest.fn(async () => {}),
    pause: jest.fn(async () => {}),
    seek: jest.fn(async () => {}),
    setRate: jest.fn(async () => {}),
    stop: jest.fn(async () => {}),
    readStatus: jest.fn(async () => null),
    onStatus: () => () => {},
    onProgress: () => () => {},
  };
}

const appState = driveAppState();

function fakeDriver(supported: boolean | null = true) {
  let handler: ((e: CastSessionEvent) => void) | null = null;
  const driver: CastDriver & { fire(e: CastSessionEvent): void } = {
    supported: jest.fn(async () => supported),
    init: jest.fn(async () => true),
    subscribe: (h) => {
      handler = h;
      return () => {
        handler = null;
      };
    },
    current: jest.fn(async () => null),
    endSession: jest.fn(async () => {}),
    fire: (e) => handler?.(e),
  };
  return driver;
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe('startCastSync', () => {
  beforeEach(() => {
    forgetRouter();
    useCast.setState({ supported: null, status: 'off', deviceName: null });
    mockToast.mockClear();
    mockAdopt.mockClear();
    mockInitialize.mockClear();
    mockPlayer.nowPlaying = null;
  });

  it('marks a device that cannot cast and listens to nothing', async () => {
    const driver = fakeDriver(false);
    const stop = startCastSync({ driver });
    await flush();
    expect(useCast.getState().supported).toBe(false);
    expect(driver.init).not.toHaveBeenCalled();
    stop();
  });

  describe('a support check with no answer (Play services slow at a cold start)', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('is asked again until answered, never a "no" that hides the Cast button for good', async () => {
      const driver = fakeDriver(null);
      const stop = startCastSync({ driver });
      await flush();
      expect(useCast.getState().supported).toBeNull();
      expect(driver.init).not.toHaveBeenCalled();
      jest.advanceTimersByTime(SUPPORT_RETRY_MS[0]);
      await flush();
      expect(driver.supported).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(SUPPORT_RETRY_MS[1]);
      await flush();
      expect(driver.supported).toHaveBeenCalledTimes(3);
      expect(useCast.getState().supported).toBeNull();
      // Play services answer at last.
      jest.mocked(driver.supported).mockResolvedValue(true);
      jest.advanceTimersByTime(SUPPORT_RETRY_MS[2]);
      await flush();
      expect(useCast.getState().supported).toBe(true);
      expect(driver.init).toHaveBeenCalledTimes(1);
      // Known: asked no more.
      jest.advanceTimersByTime(600_000);
      appState.becomes('active');
      await flush();
      expect(driver.supported).toHaveBeenCalledTimes(4);
      stop();
    });

    it('is asked again as the app comes to the foreground, without waiting out the retry', async () => {
      const driver = fakeDriver(null);
      const stop = startCastSync({ driver });
      await flush();
      jest.mocked(driver.supported).mockResolvedValue(true);
      appState.becomes('background');
      appState.becomes('active');
      await flush();
      expect(useCast.getState().supported).toBe(true);
      expect(driver.supported).toHaveBeenCalledTimes(2);
      // The retry it replaced asks nothing more.
      jest.advanceTimersByTime(SUPPORT_RETRY_MS[0]);
      await flush();
      expect(driver.supported).toHaveBeenCalledTimes(2);
      stop();
    });

    it('stops the timer once the waits run out, and asks again only as the app comes back', async () => {
      const driver = fakeDriver(null);
      const stop = startCastSync({ driver });
      await flush();
      for (const wait of SUPPORT_RETRY_MS) {
        jest.advanceTimersByTime(wait);
        await flush();
      }
      expect(driver.supported).toHaveBeenCalledTimes(SUPPORT_RETRY_MS.length + 1);
      jest.advanceTimersByTime(600_000);
      await flush();
      expect(driver.supported).toHaveBeenCalledTimes(SUPPORT_RETRY_MS.length + 1);
      jest.mocked(driver.supported).mockResolvedValue(true);
      appState.becomes('active');
      await flush();
      expect(useCast.getState().supported).toBe(true);
      stop();
    });

    it('a driver that throws is a "no", not asked again', async () => {
      const driver = fakeDriver(null);
      jest.mocked(driver.supported).mockRejectedValueOnce(new Error('no sender'));
      const stop = startCastSync({ driver });
      await flush();
      expect(useCast.getState().supported).toBe(false);
      jest.advanceTimersByTime(600_000);
      appState.becomes('active');
      await flush();
      expect(driver.supported).toHaveBeenCalledTimes(1);
      stop();
    });

    it('a real "can\'t cast" answer still hides it, and is not asked again', async () => {
      const driver = fakeDriver(false);
      const stop = startCastSync({ driver });
      await flush();
      expect(useCast.getState().supported).toBe(false);
      jest.advanceTimersByTime(600_000);
      appState.becomes('active');
      await flush();
      expect(driver.supported).toHaveBeenCalledTimes(1);
      stop();
    });

    it('stops asking once sync stops', async () => {
      const driver = fakeDriver(null);
      const stop = startCastSync({ driver });
      await flush();
      stop();
      jest.advanceTimersByTime(600_000);
      appState.becomes('active');
      await flush();
      expect(driver.supported).toHaveBeenCalledTimes(1);
    });
  });

  it('switches the route to the receiver on a started session and back when it ends', async () => {
    const router = routed(localEngine());
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    expect(useCast.getState().supported).toBe(true);
    driver.fire({ type: 'starting' });
    expect(useCast.getState().status).toBe('connecting');
    driver.fire({ type: 'started', remote: remote(), deviceName: 'Living room' });
    await flush();
    expect(useCast.getState()).toMatchObject({ status: 'connected', deviceName: 'Living room' });
    expect(router.castRoute()).not.toBeNull();
    driver.fire({ type: 'ended' });
    await flush();
    expect(router.castRoute()).toBeNull();
    expect(useCast.getState().status).toBe('off');
    stop();
  });

  it('becomes the route once the store creates its engine, for a session that came first', async () => {
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    const router = routed(localEngine()); // the first play
    await flush();
    expect(router.castRoute()).not.toBeNull();
    stop();
  });

  it("keeps a new session waiting for the phone load when the previous receiver's read returns", async () => {
    const phoneLoad = Promise.withResolvers<void>();
    const router = routed({ ...localEngine(), load: () => phoneLoad.promise });
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    const first = remote();
    driver.fire({ type: 'started', remote: first });
    await flush();
    const finalRead = Promise.withResolvers<null>();
    jest.mocked(first.readStatus).mockReturnValueOnce(finalRead.promise);
    driver.fire({ type: 'ending' });
    // The car brings the route home while the session's final read is still out.
    await expect(endCastForCar(driver)).resolves.toBe(true);

    const load = router.load([], 0, 0);
    const next = remote();
    driver.fire({ type: 'started', remote: next });
    await flush();
    // It waits for the read of the receiver it replaces (fe#458).
    expect(router.beginningCast()).toBe(false);
    driver.fire({ type: 'ended' });
    finalRead.resolve(null);
    await flush();
    expect(useCast.getState().status).toBe('connected');
    expect(router.beginningCast()).toBe(true);
    phoneLoad.resolve();
    await load;
    await flush();
    await router.play();
    expect(next.play).toHaveBeenCalledTimes(1);
    stop();
  });

  it("keeps a resumed session on the route when the previous receiver's read returns", async () => {
    const router = routed(localEngine());
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    const first = remote();
    driver.fire({ type: 'started', remote: first });
    await flush();
    const finalRead = Promise.withResolvers<null>();
    jest.mocked(first.readStatus).mockReturnValueOnce(finalRead.promise);
    driver.fire({ type: 'ending' });
    driver.fire({ type: 'ended' });
    await flush();
    expect(router.isCasting()).toBe(true); // the hand-back still needs the receiver's place

    const next = remote();
    driver.fire({ type: 'resumed', remote: next });
    await flush();
    finalRead.resolve(null);
    await flush();
    await router.play();
    expect(next.play).toHaveBeenCalledTimes(1);
    stop();
  });

  it('a session that ended before the stores were ready never becomes the route', async () => {
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    driver.fire({ type: 'started', remote: remote() });
    driver.fire({ type: 'ended' });
    await flush();
    const router = routed(localEngine());
    await flush();
    expect(router.castRoute()).toBeNull();
    stop();
  });

  it('ends a session that took the route between its ending and its end', async () => {
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    driver.fire({ type: 'ending' });
    const router = routed(localEngine()); // the stores' engine arrives as the session ends
    await flush();
    expect(router.castRoute()).not.toBeNull();
    driver.fire({ type: 'ended' });
    await flush();
    expect(router.castRoute()).toBeNull();
    expect(router.isCasting()).toBe(false);
    stop();
  });

  it('explains a book that cannot be cast and ends the session', async () => {
    const router = routed(localEngine());
    const driver = fakeDriver();
    const stop = startCastSync({ driver });
    await flush();
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    router.onCastFailed?.(new CastBlockedError('codec'));
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.any(String), description: expect.any(String) }),
    );
    expect(driver.endSession).toHaveBeenCalledWith(true);
    stop();
  });

  it('names an episode that cannot be cast as an episode (R-21)', async () => {
    const router = routed(localEngine());
    const driver = fakeDriver();
    const stop = startCastSync({ driver });
    await flush();
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    router.onCastFailed?.(new CastBlockedError('episode'));
    expect(mockToast).toHaveBeenCalledWith({
      title: "This episode can't be cast",
      description: "Podcast episodes can't be cast yet, so this one stays on this device.",
    });
    expect(driver.endSession).toHaveBeenCalledWith(true);
    stop();
  });

  it('picks up a session already running at launch (the app was relaunched mid-cast)', async () => {
    const router = routed(localEngine());
    const driver = fakeDriver();
    const rx = remote();
    (driver.current as jest.Mock).mockResolvedValue({ remote: rx, deviceName: 'Kitchen' });
    (rx.readStatus as jest.Mock).mockResolvedValue({
      playerState: 'playing',
      position: 321,
      rate: 1.5,
      customIndex: 1,
      sender: 'me',
      book: { connectionId: 'srv.1', libraryId: 2, path: 'A/B' },
    });
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    expect(router.castRoute()).not.toBeNull();
    expect(mockAdopt).toHaveBeenCalledWith({
      connectionId: 'srv.1',
      libraryId: 2,
      path: 'A/B',
      trackIndex: 1,
      position: 321,
      rate: 1.5,
      playing: true,
    });
    stop();
  });

  it('adopts the file named by the receiver item even when its old index differs', async () => {
    routed(localEngine());
    const driver = fakeDriver();
    const rx = remote();
    const url = (file: string) =>
      'https://receiver/api/v1/libraries/2/stream?path=' + encodeURIComponent(file);
    jest.mocked(rx.readStatus).mockResolvedValue({
      playerState: 'paused',
      position: 17,
      rate: 1,
      customIndex: 1,
      currentItemId: 42,
      queueItemIds: [42, 67],
      queueContentIds: [url('A/B 2.mp3'), url('A/B 1.mp3')],
      sender: 'me',
      book: { connectionId: 'c', libraryId: 2, path: 'A' },
    });
    const stop = startCastSync({ driver });
    await flush();
    driver.fire({ type: 'resumed', remote: rx });
    await flush();
    expect(mockAdopt).toHaveBeenCalledWith(
      expect.objectContaining({
        files: ['A/B 2.mp3', 'A/B 1.mp3'],
        currentFile: 'A/B 2.mp3',
        position: 17,
      }),
    );
    stop();
  });

  it('keeps a receiver queue that names no current file out of the adopted order', async () => {
    routed(localEngine());
    const driver = fakeDriver();
    const rx = remote();
    const url = (file: string) =>
      'https://receiver/api/v1/libraries/2/stream?path=' + encodeURIComponent(file);
    jest.mocked(rx.readStatus).mockResolvedValue({
      playerState: 'paused',
      position: 17,
      rate: 1,
      customIndex: null,
      currentItemId: null,
      queueItemIds: [42, 67],
      queueContentIds: [url('A/B 2.mp3'), url('A/B 3.mp3')],
      sender: 'me',
      book: { connectionId: 'c', libraryId: 2, path: 'A' },
    });
    const stop = startCastSync({ driver });
    await flush();
    driver.fire({ type: 'resumed', remote: rx });
    await flush();
    expect(mockAdopt).toHaveBeenCalledTimes(1);
    const [adopted] = (mockAdopt.mock.calls as unknown as [object][])[0];
    expect(adopted).not.toHaveProperty('files');
    expect(adopted).not.toHaveProperty('currentFile');
    stop();
  });

  it('finding 11: adoption adds the transcode starting offset to receiver time', async () => {
    routed(localEngine());
    const driver = fakeDriver();
    const rx = remote();
    (rx.readStatus as jest.Mock).mockResolvedValue({
      playerState: 'playing',
      position: 20,
      rate: 1,
      customIndex: 0,
      sender: 'me',
      book: { connectionId: 'srv.1', libraryId: 2, path: 'B' },
      contentId: 'https://h/stream?path=B.mp3&transcode=1&t=1800',
    });
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    driver.fire({ type: 'resumed', remote: rx });
    await flush();
    expect(mockAdopt).toHaveBeenCalledWith(expect.objectContaining({ position: 1820 }));
    stop();
  });

  it('finding 12: a cold resumed session initializes its router and reads the receiver', async () => {
    expect(currentRouter()).toBeNull();
    const driver = fakeDriver();
    const rx = remote();
    (driver.current as jest.Mock).mockResolvedValue({ remote: rx });
    (rx.readStatus as jest.Mock).mockResolvedValue({
      playerState: 'playing',
      position: 80,
      rate: 1,
      customIndex: 0,
      sender: 'me',
      book: { connectionId: 'srv.1', libraryId: 2, path: 'B' },
    });
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    expect(mockInitialize).toHaveBeenCalledTimes(1);
    expect(currentRouter()?.castRoute()).not.toBeNull();
    expect(mockAdopt).toHaveBeenCalledWith(expect.objectContaining({ position: 80 }));
    expect(rx.load).not.toHaveBeenCalled();
    expect(rx.play).not.toHaveBeenCalled();
    stop();
  });

  it('reads the receiver again when the app comes back, without a second handover', async () => {
    const router = routed(localEngine());
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    const route = router.castRoute()!;
    const refresh = jest.spyOn(route, 'refresh');
    driver.fire({ type: 'suspended' });
    driver.fire({ type: 'resumed', remote: remote() });
    await flush();
    expect(router.castRoute()).toBe(route);
    expect(refresh).toHaveBeenCalled();
    stop();
  });

  it("the session's last read, as it ends, is a final one (no mint, no reload)", async () => {
    const router = routed(localEngine());
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    const refresh = jest.spyOn(router.castRoute()!, 'refresh');
    driver.fire({ type: 'ending' });
    expect(refresh).toHaveBeenCalledWith({ final: true });
    stop();
  });
});

describe('endCastForCar (finding 9)', () => {
  beforeEach(() => forgetRouter());

  it("brings the receiver's place home first, then ends the session and stops the receiver", async () => {
    const router = routed(localEngine());
    const order: string[] = [];
    const cast = {
      refresh: jest.fn(async () => void order.push('read the place')),
    };
    jest.spyOn(router, 'isCasting').mockReturnValue(true);
    jest.spyOn(router, 'castRoute').mockReturnValue(cast as never);
    jest.spyOn(router, 'castSession').mockReturnValue(cast as never);
    const endCast = jest
      .spyOn(router, 'endCast')
      .mockImplementation(async () => void order.push('hand back'));
    const driver = fakeDriver();
    (driver.endSession as jest.Mock).mockImplementation(async (stop: boolean) => {
      order.push(`end session (stop ${stop})`);
    });
    await expect(endCastForCar(driver)).resolves.toBe(true);
    expect(order).toEqual(['read the place', 'hand back', 'end session (stop true)']);
    // The last read: it never mints nor reloads for the receiver it leaves.
    expect(cast.refresh).toHaveBeenCalledWith({ final: true });
    // Only the session it read is handed back (fe#458): a session that replaced it is not.
    expect(endCast).toHaveBeenCalledWith(cast);
  });

  it('does nothing when nothing is cast', async () => {
    routed(localEngine());
    const driver = fakeDriver();
    await expect(endCastForCar(driver)).resolves.toBe(false);
    expect(driver.endSession).not.toHaveBeenCalled();
  });

  // A session waiting for the phone's load (`beginningCast`) would take the route, and the
  // car's play with it, once that load landed.
  it('ends a session still waiting to take the route, which then never takes it', async () => {
    const held: { land: () => void } = { land: () => {} };
    const router = routed({
      ...localEngine(),
      load: () =>
        new Promise<void>((resolve) => {
          held.land = resolve;
        }),
    });
    const start = router.load([], 0, 0);
    const cast = { detach: jest.fn() };
    const begin = router.beginCast(cast as never);
    expect(router.beginningCast()).toBe(true);
    const driver = fakeDriver();
    await expect(endCastForCar(driver)).resolves.toBe(true);
    expect(driver.endSession).toHaveBeenCalledWith(true);
    held.land();
    await start;
    await begin;
    expect(router.isCasting()).toBe(false);
    expect(cast.detach).toHaveBeenCalled();
  });
});

/** A rejoin record kept in memory, `value` the stored document. */
function memoryRecords(initial: RejoinRecord | null = null) {
  let value: unknown = initial;
  const records = createRejoinRecords({
    get: async () => value,
    set: async (v) => {
      value = v;
    },
    remove: async () => {
      value = null;
    },
  });
  return { records, value: () => value };
}

/** A phone engine whose reports the test makes (`emit`). */
function emittingEngine() {
  const listeners = new Set<(s: PlaybackSnapshot) => void>();
  let snap: PlaybackSnapshot = { ...INITIAL_SNAPSHOT };
  const engine: PlaybackService = {
    ...localEngine(),
    getSnapshot: () => snap,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  return {
    engine,
    emit: (s: Partial<PlaybackSnapshot>) => {
      snap = { ...snap, ...s };
      for (const l of listeners) l(snap);
    },
  };
}

describe('Android rejoin (fe#593, fe#352 A4)', () => {
  const NOW = 10_000_000;
  const BOOK = { connectionId: 'srv.1', libraryId: 2, path: 'B' };
  const RECORD: RejoinRecord = { deviceId: 'tv-1', at: NOW - 60_000, connectionId: 'srv.1' };
  const playingHere = (rx: CastRemote) =>
    jest.mocked(rx.readStatus).mockResolvedValue({
      playerState: 'playing',
      position: 61,
      rate: 1,
      customIndex: 0,
      book: BOOK,
      sender: 'me',
    });

  function rejoinDriver() {
    const driver = fakeDriver();
    const rejoin = jest.fn(async (_id: string, _wait: number, _cancelled: () => boolean) => true);
    return Object.assign(driver, { rejoin });
  }

  /** The store takes the receiver's book (`adoptLoaded`). */
  const adoptsBook = () =>
    mockAdopt.mockImplementation(async () => {
      mockPlayer.nowPlaying = { ...BOOK, queue: { tracks: [], chapterClips: [] } };
      return true;
    });

  beforeEach(() => {
    forgetRouter();
    useCast.setState({ supported: null, status: 'off', deviceName: null });
    mockToast.mockClear();
    mockAdopt.mockReset();
    mockAdopt.mockResolvedValue(false);
    mockPlayer.nowPlaying = null;
  });

  it('joins the recorded device at launch and adopts the book the TV plays on', async () => {
    const { records, value } = memoryRecords(RECORD);
    const driver = rejoinDriver();
    adoptsBook();
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    expect(driver.rejoin).toHaveBeenCalledWith('tv-1', 15_000, expect.any(Function));
    // The SDK starts a session on the device: it joins the receiver app running there.
    const rx = remote();
    playingHere(rx);
    driver.fire({ type: 'starting' });
    driver.fire({ type: 'started', remote: rx, deviceName: 'Upstairs TV', deviceId: 'tv-1' });
    await flush();
    await flush();
    expect(useCast.getState()).toMatchObject({ status: 'connected', deviceName: 'Upstairs TV' });
    expect(currentRouter()?.castRoute()).not.toBeNull();
    expect(mockAdopt).toHaveBeenCalledWith(
      expect.objectContaining({ ...BOOK, position: 61, playing: true }),
    );
    // Taken as it plays: nothing loaded on the receiver, nothing paused or stopped there.
    expect(rx.load).not.toHaveBeenCalled();
    expect(rx.pause).not.toHaveBeenCalled();
    expect(driver.endSession).not.toHaveBeenCalled();
    // The session on the route is recorded again, for the next relaunch.
    expect(value()).toMatchObject({ deviceId: 'tv-1', at: NOW, connectionId: 'srv.1' });
    stop();
  });

  it('leaves a receiver that holds nothing of ours without stopping it, and forgets the record', async () => {
    const { records, value } = memoryRecords(RECORD);
    const driver = rejoinDriver();
    const stop = startCastSync({
      driver,
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    const rx = remote(); // its status read says no media
    driver.fire({ type: 'started', remote: rx, deviceId: 'tv-1' });
    await flush();
    expect(driver.endSession).toHaveBeenCalledWith(false);
    expect(useCast.getState().status).toBe('off');
    expect(currentRouter()?.castRoute() ?? null).toBeNull();
    expect(value()).toBeNull();
    stop();
  });

  it("leaves another person's book on the receiver", async () => {
    const { records } = memoryRecords({ ...RECORD, connectionId: 'srv.9' });
    const driver = rejoinDriver();
    const stop = startCastSync({
      driver,
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    const rx = remote();
    playingHere(rx);
    driver.fire({ type: 'started', remote: rx, deviceId: 'tv-1' });
    await flush();
    expect(driver.endSession).toHaveBeenCalledWith(false);
    expect(mockAdopt).not.toHaveBeenCalled();
    stop();
  });

  it('never joins a record older than a cast token, nor with none', async () => {
    const old = memoryRecords({ ...RECORD, at: NOW - REJOIN_MAX_AGE_MS });
    const driver = rejoinDriver();
    let stop = startCastSync({
      driver,
      rejoin: old.records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    expect(driver.rejoin).not.toHaveBeenCalled();
    expect(old.value()).toBeNull();
    stop();
    stop = startCastSync({
      driver,
      rejoin: memoryRecords().records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    expect(driver.rejoin).not.toHaveBeenCalled();
    stop();
  });

  it('says nothing when its own start fails, and forgets the record', async () => {
    const { records, value } = memoryRecords(RECORD);
    const driver = rejoinDriver();
    const stop = startCastSync({
      driver,
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    driver.fire({ type: 'startFailed', error: 'TIMEOUT' });
    await flush();
    expect(mockToast).not.toHaveBeenCalled();
    expect(value()).toBeNull();
    stop();
  });

  it('records the session that takes the route; an end the app asked for forgets it', async () => {
    routed(localEngine());
    const { records, value } = memoryRecords();
    const driver = rejoinDriver();
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    driver.fire({ type: 'started', remote: remote(), deviceName: 'Upstairs TV', deviceId: 'tv-1' });
    await flush();
    expect(value()).toEqual({ deviceId: 'tv-1', at: NOW });
    driver.fire({ type: 'ending' });
    driver.fire({ type: 'ended' }); // Stop casting: no error
    await flush();
    expect(value()).toBeNull();
    stop();
  });

  it('a Wi-Fi drop keeps the record, and the Wi-Fi back joins the session again', async () => {
    const { engine } = emittingEngine();
    routed(engine);
    const { records, value } = memoryRecords();
    const driver = rejoinDriver();
    let lanBack: () => void = () => {};
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: (fn) => {
        lanBack = fn;
        return () => {};
      },
    });
    await flush();
    mockPlayer.nowPlaying = { ...BOOK, queue: { tracks: [], chapterClips: [] } };
    driver.fire({ type: 'started', remote: remote(), deviceId: 'tv-1' });
    await flush();
    driver.fire({ type: 'ending' });
    driver.fire({ type: 'ended', error: 'NETWORK_ERROR' });
    await flush();
    expect(value()).toMatchObject({ deviceId: 'tv-1', connectionId: 'srv.1', droppedAt: NOW });
    expect(driver.rejoin).not.toHaveBeenCalled();
    lanBack();
    await flush();
    expect(driver.rejoin).toHaveBeenCalledWith('tv-1', 15_000, expect.any(Function));
    stop();
  });

  it('a play on the phone after the drop forgets the record: never two players of one book', async () => {
    const phone = emittingEngine();
    routed(phone.engine);
    const { records, value } = memoryRecords();
    const driver = rejoinDriver();
    let lanBack: () => void = () => {};
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: (fn) => {
        lanBack = fn;
        return () => {};
      },
    });
    await flush();
    mockPlayer.nowPlaying = { ...BOOK, queue: { tracks: [], chapterClips: [] } };
    driver.fire({ type: 'started', remote: remote(), deviceId: 'tv-1' });
    await flush();
    driver.fire({ type: 'ending' });
    driver.fire({ type: 'ended', error: 'NETWORK_ERROR' });
    await flush();
    phone.emit({ state: 'playing' });
    await flush();
    expect(value()).toBeNull();
    lanBack();
    await flush();
    expect(driver.rejoin).not.toHaveBeenCalled();
    stop();
  });

  it('Stop casting and the car forget the record before the session ends', async () => {
    const stopped = memoryRecords(RECORD);
    await stopCasting(fakeDriver(), stopped.records);
    expect(stopped.value()).toBeNull();

    const router = routed(localEngine());
    jest.spyOn(router, 'isCasting').mockReturnValue(true);
    const car = memoryRecords(RECORD);
    await endCastForCar(fakeDriver(), car.records);
    expect(car.value()).toBeNull();
  });

  it('never joins a record that names no person: no book of this phone was on the receiver', async () => {
    const { records, value } = memoryRecords({ deviceId: 'tv-1', at: NOW - 60_000 });
    const driver = rejoinDriver();
    const stop = startCastSync({
      driver,
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    expect(driver.rejoin).not.toHaveBeenCalled();
    expect(value()).toBeNull();
    stop();
  });

  it("takes the SDK's own resume during the rejoin's look as the rejoin: adopted, never handed over", async () => {
    const { records } = memoryRecords(RECORD);
    const driver = rejoinDriver();
    // Still looking for the device when the SDK resumes its session by itself.
    driver.rejoin.mockImplementation(() => new Promise<boolean>(() => {}));
    // The phone holds the book (taken back at a drop), at an older place than the TV's.
    mockPlayer.nowPlaying = { ...BOOK, queue: { tracks: [], chapterClips: [] } };
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    expect(driver.rejoin).toHaveBeenCalled();
    const rx = remote();
    playingHere(rx);
    driver.fire({ type: 'resumed', remote: rx, deviceId: 'tv-1' });
    await flush();
    await flush();
    expect(mockAdopt).toHaveBeenCalledWith(expect.objectContaining({ ...BOOK, position: 61 }));
    expect(rx.load).not.toHaveBeenCalled();
    stop();
  });

  it("forgets a removed connection's record", async () => {
    const { records, value } = memoryRecords({ ...RECORD, droppedAt: NOW });
    const driver = rejoinDriver();
    driver.rejoin.mockImplementation(() => new Promise<boolean>(() => {}));
    const handlers = jest.requireMock<{ removedHandlers: ((id: string) => void)[] }>(
      '@/stores/session',
    ).removedHandlers;
    const before = handlers.length;
    const stop = startCastSync({
      driver,
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    const removed = handlers.slice(before);
    for (const fn of removed) fn('srv.2');
    await flush();
    expect(value()).not.toBeNull();
    for (const fn of removed) fn('srv.1');
    await flush();
    expect(value()).toBeNull();
    stop();
  });

  it('leaves the session a rejoin asked for after it was called off, never taking it as a cast', async () => {
    const { records, value } = memoryRecords(RECORD);
    const driver = rejoinDriver();
    const asked = Promise.withResolvers<boolean>();
    driver.rejoin.mockImplementation(() => asked.promise);
    mockPlayer.nowPlaying = { ...BOOK, queue: { tracks: [], chapterClips: [] } };
    const handlers = jest.requireMock<{ removedHandlers: ((id: string) => void)[] }>(
      '@/stores/session',
    ).removedHandlers;
    const before = handlers.length;
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    // The person is removed while the session is being asked; the route was selected anyway.
    for (const fn of handlers.slice(before)) fn('srv.1');
    await flush();
    expect(value()).toBeNull();
    asked.resolve(true);
    await flush();
    const rx = remote();
    playingHere(rx);
    driver.fire({ type: 'starting' });
    driver.fire({ type: 'started', remote: rx, deviceId: 'tv-1' });
    await flush();
    await flush();
    expect(driver.endSession).toHaveBeenCalledWith(false);
    expect(rx.load).not.toHaveBeenCalled();
    expect(mockAdopt).not.toHaveBeenCalled();
    expect(useCast.getState().status).toBe('off');
    stop();
  });

  it("takes its own session's late start as the rejoin, however long its start took", async () => {
    jest.useFakeTimers();
    try {
      const { records } = memoryRecords(RECORD);
      const driver = rejoinDriver();
      adoptsBook();
      const stop = startCastSync({
        driver,
        prepare: async () => ({ items: [] }),
        rejoin: records,
        now: () => NOW,
        watchLan: () => () => {},
      });
      await flush();
      expect(driver.rejoin).toHaveBeenCalled();
      driver.fire({ type: 'starting' });
      // A slow join (a busy UI thread, poor Wi-Fi just back): past the rejoin's own wait.
      jest.advanceTimersByTime(40_000);
      const rx = remote();
      playingHere(rx);
      driver.fire({ type: 'started', remote: rx, deviceId: 'tv-1' });
      await flush();
      await flush();
      expect(mockAdopt).toHaveBeenCalledWith(expect.objectContaining({ ...BOOK, position: 61 }));
      expect(rx.load).not.toHaveBeenCalled();
      stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('gives way to a book the phone starts as the rejoin takes the route', async () => {
    const landed = Promise.withResolvers<void>();
    const router = routed({ ...localEngine(), load: () => landed.promise });
    const { records, value } = memoryRecords(RECORD);
    const driver = rejoinDriver();
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    const rx = remote();
    playingHere(rx);
    driver.fire({ type: 'started', remote: rx, deviceId: 'tv-1' });
    // The listener starts a book here while the receiver is read (still loading: no `playing`).
    const start = router.load([], 0, 0, [], BOOK);
    await flush();
    landed.resolve();
    await start;
    await flush();
    expect(router.castRoute()).toBeNull();
    expect(mockAdopt).not.toHaveBeenCalled();
    expect(driver.endSession).toHaveBeenCalledWith(false);
    expect(value()).toBeNull();
    stop();
  });

  it('asks a joined receiver again while it gives no answer, before leaving it', async () => {
    jest.useFakeTimers();
    try {
      const { records, value } = memoryRecords(RECORD);
      const driver = rejoinDriver();
      adoptsBook();
      const stop = startCastSync({
        driver,
        prepare: async () => ({ items: [] }),
        rejoin: records,
        now: () => NOW,
        watchLan: () => () => {},
      });
      await flush();
      const rx = remote();
      playingHere(rx);
      // A cold start's first reads time out: no answer is not "nothing of ours".
      jest.mocked(rx.readStatus).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
      driver.fire({ type: 'started', remote: rx, deviceId: 'tv-1' });
      await jest.advanceTimersByTimeAsync(2_000);
      await flush();
      expect(driver.endSession).not.toHaveBeenCalled();
      expect(mockAdopt).toHaveBeenCalledWith(expect.objectContaining({ ...BOOK, position: 61 }));
      expect(value()).toMatchObject({ deviceId: 'tv-1', at: NOW });
      stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves a rejoined session whose receiver queue could not be rebuilt', async () => {
    const { records, value } = memoryRecords(RECORD);
    const driver = rejoinDriver();
    adoptsBook();
    const stop = startCastSync({
      driver,
      // No cast token (the server out of reach): the route never learns the receiver's queue.
      prepare: async () => {
        throw new Error('unreachable');
      },
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    const rx = remote();
    playingHere(rx);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    driver.fire({ type: 'started', remote: rx, deviceId: 'tv-1' });
    await flush();
    await flush();
    warn.mockRestore();
    expect(driver.endSession).toHaveBeenCalledWith(false);
    expect(value()).toBeNull();
    stop();
  });

  it('tries the rejoin at once when the network ends a session after the Wi-Fi is back', async () => {
    routed(localEngine());
    const { records } = memoryRecords();
    const driver = rejoinDriver();
    driver.rejoin.mockResolvedValue(false);
    let onLan = false;
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
      lanNow: async () => onLan,
    });
    await flush();
    mockPlayer.nowPlaying = { ...BOOK, queue: { tracks: [], chapterClips: [] } };
    driver.fire({ type: 'started', remote: remote(), deviceId: 'tv-1' });
    await flush();
    driver.fire({ type: 'ended', error: 'NETWORK_ERROR' }); // the Wi-Fi still down
    await flush();
    expect(driver.rejoin).not.toHaveBeenCalled();
    driver.fire({ type: 'started', remote: remote(), deviceId: 'tv-1' });
    await flush();
    onLan = true;
    driver.fire({ type: 'ended', error: 'NETWORK_ERROR' }); // its reconnect failed, Wi-Fi back
    await flush();
    expect(driver.rejoin).toHaveBeenCalledWith('tv-1', 15_000, expect.any(Function));
    stop();
  });

  it('puts a look off while the app is in the background, and looks once it is back', async () => {
    const { records, value } = memoryRecords({ ...RECORD, droppedAt: NOW });
    const driver = rejoinDriver();
    driver.rejoin.mockResolvedValue(false);
    let lanBack: () => void = () => {};
    const stop = startCastSync({
      driver,
      rejoin: records,
      now: () => NOW,
      watchLan: (fn) => {
        lanBack = fn;
        return () => {};
      },
    });
    await flush();
    expect(driver.rejoin).toHaveBeenCalledTimes(1);
    appState.becomes('background');
    lanBack(); // the Wi-Fi back with the phone in a pocket: the TV cannot be found from here
    await flush();
    expect(driver.rejoin).toHaveBeenCalledTimes(1);
    expect(value()).toMatchObject({ searches: 1 });
    appState.becomes('active');
    await flush();
    expect(driver.rejoin).toHaveBeenCalledTimes(2);
    expect(value()).toMatchObject({ searches: 2 });
    stop();
  });

  it('a session started from the Cast dialog replaces the record, also one with no device id', async () => {
    routed(localEngine());
    const { records, value } = memoryRecords({ ...RECORD, droppedAt: NOW, searches: 1 });
    const driver = rejoinDriver();
    driver.rejoin.mockResolvedValue(false);
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    // The device's id read timed out: no record of another device stands for this session.
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    expect(value()).toBeNull();
    stop();
  });

  it("leaves the same person's cast from another of their devices, saying nothing", async () => {
    const { records, value } = memoryRecords(RECORD);
    const driver = rejoinDriver();
    const stop = startCastSync({
      driver,
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    // The tablet cast the same person's book there meanwhile: its media carries its own mark.
    const rx = remote();
    jest.mocked(rx.readStatus).mockResolvedValue({
      playerState: 'playing',
      position: 61,
      rate: 1,
      customIndex: 0,
      book: BOOK,
      sender: 'tablet',
    });
    driver.fire({ type: 'starting' });
    driver.fire({ type: 'started', remote: rx, deviceName: 'Upstairs TV', deviceId: 'tv-1' });
    await flush();
    await flush();
    expect(driver.endSession).toHaveBeenCalledWith(false);
    expect(mockAdopt).not.toHaveBeenCalled();
    expect(rx.load).not.toHaveBeenCalled();
    expect(rx.pause).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalled();
    expect(useCast.getState().status).toBe('off');
    expect(currentRouter()?.castRoute() ?? null).toBeNull();
    expect(value()).toBeNull();
    stop();
  });

  it("never adopts another device's cast in a session the SDK resumed by itself", async () => {
    const { records } = memoryRecords();
    const driver = rejoinDriver();
    const rx = remote();
    jest.mocked(rx.readStatus).mockResolvedValue({
      playerState: 'playing',
      position: 61,
      rate: 1,
      customIndex: 0,
      book: BOOK,
      sender: 'tablet',
    });
    jest.mocked(driver.current).mockResolvedValue({ remote: rx, deviceId: 'tv-1' });
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    await flush();
    expect(driver.rejoin).not.toHaveBeenCalled();
    expect(mockAdopt).not.toHaveBeenCalled();
    expect(rx.load).not.toHaveBeenCalled();
    // Left playing there: the session left, the receiver never stopped, no cast said.
    expect(driver.endSession).toHaveBeenCalledWith(false);
    expect(rx.stop).not.toHaveBeenCalled();
    expect(useCast.getState().status).toBe('off');
    stop();
  });

  it('keeps a resumed session whose receiver gives no answer where no rejoin runs (iOS)', async () => {
    jest.useFakeTimers();
    try {
      routed(emittingEngine().engine);
      const driver = rejoinDriver();
      const rx = remote();
      jest.mocked(rx.readStatus).mockResolvedValue(undefined);
      jest.mocked(driver.current).mockResolvedValue({ remote: rx, deviceId: 'tv-1' });
      const stop = startCastSync({
        driver,
        prepare: async () => ({ items: [] }),
        rejoin: null,
        now: () => NOW,
        watchLan: () => () => {},
      });
      await flush();
      await jest.advanceTimersByTimeAsync(30_000);
      // Every read of the adoption asked, none answered: the session kept, no rejoin to follow.
      expect(jest.mocked(rx.readStatus).mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(driver.endSession).not.toHaveBeenCalled();
      expect(driver.rejoin).not.toHaveBeenCalled();
      expect(useCast.getState().status).not.toBe('off');
      stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it("marks every load this phone sends with this install's mark", async () => {
    const phone = emittingEngine();
    const router = routed(phone.engine);
    const tracks = [{ id: '2:B/1.mp3', url: 'file:///1.mp3', title: 'B', duration: 600 }];
    await router.load(tracks, 0, 10, [], BOOK);
    phone.emit({ state: 'paused', trackIndex: 0, position: 10 });
    const driver = rejoinDriver();
    const stop = startCastSync({
      driver,
      prepare: async () => ({
        items: [
          {
            index: 0,
            url: 'https://h/s?token=CAST',
            contentType: 'audio/mpeg',
            title: 'B',
            transcoded: false,
            duration: 600,
          },
        ],
      }),
      rejoin: memoryRecords().records,
      now: () => NOW,
      watchLan: () => () => {},
    });
    await flush();
    const rx = remote();
    driver.fire({ type: 'started', remote: rx, deviceId: 'tv-1' });
    await flush();
    await flush();
    expect(rx.load).toHaveBeenCalledWith(expect.objectContaining({ sender: 'me', book: BOOK }));
    stop();
  });

  it("keeps the record for the Wi-Fi drop code the Pixel gives, not for Google Home's stop", async () => {
    routed(localEngine());
    const { records, value } = memoryRecords();
    const driver = rejoinDriver();
    const stop = startCastSync({
      driver,
      prepare: async () => ({ items: [] }),
      rejoin: records,
      now: () => NOW,
      watchLan: () => () => {},
      lanNow: async () => false,
    });
    await flush();
    mockPlayer.nowPlaying = { ...BOOK, queue: { tracks: [], chapterClips: [] } };
    driver.fire({ type: 'started', remote: remote(), deviceId: 'tv-1' });
    await flush();
    driver.fire({ type: 'ending' });
    driver.fire({ type: 'ended', error: 'Cast session status code 2155' });
    await flush();
    expect(value()).toMatchObject({ deviceId: 'tv-1', droppedAt: NOW });
    // Cast again, then stopped from Google Home: an end for good.
    driver.fire({ type: 'started', remote: remote(), deviceId: 'tv-1' });
    await flush();
    driver.fire({ type: 'ending' });
    driver.fire({ type: 'ended', error: 'Cast controller status code 2055' });
    await flush();
    expect(value()).toBeNull();
    expect(driver.rejoin).not.toHaveBeenCalled();
    stop();
  });

  describe("the SDK's own resume at launch (fe#593)", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    /** A launch whose SDK holds a session (`current`) on the recorded TV. */
    function launchResuming(rx: CastRemote, record: RejoinRecord | null = RECORD) {
      const { records, value } = memoryRecords(record);
      const driver = rejoinDriver();
      jest.mocked(driver.current).mockResolvedValue({
        remote: rx,
        deviceId: 'tv-1',
        deviceName: 'Upstairs TV',
      });
      const lines: string[] = [];
      setCastTrailSink((line) => lines.push(line));
      const stop = startCastSync({
        driver,
        prepare: async () => ({ items: [] }),
        rejoin: records,
        now: () => NOW,
        watchLan: () => () => {},
      });
      return {
        driver,
        value,
        lines,
        stop: () => {
          stop();
          setCastTrailSink(null);
        },
      };
    }

    it('leaves a resume that never connects and rejoins the device, the record kept', async () => {
      const rx = remote();
      // A session still resuming has no media channel: every read goes unanswered.
      jest.mocked(rx.readStatus).mockResolvedValue(undefined);
      const { driver, value, lines, stop } = launchResuming(rx);
      await flush();
      // Connecting while it waits, never "Casting" with no book.
      expect(useCast.getState().status).toBe('connecting');
      await jest.advanceTimersByTimeAsync(SDK_RESUME_WAIT_MS - 1_000);
      expect(driver.endSession).not.toHaveBeenCalled();
      expect(driver.rejoin).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2_000);
      expect(driver.endSession).toHaveBeenCalledWith(false); // the receiver never stopped
      expect(useCast.getState()).toMatchObject({ status: 'off', deviceName: null });
      expect(lines).toContain(
        `[cast] launch: the SDK resume did not connect in ${SDK_RESUME_WAIT_MS} ms, left`,
      );
      // The session it left ends with no error: the record stays, and the rejoin looks.
      driver.fire({ type: 'ending' });
      driver.fire({ type: 'ended' });
      await flush();
      expect(driver.rejoin).toHaveBeenCalledWith('tv-1', 15_000, expect.any(Function));
      expect(value()).toMatchObject({ deviceId: 'tv-1', connectionId: 'srv.1', searches: 1 });
      // The rejoin's session is adopted as it plays.
      adoptsBook();
      const joined = remote();
      playingHere(joined);
      driver.fire({ type: 'starting' });
      driver.fire({ type: 'started', remote: joined, deviceId: 'tv-1', deviceName: 'Upstairs TV' });
      await jest.advanceTimersByTimeAsync(100);
      await flush();
      expect(mockAdopt).toHaveBeenCalledWith(expect.objectContaining({ ...BOOK, position: 61 }));
      expect(useCast.getState()).toMatchObject({ status: 'connected', deviceName: 'Upstairs TV' });
      expect(joined.load).not.toHaveBeenCalled();
      stop();
    });

    it('rejoins after a while when the session it left reports no end', async () => {
      const rx = remote();
      jest.mocked(rx.readStatus).mockResolvedValue(undefined);
      const { driver, stop } = launchResuming(rx);
      await flush();
      await jest.advanceTimersByTimeAsync(SDK_RESUME_WAIT_MS + 1_000);
      expect(driver.rejoin).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(3_000);
      expect(driver.rejoin).toHaveBeenCalledTimes(1);
      stop();
    });

    it('takes a resume that connects within the wait, and never rejoins', async () => {
      adoptsBook();
      const rx = remote();
      playingHere(rx);
      // Unanswered twice while the SDK still connects, then the receiver answers.
      jest.mocked(rx.readStatus).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
      const { driver, value, stop } = launchResuming(rx);
      await jest.advanceTimersByTimeAsync(3_000);
      await flush();
      expect(mockAdopt).toHaveBeenCalledWith(expect.objectContaining({ ...BOOK, position: 61 }));
      expect(useCast.getState()).toMatchObject({ status: 'connected', deviceName: 'Upstairs TV' });
      await jest.advanceTimersByTimeAsync(SDK_RESUME_WAIT_MS * 2);
      expect(driver.endSession).not.toHaveBeenCalled();
      expect(driver.rejoin).not.toHaveBeenCalled();
      expect(value()).toMatchObject({ deviceId: 'tv-1', at: NOW });
      stop();
    });

    it("takes the SDK's resumed event as the end of the wait", async () => {
      adoptsBook();
      const rx = remote();
      jest.mocked(rx.readStatus).mockResolvedValue(undefined);
      const { driver, stop } = launchResuming(rx);
      await flush();
      const resumed = remote();
      playingHere(resumed);
      driver.fire({ type: 'resumed', remote: resumed, deviceId: 'tv-1' });
      await jest.advanceTimersByTimeAsync(100);
      await flush();
      expect(mockAdopt).toHaveBeenCalledWith(expect.objectContaining({ ...BOOK, position: 61 }));
      await jest.advanceTimersByTimeAsync(SDK_RESUME_WAIT_MS * 2);
      expect(driver.endSession).not.toHaveBeenCalled();
      expect(driver.rejoin).not.toHaveBeenCalled();
      stop();
    });

    it('rejoins after an end of the resuming session, the record kept', async () => {
      const rx = remote();
      jest.mocked(rx.readStatus).mockResolvedValue(undefined);
      const { driver, value, stop } = launchResuming(rx);
      await flush();
      driver.fire({ type: 'ended' });
      await flush();
      expect(driver.rejoin).toHaveBeenCalledTimes(1);
      expect(value()).toMatchObject({ deviceId: 'tv-1', searches: 1 });
      stop();
    });

    it("takes Google Home's stop during the wait as an end for good, with no rejoin", async () => {
      const rx = remote();
      jest.mocked(rx.readStatus).mockResolvedValue(undefined);
      const { driver, value, stop } = launchResuming(rx);
      await flush();
      driver.fire({ type: 'ended', error: 'Cast controller status code 2055' });
      await flush();
      await jest.advanceTimersByTimeAsync(SDK_RESUME_WAIT_MS + 4_000);
      expect(value()).toBeNull();
      expect(driver.rejoin).not.toHaveBeenCalled();
      expect(driver.endSession).not.toHaveBeenCalled();
      stop();
    });

    it('keeps the record when the left session ends only once the rejoin looks', async () => {
      const rx = remote();
      jest.mocked(rx.readStatus).mockResolvedValue(undefined);
      // The rejoin is still looking when the left session's end comes.
      const { driver, value, stop } = launchResuming(rx);
      driver.rejoin.mockImplementation(() => new Promise<boolean>(() => {}));
      await flush();
      await jest.advanceTimersByTimeAsync(SDK_RESUME_WAIT_MS + 4_000);
      expect(driver.rejoin).toHaveBeenCalledTimes(1);
      driver.fire({ type: 'ending' });
      driver.fire({ type: 'ended' });
      await flush();
      expect(value()).toMatchObject({ deviceId: 'tv-1', searches: 1 });
      expect(driver.rejoin).toHaveBeenCalledTimes(1);
      stop();
    });

    it('a play on the phone during the wait, the receiver answering: left, nothing handed over', async () => {
      const phone = emittingEngine();
      routed(phone.engine);
      const rx = remote();
      playingHere(rx);
      jest.mocked(rx.readStatus).mockResolvedValueOnce(undefined);
      const { driver, value, stop } = launchResuming(rx);
      await flush();
      phone.emit({ state: 'playing' });
      await jest.advanceTimersByTimeAsync(3_000);
      await flush();
      expect(currentRouter()?.castRoute() ?? null).toBeNull();
      expect(rx.load).not.toHaveBeenCalled();
      expect(driver.endSession).toHaveBeenCalledWith(false);
      expect(value()).toBeNull();
      stop();
    });

    it('a play on the phone during the wait: the session left, no rejoin', async () => {
      const phone = emittingEngine();
      routed(phone.engine);
      const rx = remote();
      jest.mocked(rx.readStatus).mockResolvedValue(undefined);
      const { driver, value, stop } = launchResuming(rx);
      await flush();
      phone.emit({ state: 'playing' });
      await flush();
      expect(value()).toBeNull();
      await jest.advanceTimersByTimeAsync(SDK_RESUME_WAIT_MS + 4_000);
      expect(driver.endSession).toHaveBeenCalledWith(false);
      expect(driver.rejoin).not.toHaveBeenCalled();
      stop();
    });

    it('asks a resumed receiver again while it gives no answer, then adopts its book', async () => {
      adoptsBook();
      const rx = remote();
      playingHere(rx);
      // The wait's read is answered; the adoption's first read is not.
      jest
        .mocked(rx.readStatus)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined);
      const { driver, stop } = launchResuming(rx);
      await jest.advanceTimersByTimeAsync(3_000);
      await flush();
      expect(mockAdopt).toHaveBeenCalledWith(expect.objectContaining({ ...BOOK, position: 61 }));
      expect(useCast.getState().status).toBe('connected');
      expect(driver.endSession).not.toHaveBeenCalled();
      stop();
    });

    it('leaves a resumed session whose receiver never answers the adoption, and rejoins', async () => {
      const rx = remote();
      // Answered once (the wait), then never again.
      jest.mocked(rx.readStatus).mockResolvedValueOnce(null).mockResolvedValue(undefined);
      const { driver, value, lines, stop } = launchResuming(rx);
      await jest.advanceTimersByTimeAsync(5_000);
      await flush();
      expect(mockAdopt).not.toHaveBeenCalled();
      expect(lines).toContain('[cast] resume: the receiver gave no status, session left');
      expect(driver.endSession).toHaveBeenCalledWith(false);
      expect(useCast.getState()).toMatchObject({ status: 'off', deviceName: null });
      driver.fire({ type: 'ending' });
      driver.fire({ type: 'ended' });
      await flush();
      expect(currentRouter()?.castRoute() ?? null).toBeNull();
      expect(driver.rejoin).toHaveBeenCalledTimes(1);
      expect(value()).toMatchObject({ deviceId: 'tv-1', searches: 1 });
      stop();
    });

    it("still leaves an unanswering receiver when the SDK's resumed event opens it again", async () => {
      const rx = remote();
      jest.mocked(rx.readStatus).mockResolvedValueOnce(null).mockResolvedValue(undefined);
      const { driver, stop } = launchResuming(rx);
      await jest.advanceTimersByTimeAsync(100);
      await flush();
      driver.fire({ type: 'resumed', remote: rx, deviceId: 'tv-1' });
      await jest.advanceTimersByTimeAsync(5_000);
      await flush();
      expect(driver.endSession).toHaveBeenCalledWith(false);
      expect(useCast.getState().status).toBe('off');
      stop();
    });

    it('leaves a resumed receiver with nothing of ours, saying no cast, and forgets the record', async () => {
      const rx = remote(); // answers: no media
      const { driver, value, lines, stop } = launchResuming(rx);
      await jest.advanceTimersByTimeAsync(100);
      await flush();
      expect(lines).toContain(
        '[cast] resume: the receiver book was not adopted (not ours), session left',
      );
      expect(driver.endSession).toHaveBeenCalledWith(false);
      expect(useCast.getState().status).toBe('off');
      expect(value()).toBeNull();
      driver.fire({ type: 'ended' });
      await flush();
      expect(driver.rejoin).not.toHaveBeenCalled();
      stop();
    });
  });

  describe('a rejoin that finds no device', () => {
    function startWith(records: ReturnType<typeof memoryRecords>['records']) {
      const driver = rejoinDriver();
      driver.rejoin.mockResolvedValue(false);
      let lanBack: () => void = () => {};
      const stop = startCastSync({
        driver,
        rejoin: records,
        now: () => NOW,
        watchLan: (fn) => {
          lanBack = fn;
          return () => {};
        },
      });
      return { driver, stop, lanBack: () => lanBack() };
    }

    it('looks again only on the Wi-Fi return, never as the app comes to the foreground', async () => {
      const { records, value } = memoryRecords(RECORD);
      const { driver, stop, lanBack } = startWith(records);
      await flush();
      expect(driver.rejoin).toHaveBeenCalledTimes(1);
      expect(value()).toEqual({ ...RECORD, searches: 1 });
      appState.becomes('background');
      appState.becomes('active');
      await flush();
      expect(driver.rejoin).toHaveBeenCalledTimes(1);
      lanBack();
      await flush();
      expect(driver.rejoin).toHaveBeenCalledTimes(2);
      expect(value()).toEqual({ ...RECORD, searches: 2 });
      stop();
    });

    it('drops the record after its third look, across launches', async () => {
      const { records, value } = memoryRecords({ ...RECORD, searches: 1 });
      const { driver, stop, lanBack } = startWith(records);
      await flush();
      expect(value()).toEqual({ ...RECORD, searches: 2 });
      lanBack();
      await flush();
      expect(driver.rejoin).toHaveBeenCalledTimes(2);
      expect(value()).toBeNull();
      lanBack();
      await flush();
      expect(driver.rejoin).toHaveBeenCalledTimes(2);
      stop();
    });

    it('drops a record whose looks ran out without looking again', async () => {
      const { records, value } = memoryRecords({ ...RECORD, searches: 3 });
      const { driver, stop } = startWith(records);
      await flush();
      expect(driver.rejoin).not.toHaveBeenCalled();
      expect(value()).toBeNull();
      stop();
    });

    it('starts the count again for the next session the phone casts', async () => {
      routed(localEngine());
      const { records, value } = memoryRecords({ ...RECORD, searches: 2 });
      const { driver, stop } = startWith(records);
      await flush();
      expect(value()).toBeNull(); // the third look found nothing
      driver.fire({ type: 'started', remote: remote(), deviceId: 'tv-1' });
      await flush();
      expect(value()).toEqual({ deviceId: 'tv-1', at: NOW });
      stop();
    });
  });
});

describe("a session's ending with no end after it (fe#458)", () => {
  beforeEach(() => {
    forgetRouter();
    useCast.setState({ supported: null, status: 'off', deviceName: null });
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it('is dropped after a while, so the next session ends as its own', async () => {
    routed(localEngine());
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    driver.fire({ type: 'ending' }); // its `ended` never comes
    await flush();
    jest.advanceTimersByTime(ENDING_STALE_MS);
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    // An end with no `ending` before it (a session the network ended): the stale record
    // would make it another session's, and leave "connected" on screen.
    driver.fire({ type: 'ended', error: 'NETWORK_ERROR' });
    await flush();
    expect(useCast.getState().status).toBe('off');
    stop();
  });

  it('still hands its session back when its end comes after it was dropped', async () => {
    const router = routed(localEngine());
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    expect(router.castRoute()).not.toBeNull();
    driver.fire({ type: 'ending' });
    await flush();
    jest.advanceTimersByTime(ENDING_STALE_MS);
    // The end arrives late (a stop the TV never answered): the route is no receiver's now.
    driver.fire({ type: 'ended' });
    await flush();
    expect(router.castRoute()).toBeNull();
    expect(useCast.getState().status).toBe('off');
    stop();
  });

  it('is dropped by the next start once its read is done', async () => {
    routed(localEngine());
    const driver = fakeDriver();
    const stop = startCastSync({ driver, prepare: async () => ({ items: [] }) });
    await flush();
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    driver.fire({ type: 'ending' });
    await flush();
    driver.fire({ type: 'starting' });
    driver.fire({ type: 'started', remote: remote() });
    await flush();
    driver.fire({ type: 'ended', error: 'NETWORK_ERROR' }); // the new session's end
    await flush();
    expect(useCast.getState().status).toBe('off');
    stop();
  });
});

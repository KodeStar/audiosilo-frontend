import { NativeModules, Platform } from 'react-native';
import GoogleCast, {
  type CastSession,
  PlayServicesState,
  RemoteMediaClient,
} from 'react-native-google-cast';

import { castDriver } from './driver.native';

// The JS bundle can be newer than the installed binary: a store build from before casting
// has no Cast module, and the driver must then do nothing at all (no button, no calls).
describe('the native Cast driver on a binary without the Cast module', () => {
  it('is unsupported, listens to nothing and has no session', async () => {
    expect(NativeModules.RNGCCastContext).toBeUndefined();
    await expect(castDriver.supported()).resolves.toBe(false);
    await expect(castDriver.init()).resolves.toBe(false);
    expect(castDriver.subscribe(() => {})).toEqual(expect.any(Function));
    await expect(castDriver.current()).resolves.toBeNull();
    await expect(castDriver.endSession(true)).resolves.toBeUndefined();
  });
});

describe('the native Cast driver on a binary with it', () => {
  beforeEach(() => {
    NativeModules.RNGCCastContext = {};
    NativeModules.RNGCRemoteMediaClient = {};
  });
  afterEach(() => {
    delete NativeModules.RNGCCastContext;
    delete NativeModules.RNGCRemoteMediaClient;
    Platform.OS = 'ios';
  });

  it('requests the receiver clock on every read even when the SDK estimate keeps advancing', async () => {
    const session = jest
      .spyOn(GoogleCast.getSessionManager(), 'getCurrentCastSession')
      .mockResolvedValue({ getCastDevice: async () => ({ friendlyName: 'TV' }) } as CastSession);
    const requestStatus = jest.fn(async () => {});
    const getStreamPosition = jest.fn(async () => 900);
    const sample = {
      playerState: 'playing',
      streamPosition: 69.59,
      queueItems: [{ itemId: 44 }, { itemId: 45, mediaInfo: { contentId: 'part-a' } }],
    };
    Object.assign(RemoteMediaClient.prototype, {
      requestStatus,
      getStreamPosition,
      getMediaStatus: async () => sample,
    });
    try {
      const cast = await castDriver.current();
      expect(await cast!.remote.readStatus()).toMatchObject({
        position: 69.59,
        queueContentIds: [null, 'part-a'],
      });
      sample.streamPosition = 70.5;
      expect((await cast!.remote.readStatus())?.position).toBe(70.5);
      expect(requestStatus).toHaveBeenCalledTimes(2);
      expect(getStreamPosition).not.toHaveBeenCalled();
    } finally {
      session.mockRestore();
      for (const name of ['requestStatus', 'getStreamPosition', 'getMediaStatus']) {
        Reflect.deleteProperty(RemoteMediaClient.prototype, name);
      }
    }
  });

  it('sends no second status request while one is unanswered (a hung SDK call)', async () => {
    jest.useFakeTimers();
    const session = jest
      .spyOn(GoogleCast.getSessionManager(), 'getCurrentCastSession')
      .mockResolvedValue({ getCastDevice: async () => ({ friendlyName: 'TV' }) } as CastSession);
    const requestStatus = jest.fn(() => new Promise<void>(() => {}));
    Object.assign(RemoteMediaClient.prototype, {
      requestStatus,
      getMediaStatus: async () => ({ playerState: 'playing', streamPosition: 1 }),
    });
    try {
      const cast = await castDriver.current();
      for (let i = 0; i < 3; i++) {
        const read = cast!.remote.readStatus();
        jest.advanceTimersByTime(1_500);
        await expect(read).resolves.toBeUndefined();
      }
      expect(requestStatus).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
      session.mockRestore();
      for (const name of ['requestStatus', 'getMediaStatus']) {
        Reflect.deleteProperty(RemoteMediaClient.prototype, name);
      }
    }
  });

  it('gives up a hung status request after 10 s even when the wall clock was set back', async () => {
    jest.useFakeTimers();
    const session = jest
      .spyOn(GoogleCast.getSessionManager(), 'getCurrentCastSession')
      .mockResolvedValue({ getCastDevice: async () => ({ friendlyName: 'TV' }) } as CastSession);
    const requestStatus = jest.fn(() => new Promise<void>(() => {}));
    Object.assign(RemoteMediaClient.prototype, {
      requestStatus,
      getMediaStatus: async () => ({ playerState: 'playing', streamPosition: 1 }),
    });
    try {
      const cast = await castDriver.current();
      const first = cast!.remote.readStatus();
      jest.advanceTimersByTime(1_500);
      await expect(first).resolves.toBeUndefined();
      // The device clock goes back a minute while the request stays unanswered.
      jest.setSystemTime(Date.now() - 60_000);
      jest.advanceTimersByTime(10_000);
      const second = cast!.remote.readStatus();
      jest.advanceTimersByTime(1_500);
      await expect(second).resolves.toBeUndefined();
      expect(requestStatus).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
      session.mockRestore();
      for (const name of ['requestStatus', 'getMediaStatus']) {
        Reflect.deleteProperty(RemoteMediaClient.prototype, name);
      }
    }
  });

  it('is supported on iOS', async () => {
    Platform.OS = 'ios';
    await expect(castDriver.supported()).resolves.toBe(true);
  });

  it('is supported on Android only with Google Play services', async () => {
    Platform.OS = 'android';
    await expect(castDriver.supported()).resolves.toBe(true); // the mock reports success
    const spy = jest
      .spyOn(GoogleCast, 'getPlayServicesState')
      .mockResolvedValueOnce('missing' as never);
    await expect(castDriver.supported()).resolves.toBe(false);
    spy.mockRestore();
  });

  it('on Android, a Play services check with no answer in time, or one that fails, is not known yet', async () => {
    Platform.OS = 'android';
    jest.useFakeTimers();
    const spy = jest.spyOn(GoogleCast, 'getPlayServicesState');
    try {
      // The library answers on the UI thread, which a cold start can keep busy.
      let answer: (state: PlayServicesState) => void = () => {};
      spy.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      const slow = castDriver.supported();
      jest.advanceTimersByTime(5_000);
      await expect(slow).resolves.toBeNull();
      // Asked again while that call is still on its way: it waits on the same answer.
      const again = castDriver.supported();
      expect(spy).toHaveBeenCalledTimes(1);
      answer(PlayServicesState.SUCCESS);
      await expect(again).resolves.toBe(true);
      // Answered, the next ask is a new call; one that fails is not known yet either.
      spy.mockRejectedValueOnce(new Error('no binder'));
      await expect(castDriver.supported()).resolves.toBeNull();
      expect(spy).toHaveBeenCalledTimes(2);
      // An answer the library has no name for is still an answer: not Play services' success.
      spy.mockResolvedValueOnce(null as never);
      await expect(castDriver.supported()).resolves.toBe(false);
      // A call that never answers is given up after a while, and asked afresh.
      spy.mockReturnValueOnce(new Promise(() => {}));
      const lost = castDriver.supported();
      jest.advanceTimersByTime(5_000);
      await expect(lost).resolves.toBeNull();
      jest.advanceTimersByTime(5_000);
      await expect(castDriver.supported()).resolves.toBe(true); // the mock reports success
      expect(spy).toHaveBeenCalledTimes(5);
    } finally {
      spy.mockRestore();
      jest.useRealTimers();
    }
  });

  it("S-3: a start reported after its session ended is dropped (never a stale 'connected')", async () => {
    const on: Record<string, (...a: unknown[]) => void> = {};
    const sm = GoogleCast.getSessionManager() as unknown as Record<string, unknown>;
    const names = [
      'onSessionStarting',
      'onSessionStarted',
      'onSessionResumed',
      'onSessionStartFailed',
      'onSessionSuspended',
      'onSessionEnding',
      'onSessionEnded',
    ];
    const saved = names.map((n) => sm[n]);
    for (const n of names) {
      sm[n] = (fn: (...a: unknown[]) => void) => {
        on[n] = fn;
        return { remove() {} };
      };
    }
    try {
      const events: string[] = [];
      const off = castDriver.subscribe((e) => events.push(e.type));
      let name!: (d: { friendlyName: string }) => void;
      const session = { getCastDevice: () => new Promise((r) => (name = r)) };
      on.onSessionStarted(session);
      on.onSessionEnded(session, undefined); // ended while its device name was being read
      name({ friendlyName: 'TV' });
      await new Promise((r) => setTimeout(r, 0));
      expect(events).toEqual(['ended']);
      // A start that is not overtaken is reported as before.
      const next = { getCastDevice: async () => ({ friendlyName: 'TV' }) };
      on.onSessionStarted(next);
      await new Promise((r) => setTimeout(r, 0));
      expect(events).toEqual(['ended', 'started']);
      off();
    } finally {
      names.forEach((n, i) => (sm[n] = saved[i]));
    }
  });
});

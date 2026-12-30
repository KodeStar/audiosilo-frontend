// The native module, faked: its events are captured by name so a test can send them, and
// `getLoadedBook` is present or absent to stand for a Phase 6 binary or an older one.
type Handler = (event: Record<string, unknown>) => void;
const mockHandlers = new Map<string, Handler>();
const mockModule: Record<string, unknown> = {};
function resetModule(phase6: boolean) {
  mockHandlers.clear();
  for (const k of Object.keys(mockModule)) delete mockModule[k];
  Object.assign(mockModule, {
    addListener: jest.fn((name: string, fn: Handler) => {
      mockHandlers.set(name, fn);
      return { remove: jest.fn() };
    }),
    setup: jest.fn(async () => {}),
    setConfig: jest.fn(async () => {}),
    load: jest.fn(async () => {}),
    ...(phase6 ? { getLoadedBook: jest.fn(async () => null) } : {}),
  });
}
// A getter: the factory runs (hoisted) before `mockModule` is initialised.
jest.mock('../../modules/audiosilo-player', () => ({
  __esModule: true,
  get default() {
    return mockModule;
  },
}));

/* eslint-disable import/first */
import { Platform } from 'react-native';

import { engineTimeout, tickNatively } from './engine-ticks';
import { pauseReported, playedAfter, playReported, startPressed } from './latest-press';
import { hearOutsidePresses, holdPlayAtEnd } from './outside-presses';
import { createPlaybackService } from './service.native';
import type { PlaybackConfig } from './types';
/* eslint-enable import/first */

const send = (name: string, event: Record<string, unknown>) => mockHandlers.get(name)!(event);
const tracks = [
  { id: 'a', url: 'https://s/a.mp3', title: 'A', duration: 100 },
  { id: 'b', url: 'https://s/b.mp3', title: 'A', duration: 200 },
];
const book = { connectionId: 'c1', libraryId: 2, path: 'A' };

async function setUp(phase6 = true) {
  resetModule(phase6);
  const svc = createPlaybackService();
  await svc.setup();
  return svc;
}

describe('the native engine, Phase 6 events', () => {
  // fe#211: told after its landed place, the store's save, cut or keep could end the
  // listening span at the landed place first, and the move then read as one to nowhere.
  it('tells the store of a remote move before its listeners take the landed place', async () => {
    const svc = await setUp();
    const heard: number[] = [];
    svc.subscribe((s) => heard.push(s.position));
    let heardWhenMoved: number[] = [];
    const handler = jest.fn(() => {
      heardWhenMoved = [...heard];
    });
    svc.onRemoteMove!(handler);
    send('onProgress', { position: 10, duration: 100 });
    send('onRemoteMove', { trackIndex: 1, position: 42 });
    expect(handler).toHaveBeenCalledWith(1, 42);
    expect(heardWhenMoved).toEqual([10]);
    expect(heard).toEqual([10, 42]);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 42 });
  });

  it.each([true, false])(
    'addresses the scrub to the displayed file across a remote move (indexed seek: %s)',
    async (indexed) => {
      const svc = await setUp();
      const seekTo = jest.fn(async () => {});
      const skipToTrack = jest.fn(async () => {});
      Object.assign(mockModule, { supportsIndexedSeek: indexed, seekTo, skipToTrack });
      send('onProgress', { trackIndex: 1, position: 10, duration: 100 });
      const scrub = svc.seekTo(25, 1);
      send('onRemoteMove', { trackIndex: 0, position: 80 });
      send('onProgress', { trackIndex: 1, position: 25, duration: 100 }); // the scrub lands
      await scrub;
      if (indexed) expect(seekTo).toHaveBeenCalledWith(25, 1);
      else expect(skipToTrack).toHaveBeenCalledWith(1, 25);
      expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 25 });
    },
  );

  it('preserves a tagged remote move that landed before its load resolved', async () => {
    const svc = await setUp();
    const loading = Promise.withResolvers<void>();
    (mockModule.load as jest.Mock).mockReturnValueOnce(loading.promise);
    const load = svc.load(tracks, 0, 20, [], book);
    const tag = (mockModule.load as jest.Mock).mock.calls[0][4].load;
    expect(svc.loadGeneration?.()).toBe(tag);
    const moved = jest.fn();
    svc.onRemoteMove!(moved);
    send('onRemoteMove', { book, load: tag, trackIndex: 1, position: 4 });
    loading.resolve();
    await load;
    expect(moved).toHaveBeenCalledWith(1, 4, undefined, tag);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 4 });
  });

  it("tells a load's place once the later load out while it landed fails", async () => {
    const svc = await setUp();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    (mockModule.load as jest.Mock)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const a = svc.load(tracks, 1, 30, [], book);
    const b = svc.load(tracks, 0, 5, [], { ...book, path: 'B' });
    first.resolve();
    await a;
    // The later load owns the place while it is out.
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 0 });
    second.reject(new Error('no'));
    await expect(b).rejects.toThrow('no');
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 30, state: 'ready' });
    expect(svc.reportedBook?.()).toEqual(book);
  });

  it('passes the OS speed on, in the snapshot too', async () => {
    const svc = await setUp();
    const handler = jest.fn();
    svc.onRateChange!(handler);
    send('onRateChange', { rate: 1.5 });
    expect(handler).toHaveBeenCalledWith(1.5);
    expect(svc.getSnapshot().rate).toBe(1.5);
  });

  it("reads Smart Speed's total from progress ticks, and nothing from an older binary's", async () => {
    const svc = await setUp();
    const handler = jest.fn();
    svc.onSilenceSaved!(handler);
    send('onProgress', { position: 5, duration: 100, silenceSaved: 3.5 });
    send('onProgress', { position: 6, duration: 100 }); // no field: an older binary
    expect(handler.mock.calls).toEqual([[3.5]]);
    expect(svc.getSnapshot().position).toBe(6);
  });

  // fe#158: Android ticks while it buffers on its way to playing, the stall watchdog's
  // heartbeat with the screen off (the store checks its deadline on every snapshot).
  it('hands every tick while loading to its listeners, never held', async () => {
    const svc = await setUp();
    const heard: string[] = [];
    svc.subscribe((s) => heard.push(`${s.state}@${s.position}`));
    send('onState', { state: 'loading' });
    send('onProgress', { position: 12, duration: 100 });
    send('onProgress', { position: 12, duration: 100 });
    expect(heard).toEqual(['loading@0', 'loading@12', 'loading@12']);
  });

  // fe#157: a car or headset play after an error reaches the store as one, before its state.
  it('tells the store when Android turns to wanting to play, before the state', async () => {
    const svc = await setUp();
    const heard: string[] = [];
    svc.subscribe((s) => heard.push(s.state));
    let heardWhenAsked: string[] | null = null;
    const handler = jest.fn(() => {
      heardWhenAsked = [...heard];
    });
    svc.onPlayAsked!(handler);
    send('onState', { state: 'error', playWhenReady: false });
    send('onState', { state: 'loading', playWhenReady: false });
    expect(handler).not.toHaveBeenCalled();
    send('onState', { state: 'loading', playWhenReady: true });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(heardWhenAsked).toEqual(['error', 'loading']);
    // Still wanting to: no new ask.
    send('onState', { state: 'playing', playWhenReady: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('tells the store when Android stops wanting to play, before the state', async () => {
    const svc = await setUp();
    const handler = jest.fn();
    svc.onPauseAsked!(handler);
    send('onState', { state: 'loading', playWhenReady: true });
    expect(handler).not.toHaveBeenCalled();
    // A pause of a buffering engine still reads `loading`.
    send('onState', { state: 'loading', playWhenReady: false });
    expect(handler).toHaveBeenCalledTimes(1);
    send('onState', { state: 'paused', playWhenReady: false });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("Android: a pause by another controller is told apart from the app's own", async () => {
    await setUp();
    const pause = jest.fn();
    hearOutsidePresses({ pause, playAtEnd: jest.fn(), toggleAtEnd: jest.fn() });
    send('onState', { state: 'loading', playWhenReady: true });
    send('onState', { state: 'paused', playWhenReady: false });
    expect(pause).not.toHaveBeenCalled();
    send('onRemotePause', {});
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it("a play at a queue's end the store plays on from comes to it, once the binary is told", async () => {
    await setUp();
    const playAtEnd = jest.fn();
    const toggleAtEnd = jest.fn();
    hearOutsidePresses({ pause: jest.fn(), playAtEnd, toggleAtEnd });
    // An older binary has no such call, and says nothing.
    holdPlayAtEnd(true);
    holdPlayAtEnd(false);
    const hold = jest.fn(async () => {});
    Object.assign(mockModule, { holdPlayAtEnd: hold });
    try {
      holdPlayAtEnd(true);
      holdPlayAtEnd(true);
      expect(hold.mock.calls).toEqual([[true]]);
      send('onPlayAtEnd', {});
      expect(playAtEnd).toHaveBeenCalledTimes(1);
      send('onPlayAtEnd', { toggles: false });
      expect(playAtEnd).toHaveBeenCalledTimes(2);
      expect(toggleAtEnd).not.toHaveBeenCalled();
      send('onPlayAtEnd', { toggles: true });
      expect([playAtEnd, toggleAtEnd].map((f) => f.mock.calls.length)).toEqual([2, 1]);
      holdPlayAtEnd(false);
      expect(hold).toHaveBeenLastCalledWith(false);
    } finally {
      Object.assign(mockModule, { holdPlayAtEnd: undefined });
    }
  });

  it('Android: ticks natively for the earliest limit; other binaries have no such call', async () => {
    const tickIn = jest.fn(async (_ms: number) => {});
    resetModule(true);
    Object.assign(mockModule, { tickIn });
    await createPlaybackService().setup();
    const fire = jest.fn();
    const limit = engineTimeout(fire, 5);
    expect(tickIn).toHaveBeenCalledTimes(1);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10);
    send('onTick', {});
    jest.mocked(Date.now).mockRestore();
    expect(fire).toHaveBeenCalledTimes(1);
    limit.cancel();
    tickNatively(() => {});
  });

  it("iOS: a play the engine resumed by itself is nobody's press", async () => {
    const svc = await setUp();
    svc.subscribe((s) => void (s.state === 'playing' && playReported()));
    pauseReported();
    const start = startPressed();
    send('onState', { state: 'paused' });
    send('onState', { state: 'playing', resumed: true });
    expect(playedAfter(start)).toBe(false);
    send('onState', { state: 'paused' });
    send('onState', { state: 'playing' });
    expect(playedAfter(start)).toBe(true);
  });

  it('tells no ask without a playWhenReady to compare (iOS, an older binary, the first state)', async () => {
    const svc = await setUp();
    const handler = jest.fn();
    svc.onPlayAsked!(handler);
    send('onState', { state: 'loading', playWhenReady: true });
    send('onState', { state: 'paused' });
    send('onState', { state: 'playing' });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("the native engine's load", () => {
  it('names the book to a Phase 6 binary, tagged with the load', async () => {
    const svc = await setUp(true);
    await svc.load(tracks, 1, 10, [], book);
    expect((mockModule.load as jest.Mock).mock.calls[0]).toHaveLength(5);
    expect((mockModule.load as jest.Mock).mock.calls[0][4]).toEqual({
      ...book,
      load: expect.any(Number),
    });
  });

  // Its first reports name the new queue's file and place, before any state of its own.
  it('tells no end of the queue it replaces, but still tells it once it failed', async () => {
    const svc = await setUp();
    send('onState', { state: 'ended', book });
    const heard: string[] = [];
    svc.subscribe((s) => heard.push(s.state));
    (mockModule.load as jest.Mock).mockImplementationOnce(async (..._args: unknown[]) => {
      const { load } = _args[4] as { load: number };
      send('onProgress', { trackIndex: 1, position: 10, duration: 200, book, load });
    });
    await svc.load(tracks, 1, 10, [], book);
    expect(heard).toEqual(['loading', 'ready']);
    send('onState', { state: 'ended', book });
    (mockModule.load as jest.Mock).mockRejectedValueOnce(new Error('no'));
    await expect(svc.load(tracks, 0, 0, [], book)).rejects.toThrow('no');
    expect(svc.getSnapshot().state).toBe('ended');
  });

  it('tells no replaced end while a later load is out, once the one before it failed', async () => {
    const svc = await setUp();
    send('onState', { state: 'ended', book });
    let fail!: (err: Error) => void;
    let land!: () => void;
    (mockModule.load as jest.Mock)
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockImplementationOnce(() => new Promise<void>((resolve) => (land = resolve)));
    const first = svc.load(tracks, 0, 0, [], book);
    const second = svc.load(tracks, 1, 10, [], book);
    const { load } = (mockModule.load as jest.Mock).mock.calls[1][4];
    fail(new Error('no'));
    await expect(first).rejects.toThrow('no');
    send('onProgress', { trackIndex: 1, position: 10, duration: 200, book, load });
    expect(svc.getSnapshot()).toMatchObject({ state: 'loading', trackIndex: 1, position: 10 });
    land();
    await second;
    expect(svc.getSnapshot().state).toBe('ready');
  });

  it('keeps to four arguments on an older binary (more would throw there)', async () => {
    const svc = await setUp(false);
    await svc.load(tracks, 1, 10, [], book);
    expect((mockModule.load as jest.Mock).mock.calls[0]).toHaveLength(4);
  });

  it('sends the effects and the headphone buttons with the other tunables', async () => {
    const svc = await setUp();
    const config: PlaybackConfig = {
      autoRewindMax: 5,
      jumpForward: 30,
      jumpBackward: 15,
      smartSpeed: true,
      voiceBoost: false,
      headphoneKeys: 'chapter',
    };
    await svc.configure(config);
    expect(mockModule.setConfig).toHaveBeenCalledWith(config);
  });
});

// The engine's reports name their book (`BookReport`), so the store can drop another book's.
describe('the book a report names', () => {
  const other = { connectionId: 'c1', libraryId: 2, path: 'B' };

  it('is the one each report names, before its listeners hear it', async () => {
    const svc = await setUp();
    const named: unknown[] = [];
    svc.subscribe(() => named.push(svc.reportedBook!()));
    const playAsked = jest.fn(() => named.push(svc.reportedBook!()));
    svc.onPlayAsked!(playAsked);
    const moved = jest.fn(() => named.push(svc.reportedBook!()));
    svc.onRemoteMove!(moved);
    const rate = jest.fn(() => named.push(svc.reportedBook!()));
    svc.onRateChange!(rate);
    send('onState', { state: 'paused', playWhenReady: false, book });
    send('onState', { state: 'loading', playWhenReady: true, book: other });
    send('onProgress', { position: 3, duration: 100, book });
    send('onTrackChange', { index: 1, book: other });
    send('onRemoteMove', { trackIndex: 1, position: 4, book });
    send('onRateChange', { rate: 1.5, book: other });
    // paused(book); playAsked + loading(other); tick(book); file(other); move + place(book);
    // speed(other) + its snapshot.
    expect(named).toEqual([book, other, other, book, other, book, book, other, other]);
  });

  it('is none for a report that names none (an older binary) or a malformed one', async () => {
    const svc = await setUp();
    send('onState', { state: 'paused', book });
    send('onProgress', { position: 3, duration: 100 });
    expect(svc.reportedBook!()).toBeNull();
    send('onState', { state: 'paused', book: { connectionId: 'c1', path: 'A' } });
    expect(svc.reportedBook!()).toBeNull();
  });

  it("is the loaded book's once a load lands, and none after a reset", async () => {
    const svc = await setUp();
    mockModule.reset = jest.fn(async () => {});
    send('onState', { state: 'playing', book: other });
    const named: unknown[] = [];
    svc.subscribe(() => named.push(svc.reportedBook!()));
    await svc.load(tracks, 0, 0, [], book);
    expect(named).toEqual([book]);
    await svc.reset();
    expect(svc.reportedBook!()).toBeNull();
    // An older binary is never told the book: its load names none.
    const old = await setUp(false);
    await old.load(tracks, 0, 0, [], book);
    expect(old.reportedBook!()).toBeNull();
  });

  // FE-ANDROID-4 (b): a report of the book a load replaced, sent before the load and heard
  // after it landed, named that book again, so the store read it as the car's book and the
  // app's Pause left the engine playing.
  it('drops a late report of the book a load replaced, until a report names another', async () => {
    const svc = await setUp();
    send('onState', { state: 'playing', book: other });
    const heard: [string | undefined, string, number][] = [];
    svc.subscribe((s) => heard.push([svc.reportedBook!()?.path, s.state, s.position]));
    const moved = jest.fn();
    svc.onRemoteMove!(moved);
    const rate = jest.fn();
    svc.onRateChange!(rate);
    await svc.load(tracks, 0, 0, [], book);
    send('onProgress', { position: 40, duration: 100, book: other });
    send('onState', { state: 'paused', playWhenReady: false, book: other });
    send('onTrackChange', { index: 1, book: other });
    send('onRemoteMove', { trackIndex: 1, position: 4, book: other });
    send('onRateChange', { rate: 2, book: other });
    expect(svc.reportedBook!()).toEqual(book);
    expect(moved).not.toHaveBeenCalled();
    expect(rate).not.toHaveBeenCalled();
    // A report with no book (malformed) passes as before and keeps the watch.
    send('onProgress', { position: 1, duration: 100 });
    send('onProgress', { position: 41, duration: 100, book: other });
    // The loaded book's own report ends it: the book named after it is a new play (the car).
    send('onState', { state: 'playing', book });
    send('onState', { state: 'playing', book: other });
    expect(heard).toEqual([
      ['A', 'ready', 0],
      [undefined, 'ready', 1],
      ['A', 'playing', 1],
      ['B', 'playing', 1],
    ]);
  });

  it('keeps dropping late reports of the replaced book across a reload of the loaded one', async () => {
    const svc = await setUp();
    send('onState', { state: 'playing', book: other });
    await svc.load(tracks, 0, 0, [], book);
    // The same book again before any report named it (a swap onto its download).
    await svc.load(tracks, 0, 5, [], book);
    send('onProgress', { position: 40, duration: 100, book: other });
    expect(svc.reportedBook!()).toEqual(book);
    expect(svc.getSnapshot().position).toBe(5);
  });

  it("takes the replaced book's reports once the app loads that book again", async () => {
    const svc = await setUp();
    send('onState', { state: 'playing', book: other });
    await svc.load(tracks, 0, 0, [], book);
    // A report naming no book (an idle after a reset of the queue) names nothing new.
    send('onProgress', { position: 1, duration: 100 });
    await svc.load(tracks, 0, 0, [], other);
    send('onProgress', { position: 40, duration: 100, book: other });
    expect(svc.reportedBook!()).toEqual(other);
    expect(svc.getSnapshot().position).toBe(40);
  });

  // FE-ANDROID-5: one slot of the book a load replaced. On A, then B, then A again, the last
  // load of A ended the watch for A, and B's late reports (sent before it, heard after) passed
  // as another book's, read by the store as the car's. Every load is tagged (`load`), and a
  // report of a load a later one superseded is dropped.
  it('drops a late report of a superseded load, by its load tag, on A then B then A', async () => {
    const svc = await setUp();
    const loads = () =>
      (mockModule.load as jest.Mock).mock.calls.map((c) => (c[4] as { load: number }).load);
    await svc.load(tracks, 0, 0, [], book);
    await svc.load(tracks, 0, 0, [], other);
    await svc.load(tracks, 0, 7, [], book);
    const [a1, b, a2] = loads();
    expect(a1).toBeLessThan(b);
    expect(b).toBeLessThan(a2);
    const heard: [string | undefined, string, number][] = [];
    svc.subscribe((s) => heard.push([svc.reportedBook!()?.path, s.state, s.position]));
    const moved = jest.fn();
    svc.onRemoteMove!(moved);
    send('onTrackChange', { index: 0, book: other, load: b });
    send('onState', { state: 'playing', book: other, load: b });
    send('onProgress', { position: 40, duration: 100, book: other, load: b });
    send('onRemoteMove', { trackIndex: 0, position: 41, book: other, load: b });
    // The first load of A is superseded too.
    send('onProgress', { position: 90, duration: 100, book, load: a1 });
    expect(svc.reportedBook!()).toEqual(book);
    expect(moved).not.toHaveBeenCalled();
    expect(heard).toEqual([]);
    // The last load's own reports are taken.
    send('onState', { state: 'playing', book, load: a2 });
    send('onProgress', { position: 8, duration: 100, book, load: a2 });
    expect(heard).toEqual([
      ['A', 'playing', 7],
      ['A', 'playing', 8],
    ]);
    // A report with no tag (a queue the car's service loaded itself) names its book as before.
    send('onState', { state: 'playing', book: other });
    expect(svc.reportedBook!()).toEqual(other);
  });

  it('takes an untagged report as before, and one with a tag past its own loads', async () => {
    const svc = await setUp();
    await svc.load(tracks, 0, 0, [], book);
    const a = ((mockModule.load as jest.Mock).mock.calls[0][4] as { load: number }).load;
    // An untagged report of the loaded book (an older binary) is taken.
    send('onProgress', { position: 3, duration: 100, book });
    expect(svc.getSnapshot().position).toBe(3);
    // A tag past every load of this run (an earlier run's, the clock set back since) can't be
    // told from this run's: taken as untagged.
    send('onProgress', { position: 4, duration: 100, book, load: a + 1_000 });
    expect(svc.getSnapshot().position).toBe(4);
  });

  // The queue an earlier run of the JS left in the engine (Android: the service played on, and
  // this run adopted it) carries that run's tag, below every one of this run's. Its reports are
  // the engine's until this run loads or resets; a late one heard after that named the same
  // book the load did (an adopted book loaded again in another file order, or at a chapter),
  // so nothing dropped it and its place was read as the new queue's.
  it("takes an earlier run's queue until this run loads, and drops its late reports after", async () => {
    const svc = await setUp();
    send('onState', { state: 'playing', book, load: 1 });
    send('onProgress', { position: 30, duration: 100, book, load: 1 });
    expect(svc.reportedBook!()).toEqual(book);
    expect(svc.getSnapshot()).toMatchObject({ state: 'playing', position: 30 });
    // A load that fails leaves that queue in the engine: still taken.
    (mockModule.load as jest.Mock).mockRejectedValueOnce(new Error('no'));
    await expect(svc.load(tracks, 0, 0, [], book)).rejects.toThrow('no');
    send('onProgress', { position: 31, duration: 100, book, load: 1 });
    expect(svc.getSnapshot().position).toBe(31);
    // The same book loaded again: the old queue's late tick is dropped.
    await svc.load(tracks, 1, 5, [], book);
    send('onProgress', { position: 32, duration: 100, trackIndex: 0, book, load: 1 });
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 5 });
  });

  it('takes a superseded load’s reports again once the load after it failed', async () => {
    const svc = await setUp();
    await svc.load(tracks, 0, 0, [], book);
    const a = ((mockModule.load as jest.Mock).mock.calls[0][4] as { load: number }).load;
    (mockModule.load as jest.Mock).mockRejectedValueOnce(new Error('no'));
    await expect(svc.load(tracks, 0, 0, [], other)).rejects.toThrow('no');
    send('onProgress', { position: 40, duration: 100, book, load: a });
    expect(svc.getSnapshot().position).toBe(40);
  });

  // fe#458: Android with no controller resolved the load, which read as landed: the place asked
  // for was shown for a queue no engine held, and the engine's own reports were dropped.
  it('takes a load refused for want of a controller as none', async () => {
    const svc = await setUp();
    await svc.load(tracks, 0, 0, [], book);
    const a = ((mockModule.load as jest.Mock).mock.calls[0][4] as { load: number }).load;
    send('onProgress', { position: 40, duration: 100, book, load: a });
    (mockModule.load as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('The player is not connected'), { code: 'ERR_NO_CONTROLLER' }),
    );
    await expect(svc.load(tracks, 1, 5, [], other)).rejects.toMatchObject({
      code: 'ERR_NO_CONTROLLER',
    });
    expect(svc.reportedBook!()).toEqual(book);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 40 });
    send('onProgress', { position: 41, duration: 100, book, load: a });
    expect(svc.getSnapshot().position).toBe(41);
  });

  // Two loads out at once that both fail, the first one first: the floor goes back past both,
  // never to the first one's tag (every report of the load the engine still holds would be
  // dropped as superseded).
  it('takes the standing load’s reports again once two overlapping loads after it failed', async () => {
    const svc = await setUp();
    await svc.load(tracks, 0, 0, [], book);
    const a = ((mockModule.load as jest.Mock).mock.calls[0][4] as { load: number }).load;
    const rejects: ((err: Error) => void)[] = [];
    const pending = () =>
      new Promise<void>((_, reject) => {
        rejects.push(reject);
      });
    (mockModule.load as jest.Mock).mockImplementationOnce(pending).mockImplementationOnce(pending);
    const b = svc.load(tracks, 0, 0, [], other);
    const c = svc.load(tracks, 0, 0, [], book);
    rejects[0](new Error('no'));
    await expect(b).rejects.toThrow('no');
    rejects[1](new Error('no'));
    await expect(c).rejects.toThrow('no');
    send('onProgress', { position: 40, duration: 100, book, load: a });
    expect(svc.getSnapshot().position).toBe(40);
  });

  // A reset supersedes the load before it as a later load does: a report of that queue sent
  // before the reset and heard after it was taken as the place and state of an engine that
  // holds nothing.
  it('drops a late report of the load a reset unloaded', async () => {
    const svc = await setUp();
    mockModule.reset = jest.fn(async () => {});
    await svc.load(tracks, 0, 0, [], book);
    const a = ((mockModule.load as jest.Mock).mock.calls[0][4] as { load: number }).load;
    await svc.reset();
    send('onState', { state: 'playing', book, load: a });
    send('onProgress', { position: 40, duration: 100, book, load: a });
    expect(svc.reportedBook!()).toBeNull();
    expect(svc.getSnapshot()).toMatchObject({ state: 'idle', position: 0 });
    // The engine's own word after the reset names no book and carries no tag: taken.
    send('onState', { state: 'idle' });
    expect(svc.getSnapshot().state).toBe('idle');
    // And the next load's reports are its own.
    await svc.load(tracks, 0, 5, [], book);
    const b = ((mockModule.load as jest.Mock).mock.calls[1][4] as { load: number }).load;
    send('onProgress', { position: 90, duration: 100, book, load: a });
    expect(svc.getSnapshot().position).toBe(5);
    send('onProgress', { position: 6, duration: 100, book, load: b });
    expect(svc.getSnapshot().position).toBe(6);
  });

  it('takes the loaded queue’s reports again once a reset failed', async () => {
    const svc = await setUp();
    mockModule.reset = jest.fn(async () => {
      throw new Error('no');
    });
    await svc.load(tracks, 0, 0, [], book);
    const a = ((mockModule.load as jest.Mock).mock.calls[0][4] as { load: number }).load;
    await expect(svc.reset()).rejects.toThrow('no');
    send('onProgress', { position: 40, duration: 100, book, load: a });
    expect(svc.getSnapshot().position).toBe(40);
  });

  it("keeps a report of the engine's book when the load failed", async () => {
    const svc = await setUp();
    send('onState', { state: 'playing', book: other });
    (mockModule.load as jest.Mock).mockRejectedValueOnce(new Error('no'));
    await expect(svc.load(tracks, 0, 0, [], book)).rejects.toThrow('no');
    send('onProgress', { position: 40, duration: 100, book: other });
    expect(svc.reportedBook!()).toEqual(other);
    expect(svc.getSnapshot().position).toBe(40);
  });

  it("drops a tick held for its move when another book's report comes", async () => {
    jest.useFakeTimers();
    try {
      const svc = await setUp();
      const heard: [string | undefined, number][] = [];
      svc.subscribe((s) => heard.push([svc.reportedBook!()?.path, s.position]));
      send('onState', { state: 'playing', book });
      send('onProgress', { position: 10, duration: 100, book });
      jest.advanceTimersByTime(1_000);
      send('onProgress', { position: 70, duration: 100, book }); // held for its move
      send('onProgress', { position: 5, duration: 100, book: other });
      jest.advanceTimersByTime(1_000);
      expect(heard).toEqual([
        ['A', 0],
        ['A', 10],
        ['B', 5],
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});

// Binaries that sent progress before the remote move still get the bounded hold (fe#211).
describe('a progress tick that jumped while playing', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** Playing file 0 (100 s long): ticks at `from` and a second on. */
  async function playing(from = 10) {
    const svc = await setUp();
    const heard: number[] = [];
    svc.subscribe((s) => heard.push(s.position));
    send('onState', { state: 'playing' });
    send('onProgress', { position: from, duration: 100 });
    jest.advanceTimersByTime(1_000);
    send('onProgress', { position: from + 1, duration: 100 });
    return { svc, heard: () => heard.slice(2) };
  }

  /** `playing`, its listeners heard from then on as [file, place]. */
  async function heardPlaces(from?: number) {
    const { svc } = await playing(from);
    const places: [number, number][] = [];
    svc.subscribe((s) => places.push([s.trackIndex, s.position]));
    return { svc, places };
  }

  /** Playing up to file 0's end: its last tick at 99.8, then 300 ms on. */
  async function nearTheEnd() {
    const heard = await heardPlaces(98.8);
    jest.advanceTimersByTime(300);
    return heard;
  }

  it('waits for its move, which the store hears before the landed place', async () => {
    const { svc, heard } = await playing();
    let heardWhenMoved: number[] = [];
    svc.onRemoteMove!(() => {
      heardWhenMoved = heard();
    });
    jest.advanceTimersByTime(200);
    send('onProgress', { position: 70, duration: 100 }); // a 60 s skip landed
    expect(heard()).toEqual([11]);
    expect(svc.getSnapshot().position).toBe(11);
    jest.advanceTimersByTime(300);
    send('onRemoteMove', { trackIndex: 0, position: 70 });
    expect(heardWhenMoved).toEqual([11]);
    expect(heard()).toEqual([11, 70]);
    // Its wait is over: nothing more comes of the held tick.
    jest.advanceTimersByTime(1_000);
    expect(heard()).toEqual([11, 70]);
  });

  it('holds a move back too', async () => {
    const { heard } = await playing();
    jest.advanceTimersByTime(1_000);
    send('onProgress', { position: 2, duration: 100 });
    expect(heard()).toEqual([11]);
    send('onRemoteMove', { trackIndex: 0, position: 2 });
    expect(heard()).toEqual([11, 2]);
  });

  // A move into another file lands in a tick with that file's length, held for the move.
  it('keeps the held tick’s length for the move that replaces it', async () => {
    const { svc } = await playing();
    send('onProgress', { position: 3, duration: 250 });
    expect(svc.getSnapshot()).toMatchObject({ position: 11, duration: 100 });
    send('onRemoteMove', { trackIndex: 1, position: 3 });
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 3, duration: 250 });
  });

  it('gives its listeners the landed place even when the move’s handler throws', async () => {
    const { svc, heard } = await playing();
    svc.onRemoteMove!(() => {
      throw new Error('handler failed');
    });
    expect(() => send('onRemoteMove', { trackIndex: 0, position: 70 })).toThrow('handler failed');
    expect(heard()).toEqual([11, 70]);
  });

  it('takes a move the engine made by itself once the wait is over, the newest tick', async () => {
    const { heard } = await playing();
    send('onProgress', { position: 70, duration: 100 });
    jest.advanceTimersByTime(250);
    send('onProgress', { position: 70.25, duration: 100 });
    expect(heard()).toEqual([11]);
    jest.advanceTimersByTime(350);
    expect(heard()).toEqual([11, 70.25]);
    // Playing on from there is taken at once.
    jest.advanceTimersByTime(1_000);
    send('onProgress', { position: 71.3, duration: 100 });
    expect(heard()).toEqual([11, 70.25, 71.3]);
  });

  // A pause inside the wait: the tick stays held (taken as playing stops, its place would end
  // the span there), so the store's save at the pause has the place before the jump.
  it('tells a held tick no move replaced, taken after playing stopped', async () => {
    const { svc, heard } = await playing();
    const landed = jest.fn(() => expect(svc.getSnapshot().position).toBe(70));
    svc.onLanded!(landed);
    send('onProgress', { position: 70, duration: 100 });
    jest.advanceTimersByTime(200);
    send('onState', { state: 'paused' });
    expect(svc.getSnapshot()).toMatchObject({ state: 'paused', position: 11 });
    expect(landed).not.toHaveBeenCalled();
    jest.advanceTimersByTime(400);
    expect(heard()).toEqual([11, 11, 70]);
    expect(landed).toHaveBeenCalledTimes(1);
  });

  it('tells nothing of a held tick taken while playing, nor of one its move replaced', async () => {
    const { svc } = await playing();
    const landed = jest.fn();
    svc.onLanded!(landed);
    send('onProgress', { position: 70, duration: 100 });
    jest.advanceTimersByTime(600);
    expect(svc.getSnapshot().position).toBe(70);
    jest.advanceTimersByTime(1_000);
    send('onProgress', { position: 20, duration: 100 });
    send('onState', { state: 'paused' });
    send('onRemoteMove', { trackIndex: 0, position: 20 });
    jest.advanceTimersByTime(1_000);
    expect(svc.getSnapshot()).toMatchObject({ state: 'paused', position: 20 });
    expect(landed).not.toHaveBeenCalled();
  });

  it('ends a hold whose timer never fired at the next tick (Android pauses JS timers)', async () => {
    const { heard } = await playing();
    send('onProgress', { position: 70, duration: 100 });
    expect(heard()).toEqual([11]);
    // A wall-clock adjustment cannot expire the hold.
    jest.setSystemTime(Date.now() + 60_000);
    send('onProgress', { position: 70, duration: 100 });
    expect(heard()).toEqual([11]);
    // Simulate a suspended timer while the monotonic clock keeps advancing.
    const clock = jest.spyOn(performance, 'now').mockReturnValue(performance.now() + 1_000);
    try {
      send('onProgress', { position: 71, duration: 100 });
    } finally {
      clock.mockRestore();
    }
    expect(heard()).toEqual([11, 70, 71]);
  });

  it('takes ticks that play on at the speed at once', async () => {
    const { svc, heard } = await playing();
    (mockModule as Record<string, unknown>).setRate = jest.fn(async () => {});
    await svc.setRate(3);
    jest.advanceTimersByTime(2_000);
    send('onProgress', { position: 17, duration: 100 }); // 6 s in 2 s at 3x
    expect(heard().at(-1)).toBe(17);
  });

  it('never holds the first tick of a play (a resume’s auto-rewind)', async () => {
    const { heard } = await playing();
    send('onState', { state: 'paused' });
    jest.advanceTimersByTime(60_000);
    send('onState', { state: 'playing' });
    send('onProgress', { position: 1, duration: 100 });
    expect(heard().at(-1)).toBe(1);
  });

  it('drops a held tick for a place the store set (its own seek)', async () => {
    const { svc, heard } = await playing();
    (mockModule as Record<string, unknown>).seekTo = jest.fn(async () => {});
    send('onProgress', { position: 40, duration: 100 });
    await svc.seekTo(40.5);
    jest.advanceTimersByTime(1_000);
    expect(heard()).toEqual([11, 40.5]);
  });

  it('takes the tick after its own seek at once, never held for a jump', async () => {
    const { svc, heard } = await playing();
    (mockModule as Record<string, unknown>).seekTo = jest.fn(async () => {});
    await svc.seekTo(80);
    send('onProgress', { position: 80.2, duration: 100 });
    expect(heard()).toEqual([11, 80, 80.2]);
  });

  // fe#351: held, the engine's clamped place (a VBR file it measures short) was replaced by the
  // asked one as the call resolved, and the store heard of the clamp only as the engine ran on
  // into the next file.
  it('takes a tick at once while its own seek is out, the clamped place too', async () => {
    const { svc, heard } = await playing();
    (mockModule as Record<string, unknown>).seekTo = jest.fn(async () => {
      send('onProgress', { position: 90, duration: 90 }); // clamped at its measure
    });
    await svc.seekTo(95);
    expect(heard()).toEqual([11, 90, 95]);
    // Measured from the call's place after it: a later jump is held again.
    jest.advanceTimersByTime(1_000);
    send('onProgress', { position: 30, duration: 100 });
    expect(heard()).toEqual([11, 90, 95, 30]);
    jest.advanceTimersByTime(1_000);
    send('onProgress', { position: 80, duration: 100 });
    expect(heard()).toEqual([11, 90, 95, 30]);
  });

  it('takes a held tick before the file changes (iOS: the change comes first)', async () => {
    const { svc, heard } = await playing();
    send('onProgress', { position: 70, duration: 100 });
    send('onTrackChange', { index: 1 });
    expect(heard()).toEqual([11, 70, 0]);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0 });
  });

  it.each(['ios', 'android'] as const)(
    'reports a remote next near EOF before its first %s tick',
    async (os) => {
      const previous = Platform.OS;
      Platform.OS = os;
      try {
        const { svc, places } = await nearTheEnd();
        const moved = jest.fn(() => expect(places).toEqual([]));
        svc.onRemoteMove!(moved);
        send('onRemoteMove', {
          trackIndex: 1n,
          position: 0.05,
          ...(os === 'ios' && { duration: 200 }),
        });
        expect(svc.getSnapshot()).toMatchObject({
          trackIndex: 1,
          position: 0.05,
          duration: os === 'ios' ? 200 : 0,
        });
        send('onTrackChange', { index: 1n });
        send('onProgress', { trackIndex: 1, position: 0.25, duration: 200 });
        expect(moved).toHaveBeenCalledTimes(1);
        expect(moved).toHaveBeenCalledWith(1, 0.05);
        expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0.25, duration: 200 });
      } finally {
        Platform.OS = previous;
      }
    },
  );

  it('drops a held tick from the file a remote chapter selection left', async () => {
    const { svc, places } = await heardPlaces();
    send('onProgress', { trackIndex: 0, position: 80, duration: 100 });
    expect(places).toEqual([]);
    send('onRemoteMove', { trackIndex: 1, position: 25 });
    expect(places).toEqual([[1, 25]]);
    expect(svc.getSnapshot().duration).toBe(0);
    jest.advanceTimersByTime(600);
    expect(places).toEqual([[1, 25]]);
  });

  // iOS tells a remote move that rebuilds into another file at once: the move, then its file
  // and target. The start seek's landing, after a slow stream readies, is a tick of that place,
  // never a second move, and nothing in between takes the place back to the file it left.
  it('takes an iOS remote rebuild at its chosen place at once, its landing as a tick', async () => {
    const { svc, places } = await heardPlaces();
    const moved = jest.fn(() => expect(places).toEqual([]));
    svc.onRemoteMove!(moved);
    send('onRemoteMove', { trackIndex: 1, position: 25, duration: 200 });
    send('onTrackChange', { index: 1, duration: 200 });
    send('onProgress', { trackIndex: 1, position: 25, duration: 200 });
    send('onState', { state: 'loading' }); // the play waits for the start seek
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 25, duration: 200 });
    jest.advanceTimersByTime(3_000);
    send('onProgress', { trackIndex: 1, position: 25.02, duration: 200 }); // landed
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 25.02 });
    send('onState', { state: 'playing' });
    jest.advanceTimersByTime(1_000);
    send('onProgress', { trackIndex: 1, position: 26, duration: 200 });
    expect(moved).toHaveBeenCalledWith(1, 25);
    expect(places.every(([file]) => file === 1)).toBe(true);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 26, duration: 200 });
  });

  // A lock screen skip replaces the app's seek still landing: told at once, then the seek's call
  // resolves, and its place is not the engine's any more.
  it.each(['seekTo', 'skipToTrack'] as const)(
    'keeps an iOS remote move told while the app’s own %s was out',
    async (call) => {
      const { svc } = await playing();
      const out = Promise.withResolvers<void>();
      Object.assign(mockModule, { supportsIndexedSeek: true, [call]: jest.fn(() => out.promise) });
      const own = call === 'seekTo' ? svc.seekTo(40, 0) : svc.skipToTrack(0, 40);
      send('onRemoteMove', { trackIndex: 0, position: 70, duration: 100 });
      send('onProgress', { trackIndex: 0, position: 70, duration: 100 });
      out.resolve();
      await own;
      expect(svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 70 });
      // The next one is its own.
      Object.assign(mockModule, { [call]: jest.fn(async () => {}) });
      await (call === 'seekTo' ? svc.seekTo(20, 0) : svc.skipToTrack(0, 20));
      expect(svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 20 });
    },
  );

  // AVPlayer completes a seek whose queue was replaced only after the call that replaced it has
  // answered.
  it.each([
    ['a later chapter change', { trackIndex: 1, position: 5 }],
    ['the load of another book', { trackIndex: 1, position: 7 }],
    ['a stop', { trackIndex: 0, position: 0 }],
  ] as const)('drops the place of an own seek %s replaced', async (by, place) => {
    const { svc } = await playing();
    const out = Promise.withResolvers<void>();
    Object.assign(mockModule, {
      supportsIndexedSeek: true,
      seekTo: jest.fn(() => out.promise),
      skipToTrack: jest.fn(async () => {}),
      reset: jest.fn(async () => {}),
    });
    const own = svc.seekTo(40, 0);
    if (by === 'a stop') await svc.reset();
    else if (by === 'a later chapter change') await svc.skipToTrack(1, 5);
    else await svc.load(tracks, 1, 7, [], { ...book, path: 'B' });
    out.resolve();
    await own;
    expect(svc.getSnapshot()).toMatchObject(place);
  });

  it('takes an own seek asked while a load was on its way', async () => {
    const { svc } = await playing();
    const out = Promise.withResolvers<void>();
    Object.assign(mockModule, { supportsIndexedSeek: true, seekTo: jest.fn(() => out.promise) });
    const loaded = svc.load(tracks, 1, 7, [], book);
    const own = svc.seekTo(40, 1);
    await loaded;
    out.resolve();
    await own;
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 40 });
  });

  it('takes the iOS file duration on natural advance before its first tick', async () => {
    const { svc } = await nearTheEnd();
    send('onTrackChange', { index: 1n, duration: 200 });
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0, duration: 200 });
  });

  // A remote move rebuilt in the same file: iOS reads 0 from a fresh item with no server length.
  it('keeps a known file length when a move in that file tells it as 0', async () => {
    const { svc } = await playing();
    send('onRemoteMove', { trackIndex: 0, position: 40, duration: 0 });
    send('onTrackChange', { index: 0, duration: 0 });
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 40, duration: 100 });
  });

  // A held tick from a fresh iOS item tells no length either: 0 is not the file's.
  it('keeps a known file length when the tick held for a move in that file tells it as 0', async () => {
    const { svc } = await playing();
    send('onProgress', { position: 70, duration: 0 }); // a skip landed, held for its move
    send('onRemoteMove', { trackIndex: 0, position: 70 });
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 70, duration: 100 });
  });

  it('starts the new file at 0 on iOS, where its first tick comes after the change', async () => {
    const { svc, places } = await nearTheEnd();
    send('onTrackChange', { index: 1 });
    send('onState', { state: 'paused' }); // before the new file's first tick
    expect(places).toEqual([
      [1, 0],
      [1, 0],
    ]);
    jest.advanceTimersByTime(600);
    send('onProgress', { position: 0.3, duration: 200 });
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0.3, duration: 200 });
  });

  // fe#351: told with the old file's length, any report before the new file's first tick (a
  // stall at the file change) gave the store that length as the engine's measure of the new file.
  it('tells a new file with no length until its own tick, never the old file’s', async () => {
    const { svc } = await nearTheEnd();
    const lengths: [number, number][] = [];
    svc.subscribe((s) => lengths.push([s.trackIndex, s.duration]));
    send('onTrackChange', { index: 1 });
    send('onState', { state: 'loading' }); // the new file stalls before its first tick
    expect(lengths).toEqual([
      [1, 0],
      [1, 0],
    ]);
    send('onProgress', { position: 0.3, duration: 200, trackIndex: 1 });
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, duration: 200 });
  });

  it('keeps the place on iOS when a rebuild tells the file it is already in', async () => {
    const { svc, places } = await heardPlaces();
    send('onTrackChange', { index: 0 });
    expect(places).toEqual([[0, 11]]);
    // The same file: its length stands.
    expect(svc.getSnapshot().duration).toBe(100);
  });

  // A call that never settles would leave every later tick taken at once, no jump held.
  it('holds a jump again once its own seek has been out too long', async () => {
    const { svc, heard } = await playing();
    (mockModule as Record<string, unknown>).seekTo = jest.fn(() => new Promise<void>(() => {}));
    void svc.seekTo(80);
    jest.advanceTimersByTime(1_000);
    send('onProgress', { position: 12, duration: 100 });
    jest.advanceTimersByTime(10_000);
    send('onProgress', { position: 22, duration: 100 });
    expect(heard()).toEqual([11, 12, 22]);
    // The lock screen's scrub, its report still to come: held for it, as with no seek out.
    jest.advanceTimersByTime(1_000);
    send('onProgress', { position: 70, duration: 100 });
    expect(heard()).toEqual([11, 12, 22]);
  });

  describe('on Android, where the new file’s tick comes before its change', () => {
    beforeEach(() => {
      Platform.OS = 'android';
    });
    afterEach(() => {
      Platform.OS = 'ios';
    });

    /** The new file's tick, naming it, then its change: a move into file 1, its report still
     * to come. */
    function moveIntoFile1(position: number) {
      send('onProgress', { position, duration: 250, trackIndex: 1 });
      send('onTrackChange', { index: 1 });
    }
    /** File 1's first tick, then its change: a run-on from `nearTheEnd`. */
    function runOnIntoFile1() {
      send('onProgress', { position: 0.05, duration: 200, trackIndex: 1 });
      send('onTrackChange', { index: 1 });
    }

    it('tells the held tick under the new file, with its move', async () => {
      const { svc, places } = await heardPlaces();
      let heardWhenMoved: [number, number][] | null = null;
      svc.onRemoteMove!(() => {
        heardWhenMoved = [...places];
      });
      moveIntoFile1(3);
      expect(places).toEqual([]);
      send('onRemoteMove', { trackIndex: 1, position: 3 });
      expect(heardWhenMoved).toEqual([]);
      expect(places).toEqual([[1, 3]]);
      expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 3, duration: 250 });
    });

    it('tells the held tick under the new file once the wait is over', async () => {
      const { places } = await heardPlaces();
      moveIntoFile1(0.2);
      jest.advanceTimersByTime(600);
      expect(places).toEqual([[1, 0.2]]);
    });

    it('keeps the place before a move with its own file when playing stops first', async () => {
      const { svc, places } = await heardPlaces();
      const landed = jest.fn();
      svc.onLanded!(landed);
      moveIntoFile1(3);
      send('onState', { state: 'paused' });
      expect(places).toEqual([[0, 11]]);
      jest.advanceTimersByTime(600);
      expect(places).toEqual([
        [0, 11],
        [1, 3],
      ]);
      expect(landed).toHaveBeenCalledTimes(1);
    });

    it('seeks in the snapshot’s file, back from the one a held move went to', async () => {
      const { svc, places } = await heardPlaces();
      const seekTo = jest.fn(async () => {});
      const skipToTrack = jest.fn(async () => {});
      Object.assign(mockModule, { seekTo, skipToTrack });
      moveIntoFile1(3);
      await svc.seekTo(40);
      expect(seekTo).not.toHaveBeenCalled();
      expect(skipToTrack).toHaveBeenCalledWith(0, 40);
      expect(places).toEqual([[0, 40]]);
      jest.advanceTimersByTime(600);
      expect(places).toEqual([[0, 40]]);
    });

    it('tells a run-on into the next file at once, its place the new file’s', async () => {
      const { svc, places } = await nearTheEnd();
      runOnIntoFile1();
      expect(places).toEqual([[1, 0.05]]);
      expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0.05, duration: 200 });
    });

    // fe#351: told under the old file, a paused move's place past the new file's measure read
    // as the old file's, so no fault, and its length was kept for the wrong file.
    it('takes a paused tick naming another file at once, its place and length that file’s', async () => {
      const svc = await setUp();
      const places: [number, number, number][] = [];
      svc.subscribe((s) => places.push([s.trackIndex, s.position, s.duration]));
      send('onState', { state: 'paused' });
      send('onProgress', { position: 11, duration: 100, trackIndex: 0 });
      send('onProgress', { position: 600, duration: 600, trackIndex: 1 });
      send('onTrackChange', { index: 1 });
      expect(places).toEqual([
        [0, 0, 0],
        [0, 11, 100],
        [1, 600, 600],
      ]);
    });

    it('holds a tick naming another file that playing does not explain, told with its file', async () => {
      const { places } = await heardPlaces();
      send('onProgress', { position: 3, duration: 250, trackIndex: 1 });
      expect(places).toEqual([]);
      jest.advanceTimersByTime(600);
      send('onTrackChange', { index: 1 }); // after the wait: told already
      expect(places).toEqual([[1, 3]]);
    });

    it('takes a chapter transition with no preceding tick at its reported file position', async () => {
      const { svc, places } = await heardPlaces();
      send('onTrackChange', { index: 1, position: 32.5, duration: 200 });
      expect(places).toEqual([[1, 32.5]]);
      expect(svc.getSnapshot().duration).toBe(200);
    });

    it('tells a file change no tick told under the new file, its place to follow', async () => {
      const { svc, places } = await heardPlaces();
      send('onTrackChange', { index: 1 });
      expect(places).toEqual([[1, 0]]);
      // No length of its own yet: never the one of the file it left.
      expect(svc.getSnapshot().duration).toBe(0);
      jest.advanceTimersByTime(1_000);
      send('onProgress', { position: 1, duration: 200, trackIndex: 1 });
      expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 1, duration: 200 });
    });

    it('takes its own move’s tick into another file at once, while the call is out', async () => {
      const { svc, places } = await heardPlaces();
      Object.assign(mockModule, {
        skipToTrack: jest.fn(async () => {
          send('onProgress', { position: 40, duration: 250, trackIndex: 1 });
          send('onTrackChange', { index: 1 });
        }),
      });
      await svc.skipToTrack(1, 40);
      expect(places).toEqual([
        [1, 40],
        [1, 40],
      ]);
    });

    it('saves a pause right after a run-on in the new file, never at the old one’s end', async () => {
      const { svc, places } = await nearTheEnd();
      runOnIntoFile1();
      send('onState', { state: 'paused' }); // within the hold's 600 ms
      jest.advanceTimersByTime(600);
      expect(places).toEqual([
        [1, 0.05],
        [1, 0.05],
      ]);
      expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0.05 });
    });
  });
});

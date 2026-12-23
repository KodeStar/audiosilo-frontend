import type { PlaybackSnapshot, PlaybackTrack } from '@/playback/types';

import { buildCastItems } from './cast-media';
import type { PrepareCast } from './cast-prepare';
import { CastPlaybackService, castState, REMINT_EVERY_MS } from './cast-service';
import { createCastTokenCache } from './cast-token';
import { setCastTrailSink } from './cast-trail';
import { androidReceiver } from '@/testing/android-cast-receiver';
import { fromSdkStatus, type SdkStatus } from './sdk-shapes';
import type { CastMediaStatus, CastQueueLoad, CastRemote } from './types';

const BOOK = { connectionId: 'srv.3', libraryId: 2, path: 'A/B' };

const TRACKS: PlaybackTrack[] = [0, 1, 2].map((i) => ({
  id: `2:A/B/0${i}.mp3`,
  url: `local-${i}`,
  title: 'Book',
  duration: 600,
}));

const urls = {
  streamUrl: (lib: number, path: string, _d?: boolean, o?: { transcode?: boolean }) =>
    `https://h/stream?path=${path}${o?.transcode ? '&transcode=1' : ''}&token=CAST`,
  coverUrl: () => 'https://h/cover?token=CAST',
};

/** Lets the service's chained promises (a mint, a reload) run out. */
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function fakeRemote() {
  let statusHandler: ((s: CastMediaStatus | null) => void) | null = null;
  let progressHandler: (() => void) | null = null;
  const loads: CastQueueLoad[] = [];
  const remote: CastRemote & { loads: CastQueueLoad[] } = {
    loads,
    load: jest.fn(async (req: CastQueueLoad) => {
      loads.push(req);
    }),
    play: jest.fn(async () => {}),
    pause: jest.fn(async () => {}),
    seek: jest.fn(async () => {}),
    setRate: jest.fn(async () => {}),
    stop: jest.fn(async () => {}),
    readStatus: jest.fn(async () => null),
    onStatus: (h) => {
      statusHandler = h;
      return () => {
        statusHandler = null;
      };
    },
    onProgress: (h) => {
      progressHandler = h;
      return () => {
        progressHandler = null;
      };
    },
  };
  return {
    remote,
    status: (s: Partial<CastMediaStatus> | null) =>
      statusHandler?.(s ? { playerState: 'playing', position: 0, rate: 1, ...s } : null),
    // An SDK tick. `_sdkEstimate` is the position the SDK would show then: the service never
    // takes it (only a receiver status is a place), so a test passes it to say what it ignores.
    progress: (_sdkEstimate?: number) => progressHandler?.(),
  };
}

const prepareWith =
  (transcode = false): PrepareCast =>
  async (tracks, book) => ({ items: buildCastItems(tracks, book, urls, transcode) });

function setup(opts: { transcode?: boolean; prepare?: PrepareCast } = {}) {
  const fake = fakeRemote();
  let clock = 1_000_000;
  const svc = new CastPlaybackService(
    fake.remote,
    opts.prepare ?? prepareWith(opts.transcode),
    () => clock,
  );
  const snaps: PlaybackSnapshot[] = [];
  svc.subscribe((s) => snaps.push(s));
  const moves: [number, number][] = [];
  svc.onRemoteMove((t, p) => moves.push([t, p]));
  const rates: number[] = [];
  svc.onRateChange((r) => rates.push(r));
  return {
    ...fake,
    svc,
    snaps,
    moves,
    rates,
    tick: (ms: number) => {
      clock += ms;
    },
    url: (i: number) => fake.remote.loads.at(-1)!.items[i].url,
  };
}

/** The fake receiver of `setup` as the Android SDK reports it (`androidReceiver`). */
function android(t: ReturnType<typeof setup>) {
  return androidReceiver({
    remote: t.remote,
    loads: t.remote.loads,
    status: (st) => t.status(st),
    progress: () => t.progress(),
    tick: t.tick,
  });
}

/** Hold the receiver's answer to the next load: it is recorded at once, and resolves when the
 * returned function is called. */
function holdLoad(t: ReturnType<typeof setup>): () => void {
  let answer: () => void = () => {};
  (t.remote.load as jest.Mock).mockImplementationOnce(
    (req) =>
      new Promise<void>((resolve) => {
        t.remote.loads.push(req);
        answer = resolve;
      }),
  );
  return () => answer();
}

/** Hold the receiver's answer to the next load as `holdLoad` does, and refuse it when the
 * returned function is called. */
function refuseLoad(t: ReturnType<typeof setup>): (err: Error) => void {
  let refuse: (err: Error) => void = () => {};
  (t.remote.load as jest.Mock).mockImplementationOnce(
    (req) =>
      new Promise<void>((_resolve, reject) => {
        t.remote.loads.push(req);
        refuse = reject;
      }),
  );
  return (err) => refuse(err);
}

// The service bounds the wait for a load's answer with a timer (`LOAD_ANSWER_MS`): a load a test
// holds unanswered must never have it fire on its own after the test.
beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('castState', () => {
  const ctx = { prev: 'paused' as const, lastTrack: false, loading: false };
  const s = (
    playerState: CastMediaStatus['playerState'],
    idleReason?: CastMediaStatus['idleReason'],
  ) => ({ playerState, idleReason, position: 0, rate: 1 }) as CastMediaStatus;

  it('maps the receiver onto the store', () => {
    expect(castState(s('playing'), ctx)).toBe('playing');
    expect(castState(s('paused'), ctx)).toBe('paused');
    expect(castState(s('loading'), ctx)).toBe('loading');
    expect(castState(s('buffering'), ctx)).toBe('loading');
    // a buffer while playing is the receiver's own business: no stall watchdog for it
    expect(castState(s('buffering'), { ...ctx, prev: 'playing' })).toBe('playing');
  });

  it('reads idle by its reason', () => {
    expect(castState(s('idle', 'finished'), { ...ctx, lastTrack: true })).toBe('ended');
    expect(castState(s('idle', 'finished'), ctx)).toBe('loading'); // on to the next file
    expect(castState(s('idle', 'error'), ctx)).toBe('error');
    expect(castState(s('idle', 'cancelled'), ctx)).toBe('paused');
    expect(castState(s('idle', 'interrupted'), ctx)).toBe('paused');
    expect(castState(s('idle'), { ...ctx, loading: true })).toBe('loading');
    expect(castState(s('idle'), ctx)).toBe('idle');
    // between items while playing: no play button
    expect(castState(s('idle'), { ...ctx, prev: 'playing' })).toBe('playing');
  });

  it('reads the receiver between items alike in either shape (fe#483)', () => {
    const between = (playerState: 'idle' | 'loading') =>
      ({ ...s(playerState), loadingItemId: 4 }) as CastMediaStatus;
    for (const shape of ['idle', 'loading'] as const) {
      expect(castState(between(shape), { ...ctx, prev: 'playing' })).toBe('playing');
      expect(castState(between(shape), { ...ctx, prev: 'playing', loading: true })).toBe('loading');
    }
  });
});

describe('CastPlaybackService', () => {
  it('names the book it gave the receiver, by a load or a queue it adopted, none after a reset', async () => {
    const t = setup();
    expect(t.svc.loadedBook()).toBeNull();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    expect(t.svc.loadedBook()).toEqual(BOOK);
    await t.svc.reset();
    expect(t.svc.loadedBook()).toBeNull();
    await t.svc.adoptQueue(TRACKS, BOOK);
    expect(t.svc.loadedBook()).toEqual(BOOK);
  });

  // The queue a session that ends hands back to the phone carries the chapters it was loaded
  // with (Android builds the engine's items from them).
  it('gives back the queue it loaded with its chapters', async () => {
    const t = setup();
    const chapters = [{ fileIndex: 0, startInFile: 0, endInFile: 60, title: 'One' }];
    await t.svc.load(TRACKS, 0, 0, chapters, BOOK);
    expect(t.svc.loadedQueue()).toEqual({ tracks: TRACKS, chapters, book: BOOK });
  });

  it('finding 11: an adopted transcoded item keeps the offset its stream started at', async () => {
    const t = setup({ transcode: true });
    const status: CastMediaStatus = {
      playerState: 'playing',
      customIndex: 0,
      position: 20,
      rate: 1,
      book: BOOK,
      // Sent by the app's previous run: its cast token is not the one this run mints.
      contentId: 'https://h/stream?path=A/B/00.mp3&transcode=1&token=OLD&t=1800',
    };
    // As `adoptReceiverBook` does: the store adopts the place (the router hands it on).
    t.svc.adoptPlace({ state: 'playing', trackIndex: 0, position: 1820, duration: 600, rate: 1 });
    await t.svc.adoptQueue(TRACKS, BOOK, status);
    t.tick(1000);
    t.status({ customIndex: 0, position: 21 });
    expect(t.svc.getSnapshot().position).toBe(1821);
    t.status({ ...status, position: 22 });
    expect(t.svc.getSnapshot().position).toBe(1822);
    expect(t.moves).toEqual([]);
  });

  it('maps a resumed queue item by its old content ID on later sparse reports', async () => {
    const t = setup();
    const ids = [1, 2, 0].map((i) => urls.streamUrl(2, `A/B/0${i}.mp3`).replace('CAST', 'OLD'));
    await t.svc.adoptQueue(TRACKS, BOOK, {
      playerState: 'playing',
      rate: 1,
      position: 14,
      book: BOOK,
      customIndex: 0,
      currentItemId: 50,
      queueItemIds: [50, 51, 52],
      queueContentIds: ids,
    });
    t.status({ book: BOOK, currentItemId: 51, customIndex: 1, position: 23 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 23 });
    t.status({
      book: BOOK,
      customIndex: 0,
      contentId: urls.streamUrl(2, 'absent.mp3'),
      position: 77,
    });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 23 });
  });

  it('keeps the adopted file order and stream offset when both phone sends reject', async () => {
    const t = setup({ transcode: true });
    const ids = [1, 0, 2].map(
      (i) => urls.streamUrl(2, `A/B/0${i}.mp3`, false, { transcode: true }) + '&t=100',
    );
    await t.svc.adoptQueue(TRACKS, BOOK, {
      playerState: 'playing',
      position: 12,
      rate: 1,
      book: BOOK,
      currentItemId: 50,
      customIndex: 0,
      queueItemIds: [50, 51, 52],
      queueContentIds: ids,
    });
    jest.mocked(t.remote.load).mockRejectedValue(new Error('load rejected'));
    await expect(t.svc.skipToTrack(2, 40)).rejects.toThrow('load rejected');
    t.status({ book: BOOK, currentItemId: 50, customIndex: 0, position: 14 });
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1, position: 114 });
  });

  it('keeps the stream offset it had when a transcoded seek is rejected outright', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    await t.svc.play();
    const playing = t.url(1);
    t.status({ contentId: playing, customIndex: 1, position: 5 });
    jest.mocked(t.remote.load).mockRejectedValue(new Error('load rejected'));
    await expect(t.svc.seekTo(400)).rejects.toThrow('load rejected');
    // The receiver plays on from the `&t=100` it was given, never the one asked for.
    t.status({ contentId: playing, customIndex: 1, position: 10 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 110 });
  });

  // fe#537: overlapping transcoded seeks answered out of order. Only a send newer than the one
  // the receiver is known to play moves the mapping a later outright rejection restores.
  it('an earlier seek taken after the latest was rejected outright is the mapping', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    await t.svc.play();
    t.status({ contentId: t.url(1), customIndex: 1, position: 5 });
    const answer = holdLoad(t);
    const first = t.svc.seekTo(300);
    await flush();
    const taken = t.url(1);
    // The later seek (and its resend with a minted token) is rejected while the first is out.
    jest.mocked(t.remote.load).mockRejectedValue(new Error('load rejected'));
    await expect(t.svc.seekTo(400)).rejects.toThrow('load rejected');
    answer();
    await first;
    await flush();
    // The receiver plays the first seek's `&t=300`, never the `&t=100` it had before both.
    t.status({ contentId: taken, customIndex: 1, position: 10 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 310 });
  });

  it('an earlier seek taken after a landing on the restored media is still the mapping', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    await t.svc.play();
    const had = t.url(1);
    t.status({ contentId: had, customIndex: 1, position: 5 });
    const answer = holdLoad(t);
    const first = t.svc.seekTo(300);
    await flush();
    const taken = t.url(1);
    jest.mocked(t.remote.load).mockRejectedValue(new Error('load rejected'));
    await expect(t.svc.seekTo(400)).rejects.toThrow('load rejected');
    // The receiver says it still plays what it had while the first seek is out.
    t.status({ contentId: had, customIndex: 1, position: 7 });
    answer();
    await first;
    await flush();
    t.status({ contentId: taken, customIndex: 1, position: 10 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 310 });
  });

  it('an earlier seek never answered after the latest was rejected leaves the mapping', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    await t.svc.play();
    const had = t.url(1);
    t.status({ contentId: had, customIndex: 1, position: 5 });
    holdLoad(t); // its answer never comes (`LOAD_ANSWER_MS`)
    const first = t.svc.seekTo(300);
    await flush();
    jest.mocked(t.remote.load).mockRejectedValue(new Error('load rejected'));
    await expect(t.svc.seekTo(400)).rejects.toThrow('load rejected');
    jest.advanceTimersByTime(20_000);
    await first;
    await flush();
    t.status({ contentId: had, customIndex: 1, position: 10 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 110 });
  });

  it('an earlier seek whose answer timed out before the latest was rejected leaves the mapping', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    await t.svc.play();
    const had = t.url(1);
    t.status({ contentId: had, customIndex: 1, position: 5 });
    holdLoad(t); // its answer never comes (`LOAD_ANSWER_MS`)
    const first = t.svc.seekTo(300);
    await flush();
    jest.advanceTimersByTime(10_000);
    const refuse = refuseLoad(t);
    const second = t.svc.seekTo(400);
    await flush();
    // The first seek's wait runs out while the later one is still out.
    jest.advanceTimersByTime(10_000);
    await first;
    await flush();
    jest.mocked(t.remote.load).mockRejectedValue(new Error('load rejected'));
    refuse(new Error('load rejected'));
    await expect(second).rejects.toThrow('load rejected');
    await flush();
    t.status({ contentId: had, customIndex: 1, position: 10 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 110 });
  });

  // fe#546: a play held while a skip's queue was on its way, sent once as the queue lands paused
  // before the receiver answered its load, is not sent a second time with that answer.
  it('a play held through a skip goes once when the queue lands paused before its answer', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    t.status({ contentId: t.url(1), customIndex: 1, position: 100, playerState: 'paused' });
    const answer = holdLoad(t);
    const skip = t.svc.skipToTrack(2, 0);
    await flush();
    await t.svc.play();
    expect(t.remote.play).not.toHaveBeenCalled();
    t.status({ contentId: t.url(2), customIndex: 2, position: 0, playerState: 'paused' });
    await flush();
    expect(t.remote.play).toHaveBeenCalledTimes(1);
    answer();
    await skip;
    await flush();
    expect(t.remote.play).toHaveBeenCalledTimes(1);
  });

  it('a play asked after the landing sent one still goes with the answer', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    t.status({ contentId: t.url(1), customIndex: 1, position: 100, playerState: 'paused' });
    const answer = holdLoad(t);
    const skip = t.svc.skipToTrack(2, 0);
    await flush();
    await t.svc.play();
    t.status({ contentId: t.url(2), customIndex: 2, position: 0, playerState: 'paused' });
    await flush();
    // Paused and played again before the answer: the later play is held, and goes with it.
    await t.svc.pause();
    await t.svc.play();
    expect(t.remote.play).toHaveBeenCalledTimes(1);
    answer();
    await skip;
    await flush();
    expect(t.remote.play).toHaveBeenCalledTimes(2);
  });

  it("a landing's play the receiver rejected is sent again with the load's answer", async () => {
    const t = setup();
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    t.status({ contentId: t.url(1), customIndex: 1, position: 100, playerState: 'paused' });
    const answer = holdLoad(t);
    const skip = t.svc.skipToTrack(2, 0);
    await flush();
    await t.svc.play();
    (t.remote.play as jest.Mock).mockRejectedValueOnce(new Error('INVALID_REQUEST'));
    t.status({ contentId: t.url(2), customIndex: 2, position: 0, playerState: 'paused' });
    await flush();
    expect(t.remote.play).toHaveBeenCalledTimes(1);
    answer();
    await skip;
    await flush();
    expect(t.remote.play).toHaveBeenCalledTimes(2);
  });

  it("a landing's play rejected after the load's answer took it as sent goes again then", async () => {
    const t = setup();
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    t.status({ contentId: t.url(1), customIndex: 1, position: 100, playerState: 'paused' });
    const answer = holdLoad(t);
    const skip = t.svc.skipToTrack(2, 0);
    await flush();
    await t.svc.play();
    let reject: (err: Error) => void = () => {};
    (t.remote.play as jest.Mock).mockImplementationOnce(
      () => new Promise<void>((_resolve, no) => (reject = no)),
    );
    t.status({ contentId: t.url(2), customIndex: 2, position: 0, playerState: 'paused' });
    await flush();
    answer();
    await skip;
    await flush();
    // The answer sent none: the landing's play was still on its way.
    expect(t.remote.play).toHaveBeenCalledTimes(1);
    reject(new Error('INVALID_REQUEST'));
    await flush();
    expect(t.remote.play).toHaveBeenCalledTimes(2);
  });

  it("another book's first queue keeps no place of the book before it", async () => {
    let minted: () => void = () => {};
    const t = setup({
      prepare: async (tracks, book, opts) => {
        if (opts?.freshToken && book.path === BOOK.path) {
          await new Promise<void>((resolve) => (minted = resolve));
        }
        return { items: buildCastItems(tracks, book, urls, false) };
      },
    });
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    t.status({ contentId: t.url(1), customIndex: 1, position: 105 });
    t.tick(1000);
    // A skip rejected outright, its fresh token still being minted...
    (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
    const move = t.svc.skipToTrack(2, 0);
    await flush();
    // ...when another book loads, its first queue and its resend rejected outright too.
    (t.remote.load as jest.Mock)
      .mockRejectedValueOnce(new Error('LOAD_FAILED'))
      .mockRejectedValueOnce(new Error('LOAD_FAILED'));
    await expect(t.svc.load(TRACKS, 0, 30, [], { ...BOOK, path: 'A/C' })).rejects.toThrow(
      'LOAD_FAILED',
    );
    // The place meant is the one that book asked for, never the first book's file 1.
    const { intended } = t.svc as unknown as { intended: { trackIndex: number } | null };
    expect(intended?.trackIndex).toBe(0);
    minted();
    await expect(move).rejects.toThrow('LOAD_FAILED');
  });

  // fe#546: the place meant goes back with the mapping, so a status or an error of the media the
  // receiver plays is never read as it skipping past the place it was refused.
  it('an earlier skip taken after the latest was rejected outright is the place meant', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    await t.svc.play();
    t.status({ contentId: t.url(1), customIndex: 1, position: 105 });
    const answer = holdLoad(t);
    const first = t.svc.skipToTrack(2, 0);
    await flush();
    const taken = t.url(2);
    // The later skip back to file 0 (and its resend with a minted token) is rejected outright.
    jest.mocked(t.remote.load).mockRejectedValue(new Error('load rejected'));
    await expect(t.svc.skipToTrack(0, 0)).rejects.toThrow('load rejected');
    answer();
    await first;
    await flush();
    t.tick(1000);
    // The receiver errs on file 2: shown there, where a Retry loads it, never file 0.
    t.status({
      contentId: taken,
      customIndex: 2,
      position: 4,
      playerState: 'idle',
      idleReason: 'error',
    });
    await flush();
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'error', trackIndex: 2 });
  });

  it('the latest skip rejected outright means the place the receiver plays on', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    await t.svc.play();
    const had = t.url(1);
    t.status({ contentId: had, customIndex: 1, position: 105 });
    t.tick(1000);
    jest.mocked(t.remote.load).mockRejectedValue(new Error('load rejected'));
    await expect(t.svc.skipToTrack(0, 0)).rejects.toThrow('load rejected');
    await flush();
    t.tick(1000);
    t.status({
      contentId: had,
      customIndex: 1,
      position: 108,
      playerState: 'idle',
      idleReason: 'error',
    });
    await flush();
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'error', trackIndex: 1 });
  });

  it('an earlier seek taken after a later one was taken is no word on the mapping', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 1, 100, [], BOOK);
    await t.svc.play();
    t.status({ contentId: t.url(1), customIndex: 1, position: 5 });
    const answerA = holdLoad(t);
    const a = t.svc.seekTo(200);
    await flush();
    const answerB = holdLoad(t);
    const b = t.svc.seekTo(300);
    await flush();
    const taken = t.url(1);
    const refuseC = refuseLoad(t);
    const c = t.svc.seekTo(400);
    await flush();
    // B answers, then the stale A, then C (and its resend) is rejected outright.
    answerB();
    await b;
    answerA();
    await a;
    jest.mocked(t.remote.load).mockRejectedValue(new Error('load rejected'));
    refuseC(new Error('load rejected'));
    await expect(c).rejects.toThrow('load rejected');
    await flush();
    t.status({ contentId: taken, customIndex: 1, position: 10 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 310 });
  });

  it('takes a pause on a file the adopted book lacks, at its place, and reloads it on play', async () => {
    const t = setup();
    const old = (path: string) => urls.streamUrl(2, path).replace('CAST', 'OLD');
    t.svc.adoptPlace({ state: 'playing', trackIndex: 1, position: 590, duration: 600, rate: 1 });
    await t.svc.adoptQueue(TRACKS, BOOK, {
      playerState: 'playing',
      rate: 1,
      position: 590,
      book: BOOK,
      contentId: old('A/B/01.mp3'),
    });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, state: 'playing' });
    const absent = { book: BOOK, contentId: old('A/B/absent.mp3'), position: 12 };
    t.status(absent);
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 590, state: 'playing' });
    t.status({ ...absent, playerState: 'paused' });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 590, state: 'paused' });
    await t.svc.play();
    expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 590, autoplay: true });
  });

  it('takes no stop from an error on a file the adopted book lacks while the receiver loads the next', async () => {
    const t = setup();
    const old = (path: string) => urls.streamUrl(2, path).replace('CAST', 'OLD');
    t.svc.adoptPlace({ state: 'playing', trackIndex: 1, position: 590, duration: 600, rate: 1 });
    await t.svc.adoptQueue(TRACKS, BOOK, {
      playerState: 'playing',
      rate: 1,
      position: 590,
      book: BOOK,
      contentId: old('A/B/01.mp3'),
    });
    // The Android SDK's refusal mid-queue: idle on an error, loading the next item.
    t.status({
      book: BOOK,
      contentId: old('A/B/absent.mp3'),
      playerState: 'idle',
      idleReason: 'error',
      loadingItemId: 7,
    });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 590, state: 'playing' });
  });

  it('stands the held stop down for a status on a file the adopted book lacks', async () => {
    const t = setup();
    const old = (path: string) => urls.streamUrl(2, path).replace('CAST', 'OLD');
    t.svc.adoptPlace({ state: 'playing', trackIndex: 1, position: 590, duration: 600, rate: 1 });
    await t.svc.adoptQueue(TRACKS, BOOK, {
      playerState: 'playing',
      rate: 1,
      position: 590,
      book: BOOK,
      contentId: old('A/B/01.mp3'),
    });
    t.status(null);
    // The receiver plays on, into a file the rebuilt book lacks: no stop from elsewhere.
    t.status({
      book: BOOK,
      contentId: old('A/B/absent.mp3'),
      playerState: 'playing',
      position: 3,
    });
    jest.advanceTimersByTime(5_000);
    await flush();
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 590, state: 'playing' });
  });

  it('fences the adopted queue by the item ids it was adopted with', async () => {
    const t = setup();
    t.svc.adoptPlace({ state: 'playing', trackIndex: 1, position: 14, duration: 600, rate: 1 });
    await t.svc.adoptQueue(TRACKS, BOOK, {
      playerState: 'playing',
      rate: 1,
      position: 14,
      book: BOOK,
      customIndex: 1,
      currentItemId: 51,
      queueItemIds: [50, 51, 52],
    });
    let finish = () => {};
    (t.remote.load as jest.Mock).mockImplementationOnce(async (req: CastQueueLoad) => {
      t.remote.loads.push(req);
      await new Promise<void>((r) => (finish = r));
    });
    const skip = t.svc.skipToTrack(2);
    await flush();
    // The adopted queue's last error (item 0, no media) after the skip went out: not its refusal.
    t.status(null);
    t.status({ playerState: 'idle', idleReason: 'error', currentItemId: 0, queueItemIds: [50] });
    jest.mocked(t.remote.readStatus).mockResolvedValue({
      playerState: 'playing',
      currentItemId: 55,
      customIndex: 2,
      position: 0,
      rate: 1,
    });
    finish();
    await skip;
    expect(t.remote.loads).toHaveLength(1);
  });

  it("reads an adopted queue by file once a reload's fresh token is minted and not sent", async () => {
    let release = () => {};
    const prepare: PrepareCast = async (tracks, book, opts) => {
      if (opts?.freshToken) await new Promise<void>((r) => (release = r));
      return { items: buildCastItems(tracks, book, urls, false) };
    };
    const t = setup({ prepare });
    const ids = [1, 2, 0].map((i) => urls.streamUrl(2, `A/B/0${i}.mp3`).replace('CAST', 'OLD'));
    const queue = { book: BOOK, queueItemIds: [50, 51, 52], queueContentIds: ids };
    t.svc.adoptPlace({ state: 'playing', trackIndex: 1, position: 14, duration: 600, rate: 1 });
    await t.svc.adoptQueue(TRACKS, BOOK, {
      ...queue,
      playerState: 'playing',
      rate: 1,
      position: 14,
      customIndex: 0,
      currentItemId: 50,
      contentId: ids[0],
    });
    // The receiver is refused its file: the queue is to load again with a fresh token.
    t.status({
      ...queue,
      playerState: 'idle',
      idleReason: 'error',
      customIndex: 0,
      currentItemId: 50,
      contentId: ids[0],
      position: 14,
    });
    await flush();
    // The session ends while the token is minted: the fresh queue is never sent, and the
    // receiver still plays the adopted one, in its own order.
    const ending = t.svc.refresh({ final: true });
    release();
    await ending;
    await flush();
    expect(t.remote.loads).toHaveLength(0);
    // Once the reload's asked place has lapsed, the receiver's word is the place again.
    t.tick(8_000);
    t.status({
      book: BOOK,
      playerState: 'paused',
      contentId: ids[1],
      customIndex: 1,
      position: 40,
    });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 40 });
  });

  it('an adopted session follows the receiver into the next file despite its older token', async () => {
    const t = setup();
    const at = (i: number) => `https://h/stream?path=A/B/0${i}.mp3&token=OLD`;
    t.svc.adoptPlace({ state: 'playing', trackIndex: 0, position: 595, duration: 600, rate: 1 });
    await t.svc.adoptQueue(TRACKS, BOOK, {
      playerState: 'playing',
      customIndex: 0,
      position: 595,
      rate: 1,
      book: BOOK,
      contentId: at(0),
    });
    t.tick(6000);
    t.status({ customIndex: 1, position: 1, book: BOOK, contentId: at(1) });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 1, state: 'playing' });
  });

  it("finding 6: another person's book on the receiver is not this book's place", async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 600, [], BOOK);
    t.status({ contentId: t.url(0), book: BOOK, position: 600 });
    t.tick(10_000);
    // Bob's phone loads his book (his connection) on the same receiver.
    const bobs = { ...BOOK, connectionId: 'srv.9' };
    t.status({ customIndex: 0, position: 30, rate: 2, book: bobs, contentId: t.url(0) });
    t.progress(31);
    t.status({ customIndex: 0, position: 32, rate: 2, book: bobs, contentId: t.url(0) });
    expect(t.svc.getSnapshot()).toMatchObject({ position: 600, rate: 1, state: 'paused' });
    expect(t.moves).toEqual([]);
    expect(t.rates).toEqual([]);
    // Playing here again puts this book back on the receiver, at its place.
    await t.svc.play();
    expect(t.remote.loads).toHaveLength(2);
    expect(t.remote.loads[1].book).toEqual(BOOK);
  });

  it("another app's media on the same receiver (none of our data) is not this book's place", async () => {
    const t = setup();
    await t.svc.load(TRACKS, 2, 500, [], BOOK); // the book's last file, at 500
    t.status({ contentId: t.url(2), book: BOOK, position: 500 });
    t.tick(10_000);
    // A Home Assistant announcement, a podcast app: its own URL, a one-item queue.
    const theirs = {
      contentId: 'https://cdn.example/news.mp3',
      currentItemId: 7,
      queueItemIds: [7],
    };
    t.status({ ...theirs, position: 30 });
    t.progress(31);
    t.status({ ...theirs, playerState: 'idle', idleReason: 'finished', position: 0 });
    // Never this book's place, never a move, never the book's end.
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 500, state: 'paused' });
    expect(t.moves).toEqual([]);
    // Playing here puts this book back on the receiver, at its place.
    await t.svc.play();
    expect(t.remote.loads.at(-1)).toMatchObject({ book: BOOK, startIndex: 2, startTime: 500 });
  });

  it("a receiver another sender took over: this phone's controls leave their media alone", async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 600, [], BOOK);
    t.status({ contentId: t.url(0), book: BOOK, position: 600 });
    const bobs = { ...BOOK, connectionId: 'srv.9' };
    t.status({ customIndex: 0, position: 30, book: bobs, contentId: t.url(0) });
    expect(t.svc.getSnapshot().state).toBe('paused');
    // A speed change, a pause, a seek, a chapter in another file, a stop (a switch of
    // person, Mark as finished): none of them reaches the receiver.
    await t.svc.setRate(1.8);
    await t.svc.pause();
    await t.svc.seekTo(900);
    await t.svc.skipToTrack(1, 20);
    await t.svc.reset();
    expect(t.remote.setRate).not.toHaveBeenCalled();
    expect(t.remote.pause).not.toHaveBeenCalled();
    expect(t.remote.seek).not.toHaveBeenCalled();
    expect(t.remote.stop).not.toHaveBeenCalled();
    expect(t.remote.loads).toHaveLength(1);
  });

  it('a load that was started earlier but prepared later stands back for the newer one', async () => {
    const fake = fakeRemote();
    const gates: (() => void)[] = [];
    const prepare: PrepareCast = (tracks, book) =>
      new Promise((resolve) => {
        gates.push(() => resolve({ items: buildCastItems(tracks, book, urls, false) }));
      });
    const svc = new CastPlaybackService(fake.remote, prepare);
    const other = { ...BOOK, path: 'C/D' };
    const first = svc.load(TRACKS, 0, 50, [], BOOK); // its cast token is being minted
    const second = svc.load(TRACKS, 1, 20, [], other); // its token was cached
    gates[1]();
    await second;
    gates[0]();
    await first;
    // The receiver keeps the newer book, and that is the book whose statuses count.
    expect(fake.remote.loads.map((l) => l.book)).toEqual([other]);
    fake.status({ contentId: fake.remote.loads[0].items[1].url, book: other, position: 25 });
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 25 });
  });

  it("a queue the receiver rejected because a newer one replaced it is not this load's failure", async () => {
    const t = setup();
    let reject!: (e: unknown) => void;
    (t.remote.load as jest.Mock).mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, r) => {
          reject = r;
        }),
    );
    const first = t.svc.load(TRACKS, 0, 0, [], BOOK);
    await flush();
    await t.svc.skipToTrack(2, 0); // a chapter in another file before the load answered
    reject(new Error('REPLACED'));
    await expect(first).resolves.toBeUndefined();
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0 });
  });

  it('a receiver book named by its legacy connection id is still ours', async () => {
    const { setConnectionAliases } =
      jest.requireActual<typeof import('@/lib/connection-id')>('@/lib/connection-id');
    setConnectionAliases({ srv: 'srv.3' });
    try {
      const t = setup();
      await t.svc.load(TRACKS, 0, 10, [], BOOK);
      t.status({ contentId: t.url(0), book: { ...BOOK, connectionId: 'srv' }, position: 12 });
      expect(t.svc.getSnapshot()).toMatchObject({ position: 12, state: 'playing' });
    } finally {
      setConnectionAliases({});
    }
  });

  it('loads the whole book as a queue at the store place, paused, and reports ready', async () => {
    const t = setup();
    await t.svc.setRate(1.5);
    await t.svc.load(TRACKS, 1, 125, [], BOOK);
    const req = t.remote.loads[0];
    expect(req.items).toHaveLength(3);
    expect(req.startIndex).toBe(1);
    expect(req.startTime).toBe(125);
    expect(req.rate).toBe(1.5);
    expect(req.autoplay).toBe(false); // the store plays it
    expect(req.book).toEqual(BOOK);
    expect(req.items.every((i) => i.url.includes('token=CAST'))).toBe(true);
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'ready', trackIndex: 1, position: 125 });
  });

  it('needs the book (the receiver queue carries it)', async () => {
    const t = setup();
    await expect(t.svc.load(TRACKS, 0, 0)).rejects.toThrow();
  });

  it('maps the receiver item and position back to the track and place', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    t.status({ playerState: 'paused', contentId: t.url(0), position: 0 });
    t.status({ playerState: 'playing', contentId: t.url(2), position: 33 });
    expect(t.svc.getSnapshot()).toMatchObject({
      state: 'playing',
      trackIndex: 2,
      position: 33,
      duration: 600,
    });
    t.tick(1000);
    t.status({ customIndex: 2, position: 34 });
    expect(t.svc.getSnapshot().position).toBe(34);
  });

  it('reports a move nobody here asked for (the TV remote) after the snapshot holds it', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 100, [], BOOK);
    t.tick(10_000); // the load's own move has landed
    t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
    t.tick(1_000);
    let seenAtMove: PlaybackSnapshot | null = null;
    t.svc.onRemoteMove(() => {
      seenAtMove = t.svc.getSnapshot();
    });
    t.status({ playerState: 'playing', contentId: t.url(0), position: 20 }); // scrubbed back
    expect(seenAtMove).toMatchObject({ trackIndex: 0, position: 20 });
  });

  // fe#211: told after its landed place, the store's save, cut or keep could end the
  // listening span at the landed place first, and the move then read as one to nowhere.
  it('tells the store of a move before its listeners take the landed place', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 100, [], BOOK);
    t.tick(10_000);
    t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
    t.tick(1_000);
    const from = t.snaps.length;
    const heard = () => t.snaps.slice(from).map((s) => [s.trackIndex, s.position]);
    let heardWhenMoved: number[][] | null = null;
    t.svc.onRemoteMove(() => {
      heardWhenMoved = heard();
    });
    t.status({ playerState: 'playing', contentId: t.url(1), position: 42 }); // the next chapter
    expect(heardWhenMoved).toEqual([]);
    expect(heard()).toEqual([[1, 42]]);
  });

  it('gives its listeners the landed place even when the move’s handler throws', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 100, [], BOOK);
    t.tick(10_000);
    t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
    t.tick(1_000);
    t.svc.onRemoteMove(() => {
      throw new Error('handler failed');
    });
    expect(() => t.status({ playerState: 'playing', contentId: t.url(0), position: 20 })).toThrow(
      'handler failed',
    );
    expect(t.snaps.at(-1)).toMatchObject({ trackIndex: 0, position: 20 });
  });

  it('does not report its own seeks, natural play or running on into the next file', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 100, [], BOOK);
    t.tick(10_000);
    t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
    t.tick(2_000);
    t.status({ playerState: 'playing', contentId: t.url(0), position: 102 });
    await t.svc.seekTo(400); // ours
    expect(t.remote.seek).toHaveBeenCalledWith(400);
    t.tick(500);
    t.status({ playerState: 'playing', contentId: t.url(0), position: 400 });
    t.tick(1_000);
    t.status({ playerState: 'playing', contentId: t.url(1), position: 0.5 }); // next file
    expect(t.moves).toEqual([]);
  });

  it('drops a progress tick that looks like a move until a status names the file', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 598, [], BOOK);
    t.tick(10_000);
    t.status({ playerState: 'playing', contentId: t.url(0), position: 598 });
    t.tick(3_000);
    t.progress(1); // the next file's first second, before its status
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 598 });
    expect(t.remote.readStatus).toHaveBeenCalled();
    expect(t.moves).toEqual([]);
  });

  it('jumps to another file by reloading the queue from there (keeping play state)', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
    await t.svc.skipToTrack(2, 30);
    const req = t.remote.loads.at(-1)!;
    expect(req).toMatchObject({ startIndex: 2, startTime: 30, autoplay: true });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 30 });
  });

  it('seeks a transcoded file by asking for the stream from there, and adds that offset back', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 1, 200, [], BOOK);
    let req = t.remote.loads[0];
    expect(req.startTime).toBe(0);
    expect(req.items[1].url).toContain('t=200');
    t.status({ playerState: 'playing', contentId: req.items[1].url, position: 10 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 210 });
    await t.svc.seekTo(50);
    expect(t.remote.seek).not.toHaveBeenCalled();
    req = t.remote.loads.at(-1)!;
    expect(req.items[1].url).toContain('t=50');
    t.status({ playerState: 'playing', contentId: req.items[1].url, position: 1 });
    expect(t.svc.getSnapshot().position).toBe(51);
  });

  it('a second seek while a paused book buffers the first stays paused', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    t.status({ playerState: 'paused', contentId: t.url(0), position: 10 });
    await t.svc.seekTo(100);
    t.status({ playerState: 'buffering', contentId: t.url(0), position: 0 });
    expect(t.svc.getSnapshot().state).toBe('loading');
    await t.svc.seekTo(200);
    await t.svc.skipToTrack(1, 30);
    expect(t.remote.loads.map((l) => l.autoplay)).toEqual([false, false, false, false]);
  });

  it("a playing book's seek keeps playing", async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    await t.svc.play();
    t.status({ playerState: 'playing', contentId: t.url(0), position: 10 });
    await t.svc.seekTo(100);
    t.status({ playerState: 'buffering', contentId: t.url(0), position: 0 });
    await t.svc.seekTo(200);
    expect(t.remote.loads.map((l) => l.autoplay)).toEqual([false, true, true]);
  });

  it('ends the book only on the last file, at its end', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 2, 590, [], BOOK);
    t.status({ playerState: 'playing', contentId: t.url(2), position: 595 });
    t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'ended', trackIndex: 2, position: 600 });
  });

  it("a file's end said at 0 is no move back to its start", async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    await t.svc.play();
    t.status({ playerState: 'playing', contentId: t.url(0), position: 590 });
    t.tick(8_000);
    t.status({ customIndex: 0, position: 598 });
    // An idle receiver says 0: reported as a move, the store would save Part 1's start.
    t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(0), position: 0 });
    expect(t.moves).toEqual([]);
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 598 });
    t.status({ playerState: 'playing', contentId: t.url(1), position: 0.5 });
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
    expect(t.moves).toEqual([]);
  });

  it('a seek in a book that played to its end loads the place again paused', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 2, 590, [], BOOK);
    await t.svc.play();
    t.status({ playerState: 'playing', contentId: t.url(2), position: 595 });
    t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
    expect(t.svc.getSnapshot().state).toBe('ended');
    await t.svc.seekTo(100);
    expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 2, autoplay: false });
  });

  describe('finding 6: a stream that ends before the last file does', () => {
    it('is not the end of the book: the queue loads again at the place and plays on', async () => {
      const t = setup({ transcode: true });
      await t.svc.load(TRACKS, 2, 0, [], BOOK);
      t.status({ playerState: 'playing', contentId: t.url(2), position: 298 });
      t.tick(2_000);
      // The server or a proxy closed the stream: the receiver calls it finished, at 0.
      t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
      expect(t.snaps.some((s) => s.state === 'ended')).toBe(false);
      expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 298 });
      const req = t.remote.loads.at(-1)!;
      expect(t.remote.loads).toHaveLength(2);
      expect(req).toMatchObject({ startIndex: 2, autoplay: true });
      expect(req.items[2].url).toContain('t=298');
    });

    it('ends the book when the reloaded stream ends again without getting further', async () => {
      const t = setup({ transcode: true });
      await t.svc.load(TRACKS, 2, 0, [], BOOK);
      t.status({ playerState: 'playing', contentId: t.url(2), position: 300 });
      t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
      t.status({ playerState: 'playing', contentId: t.url(2), position: 1 });
      t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'ended', position: 600 });
      expect(t.remote.loads).toHaveLength(2);
    });

    it('seen long ago (a suspended iPhone): back paused at that place, never played from it', async () => {
      const t = setup({ transcode: true });
      await t.svc.load(TRACKS, 2, 0, [], BOOK);
      t.status({ playerState: 'playing', contentId: t.url(2), position: 120 });
      t.tick(60_000);
      t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 2 });
      expect(t.remote.loads).toHaveLength(1);
      await t.svc.play();
      expect(t.remote.loads).toHaveLength(2);
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 2, autoplay: true });
    });

    it('seen playing long enough ago to have reached the end unseen: the book ended', async () => {
      const t = setup();
      await t.svc.load(TRACKS, 2, 0, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'playing', contentId: t.url(2), position: 300 });
      // An iPhone suspended with the TV playing on: the next word is the book's end, at 0.
      t.tick(400_000);
      t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'ended', trackIndex: 2, position: 600 });
      expect(t.remote.loads).toHaveLength(1);
    });
  });

  describe('a cast token the server ended (its per-person cap, fe#158)', () => {
    /** A prepare whose URLs carry the token it was given: `CAST0` cached, then one more per
     * fresh mint. `hold`: each mint waits for `release()`. */
    function minting({ hold = false } = {}) {
      let minted = 0;
      let unhold: () => void = () => {};
      let drop: () => void = () => {};
      const asks: (boolean | undefined)[] = [];
      const prepare: PrepareCast = async (tracks, book, opts) => {
        asks.push(opts?.freshToken);
        if (opts?.freshToken) {
          minted++;
          if (hold) {
            await new Promise<void>((resolve, reject) => {
              unhold = resolve;
              drop = () => reject(new Error('aborted'));
            });
          }
        }
        const token = `CAST${minted}`;
        return {
          items: buildCastItems(
            tracks,
            book,
            {
              streamUrl: (_l: number, path: string) =>
                `https://h/stream?path=${path}&token=${token}`,
              coverUrl: () => `https://h/cover?token=${token}`,
            },
            false,
          ),
        };
      };
      return { prepare, asks, release: () => unhold(), drop: () => drop() };
    }

    /** A prepare whose mint fails (the server unreachable): the cached token's URLs only. */
    const failingMint: PrepareCast = async (tracks, book, opts) => {
      if (opts?.freshToken) throw new Error('offline');
      return { items: buildCastItems(tracks, book, urls, false) };
    };

    it('a load the receiver refuses is sent again with a newly minted token', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
      await t.svc.load(TRACKS, 1, 30, [], BOOK);
      expect(m.asks).toEqual([undefined, true]);
      expect(t.remote.load).toHaveBeenCalledTimes(2);
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 30 });
      expect(t.url(0)).toContain('token=CAST1');
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'ready', trackIndex: 1, position: 30 });
    });

    it('a load refused again with the new token fails', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      (t.remote.load as jest.Mock).mockRejectedValue(new Error('LOAD_FAILED'));
      await expect(t.svc.load(TRACKS, 0, 0, [], BOOK)).rejects.toThrow('LOAD_FAILED');
      expect(m.asks).toEqual([undefined, true]);
    });

    // A first load the receiver refuses, whose status reads get no answer.
    const refusedUnanswered = () => {
      const t = setup();
      jest.mocked(t.remote.load).mockImplementation(async () => {
        t.status({ playerState: 'idle', idleReason: 'error' });
      });
      jest.mocked(t.remote.readStatus).mockRejectedValue(new Error('unanswered'));
      return t;
    };

    it('keeps the route after a refused first load when its status read fails', async () => {
      const t = refusedUnanswered();
      await expect(t.svc.load(TRACKS, 0, 30, [], BOOK)).resolves.toBeUndefined();
      expect(t.remote.pause).not.toHaveBeenCalled();
      t.status({ customIndex: 1, position: 4 });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
    });

    // fe#537: the play after such a load (the handover's, the listener playing locally) is
    // rejected, its read unanswered too: shown on its way for the store's Retry, never Play.
    it('a play after a refused first load with no answer to either read goes loading', async () => {
      const t = refusedUnanswered();
      await t.svc.load(TRACKS, 0, 30, [], BOOK);
      jest.mocked(t.remote.play).mockRejectedValueOnce(new Error('No media session'));
      const before = t.snaps.length;
      await expect(t.svc.play()).resolves.toBeUndefined();
      expect(t.snaps.slice(before).map((s) => s.state)).toEqual(['playing', 'loading']);
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'loading', trackIndex: 0, position: 30 });
      expect(t.remote.stop).not.toHaveBeenCalled();
    });

    it('a pause asked while that play reads the receiver keeps the book paused', async () => {
      const t = refusedUnanswered();
      await t.svc.load(TRACKS, 0, 30, [], BOOK);
      jest.mocked(t.remote.play).mockRejectedValueOnce(new Error('No media session'));
      let unanswer: () => void = () => {};
      jest
        .mocked(t.remote.readStatus)
        .mockImplementationOnce(
          () => new Promise((_r, reject) => (unanswer = () => reject(new Error('unanswered')))),
        );
      const playing = t.svc.play();
      await flush();
      await t.svc.pause();
      unanswer();
      await playing;
      expect(t.snaps.some((s) => s.state === 'loading')).toBe(false);
      expect(t.svc.getSnapshot().state).not.toBe('loading');
    });

    it('a load refused to the end as the session ends tells no failure of the book', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      (t.remote.load as jest.Mock).mockImplementation(async (req: CastQueueLoad) => {
        t.remote.loads.push(req);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: req.items[0].url });
      });
      // The refusal's read is out as the listener stops casting.
      let answer: (s: CastMediaStatus | null) => void = () => {};
      (t.remote.readStatus as jest.Mock).mockImplementationOnce(
        () => new Promise<CastMediaStatus | null>((r) => (answer = r)),
      );
      const loading = t.svc.load(TRACKS, 0, 30, [], BOOK);
      await flush();
      expect(m.asks).toEqual([undefined, true]);
      const final = t.svc.refresh({ final: true });
      answer(null);
      await final;
      await expect(loading).resolves.toBeUndefined();
    });

    it('a pause the receiver rejected on its error is sent again when it autoplays a later file', async () => {
      const t = setup({ prepare: failingMint });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
      // Refused Part 1's next bytes: the receiver rejects the listener's pause, then says the error.
      jest.mocked(t.remote.pause).mockRejectedValueOnce(new Error('INVALID_REQUEST'));
      await expect(t.svc.pause()).rejects.toThrow('INVALID_REQUEST');
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 100 });
      await flush();
      t.tick(10_000);
      // Its queue goes on to Part 2 by itself, playing.
      t.status({ playerState: 'playing', contentId: t.url(1), position: 0.5 });
      expect(t.remote.pause).toHaveBeenCalledTimes(2);
      t.status({ playerState: 'paused', contentId: t.url(1), position: 0.6 });
      expect(t.svc.getSnapshot().state).toBe('paused');
      // Owed once: the listener's next play plays.
      await t.svc.play();
      t.status({ playerState: 'playing', contentId: t.url(1), position: 0.7 });
      expect(t.remote.pause).toHaveBeenCalledTimes(2);
      expect(t.svc.getSnapshot().state).toBe('playing');
    });

    it('a first play rejected as the receiver drops its media reloads playing with a new token', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 20, [], BOOK);
      // The evicted token's queue: the receiver rejects the play, and its status read meets the
      // receiver's pushed "no media" on the way.
      jest.mocked(t.remote.play).mockRejectedValueOnce(new Error('No media selected'));
      jest.mocked(t.remote.readStatus).mockImplementationOnce(async () => {
        t.status(null);
        return null;
      });
      await t.svc.play();
      await flush();
      expect(m.asks).toEqual([undefined, true]);
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 20, autoplay: true });
      expect(t.svc.getSnapshot().state).toBe('playing');
    });

    it("a Retry of a book the receiver played keeps a later error the listener's to retry", async () => {
      const t = setup({ prepare: failingMint });
      const unplayable = jest.fn();
      t.svc.onUnplayable(unplayable);
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
      // The store's Retry loads the same book again; its next file is refused, no token to mint.
      await t.svc.load(TRACKS, 0, 100, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 100 });
      await flush();
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'error', position: 100 });
      expect(unplayable).not.toHaveBeenCalled();
    });

    it('a receiver error mid-book reloads there with a new token and plays on', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'playing', contentId: t.url(0), position: 1 });
      t.tick(1_000);
      t.status({ playerState: 'playing', contentId: t.url(1), position: 42 });
      // The next request for the file is refused: the receiver stops on an error, at 0.
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
      await flush();
      expect(t.snaps.some((s) => s.state === 'error')).toBe(false);
      expect(m.asks).toEqual([undefined, true]);
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 42, autoplay: true });
      expect(t.url(1)).toContain('token=CAST1');
      // Still playing while it reloads: a `loading` would trip the store's 3 s stall watchdog.
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1, position: 42 });
    });

    // fe#483: the receiver between items, idle loading the next (Android) or `loading` (iOS, and
    // Android since), on another file than one asked for: on its way there, never the place.
    it.each(['idle', 'loading'] as const)(
      'between items (%s) on another file than the one asked for is no place',
      async (between) => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), currentItemId: 1, position: 100 });
        await t.svc.skipToTrack(2, 20);
        t.status({
          playerState: between,
          contentId: t.url(1),
          currentItemId: 5,
          loadingItemId: 6,
          position: 0,
        });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 20 });
      },
    );

    it("a reasonless Android idle between items does not repeat the TV's earlier stop", async () => {
      const t = setup();
      const rx = android(t);
      await t.svc.load(TRACKS, 0, 20, [], BOOK);
      await t.svc.play();
      await rx.land(20);
      rx.send({ state: 'IDLE', reason: 'CANCELLED', item: 1, time: 20 });
      expect(t.svc.getSnapshot().state).toBe('paused');
      await t.svc.play();
      await rx.land(598);
      rx.send({ state: 'IDLE', item: 4, loading: 5, time: 600 });
      expect(t.svc.getSnapshot().state).toBe('playing');
      rx.send({ state: 'IDLE', reason: 'CANCELLED', item: 5, time: 0 });
      expect(t.svc.getSnapshot().state).toBe('paused');
    });

    it("a file boundary refused on Android plays on: an earlier stop's idle reason is no word on it", async () => {
      // The Android SDK reads an idle reason only from an IDLE status and keeps it on every
      // status after. The book was stopped from the TV once (`CANCELLED`), cast again, and plays:
      // at Part 1's end the receiver's extended LOADING of Part 2 (no state, through the bridge)
      // still carries that `cancelled`, then Part 2 is refused.
      const m = minting();
      const t = setup({ prepare: m.prepare });
      const android = (s: SdkStatus) => t.status(fromSdkStatus(s));
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.play();
      android({
        playerState: 'playing',
        idleReason: 'cancelled',
        mediaInfo: { contentId: t.url(0) },
        streamPosition: 590,
      });
      t.tick(9_500);
      t.progress();
      android({
        playerState: null,
        idleReason: 'cancelled',
        mediaInfo: { contentId: t.url(1) },
        streamPosition: 0,
        loadingItemId: 5,
      });
      android({
        playerState: 'idle',
        idleReason: 'error',
        mediaInfo: { contentId: t.url(1) },
        streamPosition: 0,
      });
      await flush();
      expect(m.asks).toEqual([undefined, true]);
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 0, autoplay: true });
      // The reload's own LOADING still carries the refusal's `error`: no refusal of the reload.
      android({
        playerState: null,
        idleReason: 'error',
        mediaInfo: { contentId: t.url(1) },
        streamPosition: 0,
      });
      android({
        playerState: 'buffering',
        idleReason: 'error',
        mediaInfo: { contentId: t.url(1) },
        streamPosition: 0,
      });
      android({
        playerState: 'playing',
        idleReason: 'error',
        mediaInfo: { contentId: t.url(1) },
        streamPosition: 0.5,
      });
      await flush();
      expect(t.remote.loads).toHaveLength(2);
      expect(t.remote.stop).not.toHaveBeenCalled();
      expect(t.remote.pause).not.toHaveBeenCalled();
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
    });

    it('a play asked while a refused load was out reloads the place it stopped on, not a bare play', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      const first = holdLoad(t);
      const loading = t.svc.load(TRACKS, 1, 0, [], BOOK);
      await flush();
      void t.svc.play();
      // Each queue is refused Part 2, plays Part 3 a moment and is stopped there (the TV remote).
      const refuseAndStop = () => {
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1) });
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0.2 });
        t.status({
          playerState: 'idle',
          idleReason: 'cancelled',
          contentId: t.url(2),
          position: 0,
        });
      };
      refuseAndStop();
      const second = holdLoad(t);
      first();
      await flush();
      expect(t.url(0)).toContain('token=CAST1');
      refuseAndStop();
      second();
      await loading;
      await flush();
      expect(t.remote.play).not.toHaveBeenCalled();
      expect(t.remote.loads).toHaveLength(3);
      expect(t.remote.loads.at(-1)).toMatchObject({
        startIndex: 2,
        startTime: 0.2,
        autoplay: true,
      });
    });

    it('a refused load whose receiver was stopped sends no reload over a newer queue sent since', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      const first = holdLoad(t);
      const loading = t.svc.load(TRACKS, 1, 0, [], BOOK);
      await flush();
      void t.svc.play();
      const refuseAndStop = () => {
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1) });
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0.2 });
        t.status({
          playerState: 'idle',
          idleReason: 'cancelled',
          contentId: t.url(2),
          position: 0,
        });
      };
      refuseAndStop();
      const second = holdLoad(t);
      first();
      await flush();
      refuseAndStop();
      // The refusal's read is slow; a skip goes out meanwhile, and its answer is slow too.
      let readDone: () => void = () => {};
      jest.mocked(t.remote.readStatus).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            readDone = () => resolve(null);
          }),
      );
      second();
      await flush();
      const skip = holdLoad(t);
      const skipping = t.svc.skipToTrack(0, 5);
      await flush();
      readDone();
      await loading;
      await flush();
      expect(t.remote.loads).toHaveLength(3);
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 5, autoplay: true });
      // Nor a play over that skip still on its way: it goes out playing.
      expect(t.remote.play).not.toHaveBeenCalled();
      skip();
      await skipping;
    });

    it('a load answered before the receiver tried its file: the file it skips on to is no place, and it plays on once reloaded', async () => {
      // Android answers a queue load at once. Resume at Part 2 0:20 with an ended token: the
      // receiver is refused Part 2, says it is idle on Part 3 between items, then the error.
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 1, 20, [], BOOK);
      await t.svc.play();
      expect(t.remote.play).toHaveBeenCalledTimes(1);
      const from = t.snaps.length;
      // The receiver's first tick, at 0 on its way to the asked place.
      t.progress(0);
      expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 20 });
      t.status({ playerState: 'idle', contentId: t.url(1), position: 0 });
      t.status({ playerState: 'idle', contentId: t.url(2), position: 0 });
      // The store faults an engine that reports a later file before the asked one played.
      expect(t.snaps.slice(from).some((s) => s.trackIndex !== 1)).toBe(false);
      expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 20 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
      await flush();
      expect(m.asks).toEqual([undefined, true]);
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 20, autoplay: true });
      expect(t.url(1)).toContain('token=CAST1');
      t.status({ playerState: 'playing', contentId: t.url(1), position: 20 });
      expect(t.remote.pause).not.toHaveBeenCalled();
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1, position: 20 });
      expect(t.snaps.slice(from).some((s) => s.trackIndex !== 1 || s.state === 'error')).toBe(
        false,
      );
    });

    it('a file the receiver stalled on, refused, then skipped past: the reload goes back to it', async () => {
      // Landed paused on Part 1; the play needs bytes the ended token is refused for. The
      // receiver buffers there (it retries for half a minute), then skips through the later
      // files it is refused too and says the error on the last.
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'paused', contentId: t.url(0), position: 0 });
      t.tick(25_000);
      await t.svc.play();
      t.status({ playerState: 'buffering', contentId: t.url(0), position: 0 });
      t.tick(33_000);
      t.progress(0);
      const from = t.snaps.length;
      t.status({ playerState: 'idle', contentId: t.url(1), position: 0 });
      t.status({ playerState: 'playing', contentId: t.url(1), position: 0 });
      t.tick(1_000);
      t.progress(1);
      t.status({ playerState: 'idle', contentId: t.url(2), position: 0 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
      await flush();
      expect(m.asks).toEqual([undefined, true]);
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 0, autoplay: true });
      expect(t.snaps.slice(from).some((s) => s.trackIndex !== 0)).toBe(false);
    });

    it('a later file while the receiver buffers that no error follows is a move, followed', async () => {
      // The TV remote's next while the file buffers: no error comes, and the next status there
      // after the window is the book's place.
      const t = setup();
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'paused', contentId: t.url(0), position: 30 });
      t.tick(20_000);
      await t.svc.play();
      t.status({ playerState: 'buffering', contentId: t.url(0), position: 30 });
      t.tick(2_000);
      t.status({ playerState: 'playing', contentId: t.url(1), position: 0 });
      t.tick(9_000);
      t.status({ playerState: 'playing', contentId: t.url(1), position: 9 });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1, position: 9 });
      expect(t.moves.at(-1)).toEqual([1, 9]);
    });

    it('a later file held after a stall with no status since: the first tick after the window reads the status', async () => {
      // The receiver sends no status while it simply plays: a tick of the later file near the
      // stalled place would otherwise read as the stalled file going on.
      const t = setup();
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'paused', contentId: t.url(0), position: 8 });
      t.tick(20_000);
      await t.svc.play();
      t.status({ playerState: 'buffering', contentId: t.url(0), position: 8 });
      t.tick(2_000);
      t.status({ playerState: 'playing', contentId: t.url(1), position: 0 });
      t.tick(9_000);
      (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
        playerState: 'playing',
        contentId: t.url(1),
        position: 9,
        rate: 1,
      });
      t.progress(9);
      await flush();
      expect(t.remote.readStatus).toHaveBeenCalled();
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1, position: 9 });
    });

    it('a seek while a later file is held after a stall reloads the file the book is on', async () => {
      const t = setup();
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'paused', contentId: t.url(0), position: 30 });
      t.tick(20_000);
      await t.svc.play();
      t.status({ playerState: 'buffering', contentId: t.url(0), position: 30 });
      t.tick(2_000);
      t.status({ playerState: 'playing', contentId: t.url(1), position: 0 });
      await t.svc.seekTo(60);
      expect(t.remote.seek).not.toHaveBeenCalled();
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 60 });
    });

    it('a queue sent after a stall ends it: a run-on from the reloaded file is followed', async () => {
      const t = setup();
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'paused', contentId: t.url(0), position: 30 });
      t.tick(20_000);
      await t.svc.play();
      t.status({ playerState: 'buffering', contentId: t.url(0), position: 30 });
      t.tick(2_000);
      // The same file asked again from this phone (a jump to it), landed while in flight.
      const answer = holdLoad(t);
      const skip = t.svc.skipToTrack(0, 50);
      t.status({ playerState: 'playing', contentId: t.url(0), position: 50 });
      answer();
      await skip;
      t.tick(3_000);
      t.status({ playerState: 'playing', contentId: t.url(1), position: 1 });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1, position: 1 });
    });

    it('a later file long after the receiver began to buffer is a move, followed at once', async () => {
      // No receiver retries that long: the stall is no word on where the book is.
      const t = setup();
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'paused', contentId: t.url(0), position: 30 });
      t.tick(20_000);
      await t.svc.play();
      t.status({ playerState: 'buffering', contentId: t.url(0), position: 30 });
      t.tick(70_000);
      t.status({ playerState: 'playing', contentId: t.url(1), position: 4 });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1, position: 4 });
    });

    it('an idle status before the error is no place: the reload starts where it was playing', async () => {
      // Played from its buffer, then the receiver retried the ended token, went idle at 0 and
      // said the error.
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 2, 0, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'playing', contentId: t.url(2), position: 1 });
      t.tick(5_000);
      t.status({ customIndex: 2, position: 6 });
      t.status({ playerState: 'idle', contentId: t.url(2), position: 0 });
      expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 6 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
      await flush();
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 2, startTime: 6, autoplay: true });
    });

    it('a paused receiver reloaded after an error stays paused', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'paused', contentId: t.url(0), position: 10 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      expect(t.remote.loads.at(-1)).toMatchObject({
        startIndex: 0,
        startTime: 10,
        autoplay: false,
      });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', position: 10 });
    });

    it('a paused book whose seek is refused reloads paused, though the receiver was buffering', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'playing', contentId: t.url(0), position: 10 });
      await t.svc.pause();
      t.status({ playerState: 'paused', contentId: t.url(0), position: 10 });
      await t.svc.seekTo(300);
      // The receiver buffers the seek, and its request is refused with the ended token.
      t.status({ playerState: 'buffering', contentId: t.url(0), position: 300 });
      expect(t.svc.getSnapshot().state).toBe('loading');
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      expect(m.asks).toEqual([undefined, true]);
      expect(t.remote.loads.at(-1)).toMatchObject({
        startIndex: 0,
        startTime: 300,
        autoplay: false,
      });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', position: 300 });
    });

    it('a playing book refused while it buffers plays on', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'buffering', contentId: t.url(0), position: 10 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 10, autoplay: true });
    });

    it('an adopted session reloads in the play state it was taken over in', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      const status: CastMediaStatus = {
        playerState: 'paused',
        customIndex: 0,
        position: 20,
        rate: 1,
        book: BOOK,
        contentId: 'https://h/stream?path=A/B/00.mp3&token=CAST0',
      };
      t.svc.adoptPlace({ state: 'paused', trackIndex: 0, position: 20, duration: 600, rate: 1 });
      await t.svc.adoptQueue(TRACKS, BOOK, status);
      t.status({ ...status, playerState: 'buffering', position: 200 });
      t.status({ ...status, playerState: 'idle', idleReason: 'error', position: 0 });
      await flush();
      expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 200, autoplay: false });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', position: 200 });
    });

    it('a pause from this phone while a playing session is taken over stands', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      const status: CastMediaStatus = {
        playerState: 'playing',
        customIndex: 0,
        position: 20,
        rate: 1,
        book: BOOK,
        contentId: 'https://h/stream?path=A/B/00.mp3&token=CAST0',
      };
      t.svc.adoptPlace({ state: 'playing', trackIndex: 0, position: 20, duration: 600, rate: 1 });
      // Paused after the receiver's status was read, before its queue was rebuilt.
      await t.svc.pause();
      await t.svc.adoptQueue(TRACKS, BOOK, status);
      t.status({ ...status, playerState: 'buffering', position: 30 });
      t.status({ ...status, playerState: 'idle', idleReason: 'error', position: 0 });
      await flush();
      expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 30, autoplay: false });
    });

    it('a play from the TV remote after this phone paused reloads playing', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'playing', contentId: t.url(0), position: 10 });
      await t.svc.pause();
      t.status({ playerState: 'paused', contentId: t.url(0), position: 10 });
      // The remote plays it, then a seek of the receiver's own is refused while it buffers.
      t.status({ playerState: 'playing', contentId: t.url(0), position: 20 });
      t.status({ playerState: 'buffering', contentId: t.url(0), position: 200 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 200, autoplay: true });
    });

    it('a pause from the TV remote after this phone played reloads paused', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'playing', contentId: t.url(0), position: 10 });
      t.status({ playerState: 'paused', contentId: t.url(0), position: 20 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 20, autoplay: false });
      expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', position: 20 });
    });

    it('a session taken over after a reset reloads in its own play state', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.play();
      await t.svc.reset();
      const status: CastMediaStatus = {
        playerState: 'paused',
        customIndex: 0,
        position: 20,
        rate: 1,
        book: BOOK,
        contentId: 'https://h/stream?path=A/B/00.mp3&token=CAST0',
      };
      t.svc.adoptPlace({ state: 'paused', trackIndex: 0, position: 20, duration: 600, rate: 1 });
      await t.svc.adoptQueue(TRACKS, BOOK, status);
      t.status({ ...status, playerState: 'buffering', position: 200 });
      t.status({ ...status, playerState: 'idle', idleReason: 'error', position: 0 });
      await flush();
      expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 200, autoplay: false });
    });

    it("a reset's own stop is no word on the session taken over next", async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.reset();
      // The receiver reports the stop the reset sent, with nothing of ours loaded.
      t.status({ playerState: 'idle', idleReason: 'cancelled', position: NaN });
      const status: CastMediaStatus = {
        playerState: 'playing',
        customIndex: 0,
        position: 20,
        rate: 1,
        book: BOOK,
        contentId: 'https://h/stream?path=A/B/00.mp3&token=CAST0',
      };
      t.svc.adoptPlace({ state: 'playing', trackIndex: 0, position: 20, duration: 600, rate: 1 });
      await t.svc.adoptQueue(TRACKS, BOOK, status);
      t.status({ ...status, playerState: 'buffering', position: 200 });
      t.status({ ...status, playerState: 'idle', idleReason: 'error', position: 0 });
      await flush();
      expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 200, autoplay: true });
    });

    it('a paused status while our play reload loads leaves the play standing', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'paused', contentId: t.url(0), position: 10 });
      t.status({ playerState: 'idle', idleReason: 'cancelled', position: NaN });
      const loaded = holdLoad(t);
      const playing = t.svc.play();
      await flush();
      // The receiver still reports the queue it replaces, paused, before it takes ours.
      t.status({ playerState: 'paused', contentId: t.url(0), position: 10 });
      loaded();
      await playing;
      t.status({ playerState: 'buffering', contentId: t.url(0), position: 10 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 10, autoplay: true });
    });

    it('a second error soon after is the error: no token minted on every try', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      t.tick(REMINT_EVERY_MS - 1);
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      expect(t.svc.getSnapshot().state).toBe('error');
      expect(m.asks).toEqual([undefined, true]);
      expect(t.remote.loads).toHaveLength(2);
    });

    it('a second move refused while the token is minted is sent again too, after the first', async () => {
      let minted: () => void = () => {};
      const asks: (boolean | undefined)[] = [];
      const t = setup({
        prepare: async (tracks, book, opts) => {
          asks.push(opts?.freshToken);
          if (opts?.freshToken) await new Promise<void>((resolve) => (minted = resolve));
          return { items: buildCastItems(tracks, book, urls, false) };
        },
      });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      (t.remote.load as jest.Mock)
        .mockRejectedValueOnce(new Error('LOAD_FAILED'))
        .mockRejectedValueOnce(new Error('LOAD_FAILED'));
      const first = t.svc.skipToTrack(1, 10);
      await flush();
      const second = t.svc.skipToTrack(0, 20);
      await flush();
      minted();
      await Promise.all([first, second]);
      expect(asks).toEqual([undefined, true]);
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 20 });
      expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 20 });
    });

    it('another book refused while a mint is on its way asks for its own', async () => {
      let minted: () => void = () => {};
      const asks: [string, boolean | undefined][] = [];
      const t = setup({
        prepare: async (tracks, book, opts) => {
          asks.push([book.path, opts?.freshToken]);
          if (opts?.freshToken && book.path === BOOK.path) {
            await new Promise<void>((resolve) => (minted = resolve));
          }
          return { items: buildCastItems(tracks, book, urls, false) };
        },
      });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      (t.remote.load as jest.Mock)
        .mockRejectedValueOnce(new Error('LOAD_FAILED'))
        .mockRejectedValueOnce(new Error('LOAD_FAILED'));
      const move = t.svc.skipToTrack(1, 10);
      await flush();
      // The other book's own load is refused while the first book's mint is still out.
      await t.svc.load(TRACKS, 0, 0, [], { ...BOOK, path: 'A/C' });
      expect(asks.slice(-2)).toEqual([
        ['A/C', undefined],
        ['A/C', true],
      ]);
      expect(t.remote.loads.at(-1)).toMatchObject({ book: { path: 'A/C' } });
      // The first book's mint lands on a receiver that is the other book's now: not sent.
      const sent = t.remote.loads.length;
      minted();
      await expect(move).rejects.toThrow('LOAD_FAILED');
      expect(t.remote.loads).toHaveLength(sent);
    });

    it('an error already shown is not reloaded when the receiver says it again later', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      expect(t.svc.getSnapshot().state).toBe('error');
      // A minute on the app comes back and reads the receiver's status: still the error.
      t.tick(REMINT_EVERY_MS);
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      expect(t.svc.getSnapshot().state).toBe('error');
      expect(m.asks).toEqual([undefined, true]);
      expect(t.remote.loads).toHaveLength(2);
    });

    it('an error of a queue sent since the one shown is a new one: its mint, once due, is made', async () => {
      let offline = true;
      const m = minting();
      const t = setup({
        prepare: (tracks, book, opts) =>
          opts?.freshToken && offline
            ? failingMint(tracks, book, opts)
            : m.prepare(tracks, book, opts),
      });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      await t.svc.play();
      t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
      // The token ended while the phone could not mint another: the error shows.
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      expect(t.svc.getSnapshot().state).toBe('error');
      offline = false;
      t.tick(REMINT_EVERY_MS);
      // A play loads the book again; the receiver answers, then is refused the file (Android
      // answers before it tried). The snapshot still reads `error` from the last queue.
      await t.svc.play();
      expect(t.remote.loads).toHaveLength(2);
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      expect(m.asks).toEqual([undefined, true]);
      expect(t.remote.loads).toHaveLength(3);
      expect(t.url(0)).toContain('token=CAST1');
      expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 5, autoplay: true });
    });

    // T3-FE-A3: the Default Media Receiver skips a file it is refused and tries the next, so
    // its error names the last file it tried, not the one the phone means it to play.
    describe('a receiver that skips the files it is refused', () => {
      it('a file that ended reloads the next one from its start, not the file the error names', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 590 });
        t.tick(10_000);
        t.status({ customIndex: 0, position: 600 });
        // Part 1 ends; Part 2 and Part 3 are both refused with the ended token.
        t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(0), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 1,
          startTime: 0,
          autoplay: true,
        });
        expect(t.url(1)).toContain('token=CAST1');
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1, position: 0 });
        expect(t.snaps.some((s) => s.state === 'error')).toBe(false);
      });

      it('reloads the next file when the error is the first word after the one it played', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 595 });
        t.tick(5_000);
        t.status({ customIndex: 0, position: 600 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 1,
          startTime: 0,
          autoplay: true,
        });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0 });
      });

      it('a phone that was not watching (suspended) reloads at the file the error names', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 10 });
        t.tick(20 * 60_000); // the receiver played on, unseen
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 2, autoplay: true });
      });

      it('a seek it is refused reloads at the asked place, though the error names a later file', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 10 });
        await t.svc.seekTo(300);
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 0 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 300,
          autoplay: true,
        });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 300 });
      });

      it('a file jump refused after its load answered reloads at the asked place', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 10 });
        await t.svc.skipToTrack(0, 31);
        // Part 1 and 2 refused; it plays Part 3 from its own cache, then says the error.
        t.status({ playerState: 'playing', contentId: t.url(2), position: 1 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 31,
          autoplay: true,
        });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 31 });
      });

      it('a file jump refused while its load is in flight mints once and is sent again there', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        // An earlier refusal minted CAST1, which the receiver then played with.
        t.status({ playerState: 'playing', contentId: t.url(2), position: 5 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 6 });
        expect(m.asks).toEqual([undefined, true]);
        // Within the minute the server ends CAST1 too, and the listener picks Part 1.
        t.tick(20_000);
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(0, 0);
        await flush();
        const from = t.snaps.length;
        const refused = t.url(2);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'playing', contentId: refused, position: 9 });
        answer();
        await jump;
        expect(m.asks).toEqual([undefined, true, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 0,
          autoplay: true,
        });
        expect(t.url(0)).toContain('token=CAST2');
        // Never Part 3 or the error on the phone while the receiver was sent Part 1.
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 0 });
        const since = t.snaps.slice(from);
        expect(since.length).toBeGreaterThan(0);
        expect(since.some((s) => s.trackIndex === 2 || s.state === 'error')).toBe(false);
      });

      it('a file jump back the receiver skips past, no error of it heard, mints and is sent again there', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        // The receiver has played Part 3 a while (it has the file cached) when the listener
        // picks Part 1, after the server ended its token.
        t.status({ playerState: 'playing', contentId: t.url(2), position: 5 });
        t.tick(40_000);
        t.status({ customIndex: 2, position: 45 });
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(0, 0);
        await flush();
        const from = t.snaps.length;
        // Refused Part 1 and Part 2, it says idle with no error the phone can tie to this queue,
        // then plays Part 3 from its cache, before it answers the load.
        t.status({ playerState: 'idle', idleReason: null, contentId: t.url(1), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        answer();
        await jump;
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 0,
          autoplay: true,
        });
        expect(t.url(0)).toContain('token=CAST1');
        // Part 3 is never the book's place (nor saved so) while the receiver was sent Part 1.
        expect(t.snaps.slice(from).some((s) => s.trackIndex === 2)).toBe(false);
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 0 });
      });

      it('a file jump the receiver skips past after its load answered is sent again there', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 5 });
        t.tick(40_000);
        await t.svc.skipToTrack(0, 0);
        const from = t.snaps.length;
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 0,
          autoplay: true,
        });
        expect(t.snaps.slice(from).some((s) => s.trackIndex === 2)).toBe(false);
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 0 });
      });

      it('a paused book whose file jump the receiver skips past is sent again paused', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 5 });
        // Paused from the TV remote.
        t.status({ playerState: 'paused', contentId: t.url(2), position: 33 });
        t.tick(20_000);
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(1, 0);
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, autoplay: false });
        // Refused Part 2, the receiver plays Part 3 (its items play on by themselves).
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        answer();
        await jump;
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 1,
          startTime: 0,
          autoplay: false,
        });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0 });
      });

      it('a token that played while its own load was in flight is a good one: the next refusal mints', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        // Part 3 is refused to the end (the receiver had nothing later to go on to): a new
        // token, CAST1, which the receiver plays Part 3 with before it answers that load.
        (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
        const resent = holdLoad(t);
        const forward = t.svc.skipToTrack(2, 0);
        await flush();
        expect(t.url(2)).toContain('token=CAST1');
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        resent();
        await forward;
        expect(m.asks).toEqual([undefined, true]);
        // 20 s on, the server ends CAST1 too, and the listener picks Part 1.
        t.tick(20_000);
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(0, 0);
        await flush();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        answer();
        await jump;
        expect(m.asks).toEqual([undefined, true, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 0 });
        expect(t.url(0)).toContain('token=CAST2');
      });

      it('a book load refused after it answered is sent again at its place, playing once asked', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        // Resume chapter 3 at 0:20: the receiver takes the queue and answers at once.
        await t.svc.load(TRACKS, 2, 20, [], BOOK);
        // Refused Part 3 (and Part 4): the error comes before the store's play.
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        // The store plays the loaded book while the new token is minted.
        await t.svc.play();
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 2,
          startTime: 20,
          autoplay: true,
        });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 20 });
        expect(t.svc.getSnapshot().state).not.toBe('paused');
      });

      it('a play while a refused load is sent again paused plays it once it is taken', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 20, [], BOOK);
        const answer = holdLoad(t);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 2,
          startTime: 20,
          autoplay: false,
        });
        // Not sent to the receiver's old media, which the load replaces: it would be lost.
        await t.svc.play();
        expect(t.remote.play).not.toHaveBeenCalled();
        answer();
        await flush();
        expect(t.remote.play).toHaveBeenCalledTimes(1);
        expect(t.svc.getSnapshot().state).not.toBe('paused');
      });

      it('a file jump back is no refusal for the replaced media playing on where it was', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 5 });
        t.tick(40_000);
        t.status({ customIndex: 2, position: 45 });
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(0, 0);
        await flush();
        // A status of Part 3 still playing on, sent before the receiver took the new queue.
        t.status({ playerState: 'playing', contentId: t.url(2), position: 46 });
        answer();
        await jump;
        expect(m.asks).toEqual([undefined]);
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 0 });
      });

      it('a reload after a mint is no refusal for the old queue skipping on', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        await t.svc.skipToTrack(1, 0);
        t.status({ playerState: 'playing', contentId: t.url(1), position: 5 });
        t.tick(20_000);
        const old2 = t.url(2);
        const answer = holdLoad(t);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        await flush();
        expect(t.url(1)).toContain('token=CAST1');
        // The old queue (the token before the mint) goes on to Part 3 meanwhile.
        t.status({ playerState: 'buffering', contentId: old2, customIndex: 2, position: 0 });
        answer();
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.svc.getSnapshot().state).not.toBe('error');
      });

      it('a transcoded seek is not landed by the replaced stream of the same file', async () => {
        const t = setup({ transcode: true });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        const before = t.url(0);
        const answer = holdLoad(t);
        const seek = t.svc.seekTo(300);
        await flush();
        // The stream it replaces, still playing from its own start.
        t.status({ playerState: 'playing', contentId: before, position: 6 });
        answer();
        await seek;
        const sent = t.remote.loads.length;
        // Refused the new stream, the receiver plays Part 2 just after: sent again at the seek.
        t.status({ playerState: 'playing', contentId: t.url(1), position: 0 });
        await flush();
        expect(t.remote.loads).toHaveLength(sent + 1);
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0 });
        expect(t.url(0)).toContain('t=300');
      });

      it('a read in flight naming an error is no refusal of the queue on its way', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(1, 0);
        await flush();
        (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
          playerState: 'idle',
          idleReason: 'error',
          contentId: t.url(0),
          position: 0,
          rate: 1,
        });
        await t.svc.refresh();
        answer();
        await jump;
        expect(m.asks).toEqual([undefined]);
      });

      it('a token refused before it ever played mints no more within the minute', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        // The reload's own load is refused while in flight, before CAST1 ever played.
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(1, 0);
        await flush();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
          playerState: 'playing',
          contentId: t.url(2),
          position: 3,
          rate: 1,
        });
        answer();
        await expect(jump).rejects.toThrow('LOAD_REFUSED');
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        // The phone shows the file the receiver went on to, not the one it was refused.
        expect(t.remote.readStatus).toHaveBeenCalled();
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 2 });
      });

      it('a reload refused with no answer to its read goes loading, never left shown playing', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
        // The reload's own load is refused while in flight, and the status read never answers.
        jest.mocked(t.remote.load).mockImplementationOnce(async (req) => {
          t.remote.loads.push(req);
          t.status({ playerState: 'idle', idleReason: 'error', contentId: req.items[0].url });
        });
        jest.mocked(t.remote.readStatus).mockResolvedValue(undefined);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 100 });
        await flush();
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        // No word on what the receiver holds: the route stays (no stop, no failure shown).
        expect(t.remote.stop).not.toHaveBeenCalled();
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'loading', trackIndex: 0 });
      });

      it('a book load refused twice still stands: the receiver holds the book', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        const first = holdLoad(t);
        const second = holdLoad(t);
        const loading = t.svc.load(TRACKS, 0, 0, [], BOOK);
        await flush();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        first();
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
          playerState: 'playing',
          contentId: t.url(1),
          position: 2,
          rate: 1,
        });
        second();
        // Rejected, the route would hand the book back to the phone while the receiver plays it.
        await expect(loading).resolves.toBeUndefined();
        await flush();
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
      });

      it('a later file played after a refusal is no proof the new token plays', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        // Part 1 is refused again (not for its token); the receiver plays Part 2, then errs.
        t.status({ playerState: 'playing', contentId: t.url(1), position: 1 });
        t.tick(5_000);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.svc.getSnapshot().state).toBe('error');
      });

      it('mints at most twice a minute, though each new token played', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        for (const at of [5, 6, 7]) {
          t.status({ playerState: 'playing', contentId: t.url(0), position: at });
          t.tick(10_000);
          t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
          await flush();
        }
        expect(m.asks).toEqual([undefined, true, true]);
        expect(t.svc.getSnapshot().state).toBe('error');
        // A minute after the first mint, a token that played may be replaced again.
        t.status({ playerState: 'playing', contentId: t.url(0), position: 8 });
        t.tick(41_000);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true, true, true]);
      });

      it('a move the receiver went past and played on from long ago is not reloaded', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        await t.svc.skipToTrack(1, 100);
        // Part 2 can't be played (not its token): the receiver plays Part 3 from there on, which
        // the phone hears of only well after the move.
        t.tick(9_000);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 1 });
        t.tick(300_000);
        t.status({ customIndex: 2, position: 301 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 2, startTime: 301 });
      });

      it('ignores the files skipped on to for a bounded time, never for good', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 10 });
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(0, 0);
        await flush();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(1), position: 1 });
        // Nor its ticks, each of which would read the status again: the place asked for stands.
        t.progress(2);
        expect(t.remote.readStatus).not.toHaveBeenCalled();
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 0 });
        // The load never answers: the receiver's statuses count again.
        t.tick(9_000);
        t.status({ playerState: 'playing', contentId: t.url(1), position: 9 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 9 });
        answer();
        await jump;
      });

      it('keeps ignoring the files skipped on to while the new token is minted', async () => {
        let release = () => {};
        const prepare: PrepareCast = async (tracks, book, opts) => {
          if (opts?.freshToken) await new Promise<void>((r) => (release = r));
          return { items: buildCastItems(tracks, book, urls, false) };
        };
        const t = setup({ prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 10 });
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(0, 0);
        await flush();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        answer();
        await flush();
        const from = t.snaps.length;
        t.status({ playerState: 'playing', contentId: t.url(1), position: 1 });
        expect(t.snaps.slice(from).some((s) => s.trackIndex === 1)).toBe(false);
        release();
        await jump;
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 0 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 0 });
      });

      it('a move that landed unseen reloads where the receiver played on to, not where it was asked', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(1, 100);
        await flush();
        // The receiver says it plays the asked place before the load is answered, and no more
        // after (it sends no status while it simply plays): only the ticks tell its place.
        t.status({ playerState: 'playing', contentId: t.url(1), position: 100 });
        answer();
        await jump;
        for (let s = 1; s <= 30; s++) {
          t.tick(1_000);
          t.status({ customIndex: 1, position: 100 + s });
        }
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 1,
          startTime: 130,
          autoplay: true,
        });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 130 });
      });

      it('an error of the queue being replaced is no refusal of the one sent with the new token', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        const ended = t.url(2);
        // The receiver is refused Part 1 and starts on the next files.
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        const answer = holdLoad(t);
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.url(0)).toContain('token=CAST1');
        // Still skipping through the old queue while the new one is on its way.
        t.status({ playerState: 'idle', idleReason: 'error', contentId: ended, position: 0 });
        answer();
        await flush();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        expect(t.remote.loads).toHaveLength(2);
        expect(t.remote.readStatus).not.toHaveBeenCalled();
        expect(t.snaps.some((s) => s.state === 'error')).toBe(false);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 0, position: 5 });
      });

      it('a book load refused to the end hands back the asked place even when both sends resolved', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 400, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 410 });
        const other = { ...BOOK, path: 'A/C' };
        const first = holdLoad(t);
        const second = holdLoad(t);
        const loading = t.svc.load(TRACKS, 0, 30, [], other);
        await flush();
        // The last book's tick, before the receiver took the load: no place in this one.
        t.progress(411);
        t.status({
          playerState: 'idle',
          idleReason: 'error',
          contentId: t.url(0),
          book: other,
          position: 0,
        });
        first();
        await flush();
        t.status({
          playerState: 'idle',
          idleReason: 'error',
          contentId: t.url(0),
          book: other,
          position: 0,
        });
        second();
        // Both attempts exhausted, with no playable media on the receiver.
        await expect(loading).rejects.toThrow('LOAD_REFUSED');
        await flush();
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 30 });
      });

      it("a status read begun before a queue was sent is not that queue's word", async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        // The app comes back and reads the receiver, which says an error (it says the last one
        // again on every read); the listener starts the book again before that read answers.
        let read: (s: CastMediaStatus) => void = () => {};
        (t.remote.readStatus as jest.Mock).mockImplementationOnce(
          () => new Promise<CastMediaStatus>((r) => (read = r)),
        );
        const reading = t.svc.refresh();
        const answer = holdLoad(t);
        const loading = t.svc.load(TRACKS, 0, 5, [], BOOK);
        await flush();
        read({
          playerState: 'idle',
          idleReason: 'error',
          contentId: t.url(0),
          position: 0,
          rate: 1,
        });
        await reading;
        answer();
        await loading;
        expect(t.remote.loads).toHaveLength(2);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'ready', trackIndex: 0, position: 5 });
      });

      it("a file jump back holds the asked place while it loads, never the replaced media's", async () => {
        const t = setup();
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 5 });
        t.tick(40_000);
        t.status({ customIndex: 2, position: 45 });
        const answer = holdLoad(t);
        const from = t.snaps.length;
        const jump = t.svc.skipToTrack(0, 0);
        await flush();
        // The asked place from the ask, as a local engine's file load shows it.
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 0, position: 0 });
        // The receiver's statuses at the move (device log, 19:41:31): the replaced media's
        // stop at Part 3's 0, a tick of it, the new session's first status still naming Part 3,
        // then Part 1 playing.
        t.status({
          playerState: 'idle',
          idleReason: 'interrupted',
          contentId: t.url(2),
          position: 0,
        });
        t.progress(46);
        t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(0), position: 0 });
        answer();
        await jump;
        // Never Part 3 (its 0 became the saved place, and the floor that held every save back
        // for two minutes), never a pause that ends the listening the move just began.
        const since = t.snaps.slice(from);
        expect(since.filter((s) => s.trackIndex !== 0)).toEqual([]);
        expect(since.filter((s) => s.state !== 'playing')).toEqual([]);
        // The asked file plays: its place follows the receiver from here.
        t.status({ customIndex: 0, position: 3 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 0, position: 3 });
      });

      it("the new media's first status naming the replaced later file is no refusal", async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        // An earlier refusal minted CAST1, which the receiver played with: a refusal now would
        // mint at once.
        t.status({ playerState: 'playing', contentId: t.url(2), position: 5 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 6 });
        t.tick(40_000);
        t.status({ customIndex: 2, position: 46 });
        // A file jump back (device log, 19:41:31) with a token that still plays.
        let answer = holdLoad(t);
        const jump = t.svc.skipToTrack(0, 0);
        await flush();
        t.status({
          playerState: 'idle',
          idleReason: 'interrupted',
          contentId: t.url(2),
          position: 0,
        });
        t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(0), position: 0 });
        answer();
        await jump;
        await flush();
        t.tick(1_000);
        t.status({ playerState: 'playing', contentId: t.url(0), position: 1 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads).toHaveLength(3);
        // Paused at Part 1 1:12, a recast onto it (19:46:30) while the receiver holds Part 2.
        t.tick(120_000);
        t.status({ playerState: 'paused', contentId: t.url(1), position: 30 });
        answer = holdLoad(t);
        const recast = t.svc.load(TRACKS, 0, 71.9, [], BOOK);
        await flush();
        t.status({ playerState: 'idle', idleReason: null, contentId: t.url(1), position: 0 });
        t.status({
          playerState: 'idle',
          idleReason: 'interrupted',
          contentId: t.url(1),
          position: 0,
        });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'paused', contentId: t.url(0), position: 71.9 });
        answer();
        await recast;
        await flush();
        expect(m.asks).toEqual([undefined, true, undefined]);
        expect(t.remote.loads).toHaveLength(4);
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 71.9 });
      });

      it('a second file jump before the first landed is no refusal for the media both replace', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 5 });
        t.tick(40_000);
        t.status({ customIndex: 2, position: 45 });
        const first = holdLoad(t);
        const back = t.svc.skipToTrack(0, 0);
        await flush();
        const second = holdLoad(t);
        const on = t.svc.skipToTrack(1, 0);
        await flush();
        // Part 3 still playing on with the same token, before the receiver took either queue.
        t.status({ playerState: 'playing', contentId: t.url(2), position: 46 });
        first();
        second();
        await Promise.all([back, on]);
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(3);
      });

      it('a resume refused to the last file never reads past its file while it loads, and plays', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        // The book played to its end on the TV; another device then left it at Part 2 0:20,
        // which this phone took.
        await t.svc.load(TRACKS, 2, 590, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 595 });
        t.tick(5_000);
        t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
        expect(t.svc.getSnapshot().state).toBe('ended');
        t.tick(60_000);
        t.svc.adoptPlace({ state: 'ended', trackIndex: 1, position: 20, duration: 600, rate: 1 });
        // Resume chapter 2 at 0:20 with the cached token ended (device log, 19:49:29).
        const refuse = refuseLoad(t);
        const from = t.snaps.length;
        const loading = t.svc.load(TRACKS, 1, 20, [], BOOK);
        await flush();
        // The SDK says the replaced media's end again, then the new session tries Part 2 and
        // Part 3 and is refused both.
        t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'idle', idleReason: null, contentId: t.url(1), position: 0 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        const answer = holdLoad(t);
        refuse(new Error('LOAD_FAILED'));
        await flush();
        expect(m.asks).toEqual([undefined, undefined, true]);
        t.status({ playerState: 'idle', idleReason: null, contentId: t.url(1), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'paused', contentId: t.url(1), position: 20 });
        answer();
        await loading;
        // The store's play once the book is loaded.
        await t.svc.play();
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 20 });
        expect(t.remote.play).toHaveBeenCalledTimes(2);
        // Never Part 3 (the store reads a later file reported during a load that asked for a
        // place inside its file as the engine running off it, and stops it there: no play),
        // never the end of the book, never an error.
        const since = t.snaps.slice(from);
        expect(since.filter((s) => s.trackIndex !== 1)).toEqual([]);
        expect(since.filter((s) => s.position === 600 || s.state === 'error')).toEqual([]);
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 20 });
      });

      it('a move that landed unseen long ago leaves no stale place for the next one', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 45 });
        // A jump to Part 2 that no status ever says landed: the receiver simply plays it.
        await t.svc.skipToTrack(1, 0);
        t.tick(60_000);
        t.status({ customIndex: 1, position: 60 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 60 });
        // A jump back to Part 1: Part 2 playing on before the receiver takes it is the media
        // the queue replaces, not a later file it skipped on to.
        const answer = holdLoad(t);
        const back = t.svc.skipToTrack(0, 0);
        await flush();
        t.status({ playerState: 'playing', contentId: t.url(1), position: 61 });
        answer();
        await back;
        await flush();
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(3);
      });

      it('a later file buffering just after a jump answered is no place', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 45 });
        t.tick(10_000);
        const from = t.snaps.length;
        await t.svc.skipToTrack(0, 0);
        // The new session's first status, after the load answered, still naming Part 3.
        t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(0), position: 0 });
        expect(t.snaps.slice(from).filter((s) => s.trackIndex !== 0)).toEqual([]);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 0 });
      });

      it('a resume refused after its load answered ends playing at the asked place', async () => {
        // Device log 20:38:48 (Pixel 6a, Default Media Receiver): Resume chapter 3 at 0:20 with
        // the cached token ended. Android answers the load as the receiver takes it, so the
        // errors come once it answered: the reload goes out paused (the store's play comes
        // after its speed is set), and the receiver lands it PAUSED at 19.9.
        const m = minting();
        const t = setup({ prepare: m.prepare });
        const first = holdLoad(t);
        const loading = t.svc.load(TRACKS, 1, 20, [], BOOK);
        await flush();
        const old = t.remote.loads.at(-1)!.items.map((i) => i.url);
        t.status({ playerState: 'idle', idleReason: null, contentId: old[1], position: 0 });
        first();
        await loading;
        const reload = holdLoad(t);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: old[2], position: 0 });
        await flush();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: old[2], position: 0 });
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 20 });
        // The store's play, while the reload is on its way: nothing for the media it replaces.
        await t.svc.play();
        expect(t.remote.play).not.toHaveBeenCalled();
        t.status({ playerState: 'idle', idleReason: null, contentId: t.url(1), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        reload();
        await flush();
        // A play sent as the reload answered, while the receiver still loaded the file, is lost:
        // the paused landing is sent the play again.
        const sent = (t.remote.play as jest.Mock).mock.calls.length;
        t.status({ playerState: 'paused', contentId: t.url(1), position: 19.9 });
        expect(t.remote.play).toHaveBeenCalledTimes(sent + 1);
        t.status({ playerState: 'playing', contentId: t.url(1), position: 19.9 });
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'playing',
          trackIndex: 1,
          position: 19.9,
        });
        expect(t.snaps.some((s) => s.state === 'error')).toBe(false);
        expect(m.asks).toEqual([undefined, true]);
      });

      it('a paused landing of a load the phone keeps paused is left paused', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 1, 20, [], BOOK);
        t.status({ playerState: 'paused', contentId: t.url(1), position: 20 });
        expect(t.remote.play).not.toHaveBeenCalled();
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', position: 20 });
      });

      describe('a recast onto an earlier file, the receiver still on a later one', () => {
        // Device log 20:34:45, 20:36:50, 20:48:53: Stop casting left the TV on Part 3 (playing)
        // or Part 2 (paused); the phone went back to Part 1 and cast again with a token that
        // still plays. The new session's first status reaches the phone once the load is on
        // its way, and names the media from before.
        const before = [
          { playerState: 'playing' as const, index: 2, position: 37 },
          { playerState: 'paused' as const, index: 1, position: 62.3 },
        ];
        for (const b of before) {
          for (const answered of [false, true]) {
            it(`mints nothing: ${b.playerState} on file ${b.index}, ${answered ? 'after' : 'before'} the load answered`, async () => {
              const m = minting();
              const t = setup({ prepare: m.prepare });
              const answer = holdLoad(t);
              const recast = t.svc.load(TRACKS, 0, 30, [], BOOK);
              await flush();
              if (answered) {
                answer();
                await recast;
              }
              t.status({
                playerState: b.playerState,
                contentId: t.url(b.index),
                position: b.position,
              });
              t.status({
                playerState: 'idle',
                idleReason: 'interrupted',
                contentId: t.url(b.index),
                position: 0,
              });
              t.status({ playerState: 'buffering', contentId: t.url(b.index), position: 0 });
              t.status({ playerState: 'paused', contentId: t.url(0), position: 30 });
              answer();
              await recast;
              await flush();
              expect(m.asks).toEqual([undefined]);
              expect(t.remote.loads).toHaveLength(1);
              expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 30 });
              expect(t.snaps.filter((s) => s.trackIndex !== 0)).toEqual([]);
            });
          }
        }

        it('still a refusal: the later file played from its start once the old media stopped', async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const answer = holdLoad(t);
          const recast = t.svc.load(TRACKS, 0, 30, [], BOOK);
          await flush();
          t.status({ playerState: 'playing', contentId: t.url(2), position: 37 });
          t.status({
            playerState: 'idle',
            idleReason: 'interrupted',
            contentId: t.url(2),
            position: 0,
          });
          // Refused Part 1 and Part 2 (no error reached the phone), it plays its cached Part 3.
          t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
          answer();
          await recast;
          await flush();
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 30 });
          expect(t.url(0)).toContain('token=CAST1');
        });

        it("the old media's play state is no word on the book's, once the load answered", async () => {
          // Recast paused: the old media playing on Part 3 must not have the landing played.
          const t = setup();
          await t.svc.load(TRACKS, 0, 30, [], BOOK);
          t.status({ playerState: 'playing', contentId: t.url(2), position: 37 });
          t.status({
            playerState: 'idle',
            idleReason: 'interrupted',
            contentId: t.url(2),
            position: 0,
          });
          t.status({ playerState: 'paused', contentId: t.url(0), position: 30 });
          await flush();
          expect(t.remote.play).not.toHaveBeenCalled();
          // Recast playing: the old media paused on Part 2 must not drop the play.
          const u = setup();
          await u.svc.load(TRACKS, 0, 30, [], BOOK);
          await u.svc.play();
          u.status({ playerState: 'paused', contentId: u.url(1), position: 62.3 });
          u.status({ playerState: 'paused', contentId: u.url(0), position: 30 });
          await flush();
          expect(u.remote.play).toHaveBeenCalledTimes(2);
        });

        it("onto the same file: the old media's late interrupted stop is no reload", async () => {
          const t = setup();
          await t.svc.load(TRACKS, 0, 30, [], BOOK);
          await t.svc.play();
          t.status({
            playerState: 'idle',
            idleReason: 'interrupted',
            contentId: t.url(0),
            position: 0,
          });
          t.status({ playerState: 'paused', contentId: t.url(0), position: 30 });
          await flush();
          // The lost play is sent again, and the next play needs no new queue.
          expect(t.remote.play).toHaveBeenCalledTimes(2);
          await t.svc.play();
          expect(t.remote.loads).toHaveLength(1);
        });

        it('the old media going on to its next file is no refusal', async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const answer = holdLoad(t);
          const recast = t.svc.load(TRACKS, 0, 30, [], BOOK);
          await flush();
          t.status({
            playerState: 'idle',
            idleReason: 'finished',
            contentId: t.url(1),
            position: 0,
          });
          t.status({ playerState: 'playing', contentId: t.url(2), position: 0.5 });
          answer();
          await recast;
          await flush();
          expect(m.asks).toEqual([undefined]);
        });
      });

      it("a recast sent again after a slow mint still takes the old media's statuses for it", async () => {
        // The first token was refused; the mint took longer than a move's window, so the queue
        // sent again chains on nothing and must still not know where the receiver was.
        const m = minting({ hold: true });
        const t = setup({ prepare: m.prepare });
        (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
        const recast = t.svc.load(TRACKS, 0, 30, [], BOOK);
        await flush();
        t.tick(9_000);
        m.release();
        await recast;
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        // The TV's media from before, still playing Part 3, then the queue landing paused.
        t.status({ playerState: 'playing', contentId: t.url(2), position: 37 });
        t.status({ playerState: 'paused', contentId: t.url(0), position: 30 });
        await flush();
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 30 });
        expect(t.snaps.filter((s) => s.trackIndex !== 0)).toEqual([]);
        expect(t.remote.play).not.toHaveBeenCalled();
        expect(t.remote.load).toHaveBeenCalledTimes(2);
      });

      describe('a recast of another book, the receiver still on the old one', () => {
        const other = { ...BOOK, path: 'X/Y' };
        const theirs = (i: number) => `https://h/stream?path=X/Y/0${i}.mp3&token=CAST0`;

        it("the old book's late statuses are not another sender's", async () => {
          // They reach the phone once the load answered. Taken as another sender's media, this
          // book's own landing was ignored from then on: paused here, playing on the TV, and no
          // pause reached it.
          const t = setup();
          await t.svc.load(TRACKS, 0, 30, [], BOOK);
          await t.svc.play();
          t.status({ playerState: 'playing', contentId: theirs(2), book: other, position: 37 });
          t.status({
            playerState: 'idle',
            idleReason: 'interrupted',
            contentId: theirs(2),
            book: other,
            position: 0,
          });
          t.status({ playerState: 'buffering', contentId: theirs(2), book: other, position: 0 });
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'ready',
            trackIndex: 0,
            position: 30,
          });
          // The queue lands paused: the play lost while the receiver took it is sent again.
          t.status({ playerState: 'paused', contentId: t.url(0), book: BOOK, position: 30 });
          await flush();
          expect(t.remote.play).toHaveBeenCalledTimes(2);
          t.status({ playerState: 'playing', contentId: t.url(0), book: BOOK, position: 30 });
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', position: 30 });
          await t.svc.pause();
          expect(t.remote.pause).toHaveBeenCalledTimes(1);
          // Once this book landed, another book on the receiver is another sender's again.
          t.tick(10_000);
          t.status({ playerState: 'playing', contentId: theirs(0), book: other, position: 5 });
          await t.svc.pause();
          expect(t.remote.pause).toHaveBeenCalledTimes(1);
        });

        it("the old book's interrupted stop long after this one landed is not another sender's", async () => {
          const t = setup();
          await t.svc.load(TRACKS, 0, 30, [], BOOK);
          await t.svc.play();
          t.status({ playerState: 'paused', contentId: t.url(0), book: BOOK, position: 30 });
          t.status({ playerState: 'playing', contentId: t.url(0), book: BOOK, position: 30 });
          t.tick(10_000);
          t.status({ customIndex: 0, position: 40 });
          // The stop of the media this book's load replaced: nothing of theirs plays by it.
          t.status({
            playerState: 'idle',
            idleReason: 'interrupted',
            contentId: theirs(2),
            book: other,
            position: 0,
          });
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'playing',
            trackIndex: 0,
            position: 40,
          });
          // This book is still the receiver's: a pause reaches it, and the next play is no reload.
          await t.svc.pause();
          expect(t.remote.pause).toHaveBeenCalledTimes(1);
          t.status({ playerState: 'paused', contentId: t.url(0), book: BOOK, position: 40 });
          await t.svc.play();
          expect(t.remote.loads).toHaveLength(1);
        });

        it("another sender's book loaded while ours was on its way is seen once the hold ends", async () => {
          const t = setup();
          await t.svc.load(TRACKS, 0, 30, [], BOOK);
          // Their statuses reach the phone before this book landed: taken for the media it
          // replaces, and the receiver sends no more while it simply plays theirs.
          t.status({ playerState: 'buffering', contentId: theirs(0), book: other, position: 0 });
          t.status({ playerState: 'playing', contentId: theirs(0), book: other, position: 1 });
          t.tick(9_000);
          (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
            playerState: 'playing',
            contentId: theirs(0),
            book: other,
            position: 31,
            rate: 1,
          });
          // Their tick, near this book's place: no jump to tell it by.
          t.progress(31);
          await flush();
          expect(t.remote.readStatus).toHaveBeenCalled();
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'paused',
            trackIndex: 0,
            position: 30,
          });
          t.progress(32);
          expect(t.svc.getSnapshot().position).toBe(30);
        });

        it('a later file of this book played is a refusal, whatever the old book was on', async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const answer = holdLoad(t);
          const recast = t.svc.load(TRACKS, 0, 30, [], BOOK);
          await flush();
          t.status({ playerState: 'playing', contentId: theirs(2), book: other, position: 37 });
          // Refused Part 1 and Part 2 (no error reached the phone), it plays Part 3.
          t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
          answer();
          await recast;
          await flush();
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 30 });
        });
      });

      it('the old media ending a file once the load answered moves nothing', async () => {
        // Followed, the end of its last file put the book there, stopped, and the end of an
        // earlier one moved the place meant to the next file, so the queue's own landing was
        // taken for the old media and its play never sent again.
        const t = setup();
        await t.svc.load(TRACKS, 0, 30, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0.5 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'ready', trackIndex: 0, position: 30 });
        t.status({ playerState: 'paused', contentId: t.url(0), position: 30 });
        await flush();
        expect(t.remote.play).toHaveBeenCalledTimes(2);
        expect(t.snaps.filter((s) => s.trackIndex !== 0)).toEqual([]);
        // The next play needs no new queue.
        await t.svc.play();
        expect(t.remote.loads).toHaveLength(1);
      });

      it("a pause read long after a landing nobody saw is the receiver's word", async () => {
        // An iPhone suspended as the cast began: the landing went unseen, and the TV remote
        // paused the book since. Back in the app, the read must not play it again.
        const t = setup();
        await t.svc.load(TRACKS, 0, 30, [], BOOK);
        await t.svc.play();
        t.tick(60_000);
        (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
          playerState: 'paused',
          contentId: t.url(0),
          position: 75,
          rate: 1,
        });
        await t.svc.refresh();
        await flush();
        expect(t.remote.play).toHaveBeenCalledTimes(1);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', position: 75 });
      });

      it('a play held while a load is on its way is sent once the hold runs out', async () => {
        // A load the receiver never answers must not keep every play from it for good.
        const t = setup();
        holdLoad(t);
        void t.svc.load(TRACKS, 0, 30, [], BOOK);
        await flush();
        await t.svc.play();
        expect(t.remote.play).not.toHaveBeenCalled();
        t.tick(30_000);
        await t.svc.play();
        expect(t.remote.play).toHaveBeenCalledTimes(1);
      });

      it('a seek before a paused landing still has the play sent again', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 30, [], BOOK);
        await t.svc.play();
        await t.svc.seekTo(40);
        t.status({ playerState: 'paused', contentId: t.url(0), position: 40 });
        await flush();
        expect(t.remote.play).toHaveBeenCalledTimes(2);
      });

      it('a paused landing read (refresh) before it was sent still has the play sent again', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 30, [], BOOK);
        await t.svc.play();
        (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
          playerState: 'paused',
          contentId: t.url(0),
          position: 30,
          rate: 1,
        });
        await t.svc.refresh();
        await flush();
        expect(t.remote.play).toHaveBeenCalledTimes(2);
      });

      it("a play while the load is on its way sends no second queue for the old media's stop", async () => {
        const t = setup();
        const answer = holdLoad(t);
        const loading = t.svc.load(TRACKS, 0, 30, [], BOOK);
        await flush();
        t.status({
          playerState: 'idle',
          idleReason: 'interrupted',
          contentId: t.url(2),
          position: 0,
        });
        await t.svc.play();
        answer();
        await loading;
        await flush();
        expect(t.remote.loads).toHaveLength(1);
        expect(t.remote.play).toHaveBeenCalledTimes(1);
      });

      it('a play while a load is on its way reaches a receiver that refused it with no mint due', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 30, [], BOOK);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        // A Retry within the minute, refused while on its way, a play asked meanwhile.
        const answer = holdLoad(t);
        const retry = t.svc.load(TRACKS, 0, 30, [], BOOK);
        await flush();
        await t.svc.play();
        expect(t.remote.play).not.toHaveBeenCalled();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        jest.mocked(t.remote.readStatus).mockResolvedValueOnce({
          playerState: 'paused',
          customIndex: 1,
          position: 2,
          rate: 1,
        });
        answer();
        await retry;
        await flush();
        expect(m.asks).toEqual([undefined, true, undefined]);
        expect(t.remote.play).toHaveBeenCalledTimes(1);
      });
    });

    it('a book loaded again (a Retry) mints no sooner than a minute on; another book may', async () => {
      const m = minting();
      const t = setup({ prepare: m.prepare });
      (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      expect(m.asks).toEqual([undefined, true]);
      // Refused again: the Retry's load, after a reset, mints nothing within the minute.
      (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
      await t.svc.reset();
      t.tick(REMINT_EVERY_MS - 1);
      await expect(t.svc.load(TRACKS, 0, 0, [], BOOK)).rejects.toThrow('LOAD_FAILED');
      expect(m.asks).toEqual([undefined, true, undefined]);
      // A minute on: again.
      t.tick(1);
      (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      expect(m.asks).toEqual([undefined, true, undefined, undefined, true]);
      // Another book: at once.
      (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
      await t.svc.load(TRACKS, 0, 0, [], { ...BOOK, path: 'A/C' });
      expect(m.asks.slice(-2)).toEqual([undefined, true]);
    });

    it('a mint that fails leaves the error', async () => {
      const t = setup({
        prepare: failingMint,
      });
      await t.svc.load(TRACKS, 0, 0, [], BOOK);
      t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
      t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
      await flush();
      expect(t.svc.getSnapshot().state).toBe('error');
      expect(t.remote.loads).toHaveLength(1);
    });

    describe('a book refused again later (device runs FE-CAST-3 r1b-r1d, r2b, r2c, r1f)', () => {
      it('reloads playing each time, a minute and more apart, in one session', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        const rx = android(t);
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        await rx.land(0);
        await rx.playFor(0, 100_000);
        for (const at of [100, 400]) {
          await rx.refuse(at);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 0,
            startTime: at,
            autoplay: true,
          });
          await rx.land(at);
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 0 });
          await rx.playFor(at, 240_000);
        }
        expect(m.asks).toEqual([undefined, true, true]);
        expect(t.remote.stop).not.toHaveBeenCalled();
        expect(t.remote.pause).not.toHaveBeenCalled();
      });

      it('reloads playing in a later session of the book, cast with the token minted in the first', async () => {
        const cache = createCastTokenCache();
        let minted = 0;
        const source = {
          castToken: jest.fn(async () => ({
            token: `CAST${minted++}`,
            expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          })),
        };
        const prepare: PrepareCast = async (tracks, book, opts) => {
          const token = await cache.get(source, book.connectionId, book.libraryId, book.path, {
            fresh: opts?.freshToken,
          });
          return {
            items: buildCastItems(
              tracks,
              book,
              {
                streamUrl: (_l: number, path: string) =>
                  `https://h/stream?path=${path}&token=${token}`,
                coverUrl: () => `https://h/cover?token=${token}`,
              },
              false,
            ),
          };
        };
        for (const session of [1, 2]) {
          const t = setup({ prepare });
          const rx = android(t);
          await t.svc.load(TRACKS, 0, 100, [], BOOK);
          await t.svc.play();
          await rx.land(100);
          await rx.playFor(100, 70_000);
          await rx.refuse(170);
          expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 170, autoplay: true });
          expect(t.url(0)).toContain(`token=CAST${session}`);
          await rx.land(170);
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', position: 170 });
          expect(t.remote.stop).not.toHaveBeenCalled();
          expect(t.remote.pause).not.toHaveBeenCalled();
          t.svc.detach();
          jest.advanceTimersByTime(70_000);
        }
        expect(source.castToken).toHaveBeenCalledTimes(3);
      });

      it('writes the refusal, the mint, the reload it sent and how it landed to the trail, no URL', async () => {
        const lines: string[] = [];
        setCastTrailSink((line) => lines.push(line));
        try {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const rx = android(t);
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          await rx.land(0);
          await rx.playFor(0, 100_000);
          expect(lines).toEqual([]);
          await rx.refuse(100);
          await rx.land(100);
          expect(lines).toHaveLength(2);
          expect(lines[0]).toMatch(
            /^\[cast\] \+\d+ refused f0@100\.0 intent true shown playing: reload playing <- /,
          );
          expect(lines[0]).toContain('status idle/error f0 i3 @0.0');
          expect(lines[1]).toMatch(
            /reload landed playing, intent true <- .*mint \| .*minted \| .*send load f0@100\.0 autoplay=true/,
          );
          expect(lines.join('\n')).not.toMatch(/token|https?:|A\/B/);
          // A stop soon after is part of the story (a reload stopped after it landed).
          t.tick(60_000);
          await t.svc.reset();
          expect(lines).toHaveLength(3);
          expect(lines[2]).toMatch(/send stop <- .*ask reset/);
          // That stop's line opens no window of its own: once the refusal's has passed, a stop
          // is a healthy one again.
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          t.tick(61_000);
          await t.svc.reset();
          expect(t.remote.stop).toHaveBeenCalledTimes(2);
          expect(lines).toHaveLength(3);
        } finally {
          setCastTrailSink(null);
        }
      });

      it('writes a reload landed only on the file it asked for', async () => {
        const lines: string[] = [];
        setCastTrailSink((line) => lines.push(line));
        try {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const rx = android(t);
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          await rx.land(0);
          await rx.refuse(100);
          // A settled status on a later file comes first (the replaced queue's media, as the SDK
          // still names it): no landing of the reload.
          t.status({ playerState: 'paused', contentId: t.url(2), position: 0 });
          expect(lines).toHaveLength(1);
          await rx.land(100);
          expect(lines).toHaveLength(2);
          expect(lines[1]).toMatch(/reload landed playing, intent \w+ <- .*status paused f2 /);
        } finally {
          setCastTrailSink(null);
        }
      });

      it("writes nothing for a healthy cast's stop", async () => {
        const lines: string[] = [];
        setCastTrailSink((line) => lines.push(line));
        try {
          const t = setup();
          const rx = android(t);
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          await rx.land(0);
          await rx.playFor(0, 30_000);
          await t.svc.reset();
          expect(t.remote.stop).toHaveBeenCalled();
          expect(lines).toEqual([]);
        } finally {
          setCastTrailSink(null);
        }
      });
    });

    describe('a null status (FE-CAST-4 R1, R2)', () => {
      it("the SDK's null before a refused queue's last error keeps the play intent", async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 300, [], BOOK);
        await t.svc.play();
        // The trail of every failing device run: playing, the receiver walks the refused queue
        // (`idle f1 i1>2`, `idle f2 i2>3`), the SDK says no media, then the error 60 ms later.
        for (let i = 0; i <= 6; i++) {
          t.status({
            playerState: 'playing',
            contentId: t.url(0),
            currentItemId: 1,
            position: 300 + 10 * i,
          });
          t.tick(10_000);
        }
        t.status({
          playerState: 'idle',
          contentId: t.url(1),
          currentItemId: 1,
          loadingItemId: 2,
          position: 360.2,
        });
        t.status({
          playerState: 'idle',
          contentId: t.url(2),
          currentItemId: 2,
          loadingItemId: 3,
          position: 0,
        });
        t.status(null);
        t.tick(60);
        jest.advanceTimersByTime(60);
        t.status({ playerState: 'idle', idleReason: 'error', currentItemId: 0, position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, autoplay: true });
        expect(t.remote.loads.at(-1)!.startTime).toBeCloseTo(360, 0);
        expect(t.svc.getSnapshot().state).toBe('playing');
        // The held stop never lands on the reload.
        jest.advanceTimersByTime(5_000);
        await flush();
        expect(t.svc.getSnapshot().state).toBe('playing');
        expect(t.remote.pause).not.toHaveBeenCalled();
      });

      it('a null that stays null is a stop from elsewhere: the book pauses, a play reloads it', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 40 });
        t.tick(10_000);
        t.status({ playerState: 'playing', contentId: t.url(0), position: 50 });
        t.status(null);
        jest.advanceTimersByTime(999);
        expect(t.svc.getSnapshot().state).toBe('playing');
        jest.advanceTimersByTime(1);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', position: 50 });
        // Its play intent is gone: a seek loads the place paused.
        await t.svc.seekTo(70);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 70,
          autoplay: false,
        });
      });

      it('a play right after a null reloads the book playing, and the held stop stands down', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 40 });
        t.status(null);
        await t.svc.play();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 40,
          autoplay: true,
        });
        jest.advanceTimersByTime(1_000);
        expect(t.svc.getSnapshot().state).not.toBe('paused');
      });

      it('a pause asked while a null is held still lands the stop, the book shown paused', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 40 });
        t.status(null);
        // The receiver has no media: the pause reaches none and no status follows it.
        (t.remote.pause as jest.Mock).mockRejectedValueOnce(new Error('no media'));
        await expect(t.svc.pause()).rejects.toThrow('no media');
        jest.advanceTimersByTime(1_000);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', position: 40 });
      });

      it('a second null after a reload holds afresh, and stops the book if it stays', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 40 });
        t.status(null);
        jest.advanceTimersByTime(500);
        await t.svc.play(); // reloads the book, playing
        t.status(null);
        jest.advanceTimersByTime(999);
        expect(t.svc.getSnapshot().state).not.toBe('paused');
        jest.advanceTimersByTime(1);
        expect(t.svc.getSnapshot().state).toBe('paused');
      });
    });

    describe('the old queue still ending as a reload goes out (FE-CAST-5 r1a, r1f)', () => {
      /** Long Run's first file cast at 60, landed and playing for 30 s on the Android model. */
      async function castPlaying() {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        const rx = android(t);
        await t.svc.load(TRACKS, 0, 60, [], BOOK);
        await t.svc.play();
        await rx.land(60);
        await rx.playFor(60, 30_000);
        return { m, t, rx };
      }

      it('a refusal with the next file shown playing a moment reloads once the queue ended, and plays on', async () => {
        const lines: string[] = [];
        setCastTrailSink((line) => lines.push(line));
        try {
          const { m, t, rx } = await castPlaying();
          await rx.refuseCarried(94.1);
          // One mint, after the queue's last error, the reload at the refused place, playing.
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads).toHaveLength(2);
          expect(t.remote.loads[1]).toMatchObject({ startIndex: 0, autoplay: true });
          expect(t.remote.loads[1].startTime).toBeCloseTo(94.1, 1);
          await rx.land(94.1);
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 0 });
          jest.advanceTimersByTime(5_000);
          await flush();
          expect(t.svc.getSnapshot().state).toBe('playing');
          expect(t.remote.stop).not.toHaveBeenCalled();
          expect(t.remote.pause).not.toHaveBeenCalled();
          expect(lines).toHaveLength(2);
          expect(lines[0]).toMatch(
            /^\[cast\] \+\d+ refused f0@94\.1 intent true .*: reload playing <- /,
          );
          expect(lines[0]).toMatch(
            /status playing f1 i2 @94\.1 \| .*status loading f2 i2>3 @0\.0 \| .*status none \| .*status idle\/error f\? i0 @0\.0 \| .*stop not taken$/,
          );
          expect(lines[1]).toMatch(/reload landed playing, intent true <- .*mint \| .*minted/);
        } finally {
          setCastTrailSink(null);
        }
      });

      it.each(['playing', 'paused'] as const)(
        "an old item's %s at the requested file cannot land the new queue",
        async (playerState) => {
          const { t, rx } = await castPlaying();
          rx.holdAnswer();
          const skip = t.svc.skipToTrack(1, 20);
          const from = t.snaps.length;
          t.status({ playerState, currentItemId: 2, contentId: t.url(1), position: 240 });
          expect(t.snaps.slice(from).some((s) => s.position === 240)).toBe(false);
          await rx.land(20);
          await skip;
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 20 });
        },
      );

      it("an old item's play on a later file cannot refuse the new queue", async () => {
        const { t, rx, m } = await castPlaying();
        rx.holdAnswer();
        const skip = t.svc.skipToTrack(1, 20);
        t.status({ currentItemId: 3, contentId: t.url(2), position: 5 });
        await rx.land(20);
        await skip;
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(2);
      });

      it("the old queue's end heard after a queue of ours went out is no refusal of it", async () => {
        const { m, t, rx } = await castPlaying();
        // A chapter in file 1 is tapped as the old queue's token is refused: its end (no status,
        // then its last error, no item, no media) comes before the new queue's first status.
        rx.holdAnswer();
        const skip = t.svc.skipToTrack(1, 20);
        await flush();
        expect(t.remote.loads).toHaveLength(2);
        await rx.endQueue();
        await rx.land(20);
        await skip;
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(2);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
        jest.advanceTimersByTime(5_000);
        await flush();
        expect(t.svc.getSnapshot().state).toBe('playing');
        expect(t.remote.stop).not.toHaveBeenCalled();
      });

      it('the old queue erring on through its later items after a queue of ours went out is no refusal of it', async () => {
        const { m, t, rx } = await castPlaying();
        rx.holdAnswer();
        const skip = t.svc.skipToTrack(1, 20);
        await flush();
        // The old queue (items 1-3, only item 1 named so far) errs on item 2, loading item 3,
        // then ends: still its own items, none of the new queue's.
        t.status({
          playerState: 'idle',
          idleReason: 'error',
          contentId: t.url(1),
          currentItemId: 2,
          loadingItemId: 3,
          position: 0,
        });
        await rx.endQueue();
        await rx.land(20);
        await skip;
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(2);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
      });

      it.each(['idle error', 'no media'] as const)(
        'retries a reload whose queue end is confirmed by %s after its answer',
        async (confirmation) => {
          const { m, t, rx } = await castPlaying();
          const answer = holdLoad(t);
          const skip = t.svc.skipToTrack(1, 20);
          t.status(null);
          const end = {
            playerState: 'idle',
            idleReason: 'error',
            currentItemId: 0,
            position: 0,
            rate: 1,
          } as const;
          t.status(end);
          expect(m.asks).toEqual([undefined]);
          jest
            .mocked(t.remote.readStatus)
            .mockResolvedValue(confirmation === 'idle error' ? end : null);
          answer();
          await skip;
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 20 });
          await rx.land(20);
        },
      );

      it('the read after a refusal places a later item of the refused queue (no earlier-queue fence)', async () => {
        const { t, rx } = await castPlaying();
        const end = {
          playerState: 'idle',
          idleReason: 'error',
          currentItemId: 0,
          position: 0,
          rate: 1,
        } as const;
        // A Retry of the book: both its sends are refused at once and never answered.
        rx.holdAnswer();
        const loading = t.svc.load(TRACKS, 0, 50, [], BOOK);
        await flush();
        t.status(null);
        t.status(end);
        jest
          .mocked(t.remote.readStatus)
          .mockResolvedValueOnce(end)
          .mockResolvedValueOnce(end)
          .mockImplementationOnce(async () => ({
            playerState: 'playing',
            currentItemId: 90,
            contentId: t.url(2),
            position: 3,
            rate: 1,
          }));
        holdLoad(t);
        jest.advanceTimersByTime(20_000);
        await flush();
        await flush();
        t.status(null);
        t.status(end);
        jest.advanceTimersByTime(20_000);
        await flush();
        await loading;
        await flush();
        // The receiver went on to file 2 of it: shown there, not the place the load asked for.
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 2 });
      });

      it("the new queue's own refusal after its first status is still one", async () => {
        const { m, t, rx } = await castPlaying();
        rx.holdAnswer();
        const skip = t.svc.skipToTrack(1, 20);
        await flush();
        // The new queue's first status (item 4), then its end: refused, sent again with a new token.
        await rx.firstStatus();
        await rx.endQueue();
        expect(m.asks).toEqual([undefined]);
        await rx.land(20);
        await skip;
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads).toHaveLength(3);
      });
    });

    describe('a receiver refused mid-play', () => {
      /** Playing Part 1 at 300, the receiver is refused its next range and stops there
       * (`stuck`), then goes on through the later files, refused those too (a few seconds
       * each), and says the error on the last. */
      function refusedMidPlay(t: ReturnType<typeof setup>, stuck: Partial<CastMediaStatus>) {
        t.status({ playerState: 'playing', contentId: t.url(0), position: 290 });
        t.tick(10_000);
        t.status({ customIndex: 0, position: 300 });
        t.status({ contentId: t.url(0), ...stuck });
        t.tick(3_000);
        t.status({ playerState: 'idle', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.tick(6_000);
        t.status({ playerState: 'idle', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
        t.tick(6_000);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
      }

      for (const stuck of [
        { playerState: 'idle' as const, position: 0 },
        { playerState: 'buffering' as const, position: 300 },
      ]) {
        it(`stops at the file it was refused (${stuck.playerState} there first) and reloads it there`, async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          const from = t.snaps.length;
          refusedMidPlay(t, stuck);
          await flush();
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 0,
            startTime: 300,
            autoplay: true,
          });
          expect(t.snaps.slice(from).some((s) => s.trackIndex !== 0)).toBe(false);
          expect(t.moves).toEqual([]);
        });
      }

      it("idle at a file's end is no stall: the next file is followed at once", async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 590 });
        t.tick(10_000);
        t.status({ customIndex: 0, position: 599 });
        t.status({ playerState: 'idle', contentId: t.url(0), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(1), position: 0.5 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
      });

      for (const said of ['finished', 'nothing'] as const) {
        it(`a token that ended as a file did (${said} said of its end): the file refused from its start holds the later ones`, async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          t.status({ playerState: 'playing', contentId: t.url(0), position: 590 });
          t.tick(9_000);
          t.status({ customIndex: 0, position: 599 });
          if (said === 'finished') {
            t.status({
              playerState: 'idle',
              idleReason: 'finished',
              contentId: t.url(0),
              position: 0,
            });
          }
          const from = t.snaps.length;
          // Part 2 is retried longer than a move's window, then Part 3, the error on the last.
          t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
          t.tick(10_000);
          t.status({ playerState: 'idle', contentId: t.url(2), position: 0 });
          t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
          t.tick(10_000);
          t.progress(0);
          t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
          await flush();
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 1,
            startTime: 0,
            autoplay: true,
          });
          expect(t.snaps.slice(from).some((s) => s.trackIndex !== 1)).toBe(false);
          expect(t.moves).toEqual([]);
        });
      }

      it("left in a file's last 10 s with no error: its end, a later error reloads the next file's start", async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 585 });
        t.tick(8_000);
        t.status({ customIndex: 0, position: 593 });
        // Idle with no reason 7 s before the end: a file's audio can end that short, so no stall.
        t.status({ playerState: 'idle', contentId: t.url(0), position: 0 });
        t.tick(1_000);
        t.status({ playerState: 'idle', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.tick(6_000);
        t.status({ playerState: 'idle', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
        t.tick(6_000);
        // Part 1 ended there (its audio can end that short): the refusal is Part 2's, from its
        // start, never Part 1 played again from 593.
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 1,
          startTime: 0,
          autoplay: true,
        });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0 });
      });

      it('with no mint due, shows the error at the file it was refused, and the next play loads it there', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        // Refused twice already within the minute, each new token played: no third mint.
        for (let i = 0; i < 2; i++) {
          t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
          t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
          await flush();
        }
        expect(m.asks).toEqual([undefined, true, true]);
        const from = t.snaps.length;
        refusedMidPlay(t, { playerState: 'idle', position: 0 });
        await flush();
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'error', trackIndex: 0, position: 300 });
        expect(t.snaps.slice(from).some((s) => s.trackIndex !== 0)).toBe(false);
        // The receiver holds nothing playable: the next play loads the book again there.
        await t.svc.play();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 300,
          autoplay: true,
        });
      });

      it('a forward jump from the TV remote refused within 15 s reloads the file it was on', async () => {
        // The jump needs bytes the ended token is refused: the receiver skips on and says the
        // error on the last file, with no word on Part 1 between. Part 1 never ran out.
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 95 });
        t.tick(5_000);
        t.status({ customIndex: 0, position: 100 });
        t.tick(2_000);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 100,
          autoplay: true,
        });
      });

      it('refused a few seconds before a file ends, the reload goes to that file where it was', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 590 });
        t.tick(4_000);
        t.status({ customIndex: 0, position: 594 });
        // Refused on Part 1 and on Part 2 after it: the error names the last tried.
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 594 });
      });

      it('a later file it retries longer than a move window still holds the stalled place', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        const from = t.snaps.length;
        t.status({ playerState: 'playing', contentId: t.url(0), position: 290 });
        t.tick(10_000);
        t.status({ customIndex: 0, position: 300 });
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 300 });
        t.tick(3_000);
        t.status({ playerState: 'idle', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.tick(6_000);
        t.status({ playerState: 'idle', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
        // Part 3 retried a while: its ticks, and a status read, are no place meanwhile.
        t.tick(9_000);
        (t.remote.readStatus as jest.Mock).mockResolvedValue({
          playerState: 'buffering',
          contentId: t.url(2),
          position: 0,
          rate: 1,
        });
        t.progress(0);
        await t.svc.refresh();
        t.tick(1_000);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 300,
          autoplay: true,
        });
        expect(t.snaps.slice(from).some((s) => s.trackIndex !== 0)).toBe(false);
        expect(t.moves).toEqual([]);
      });

      /** Playing Part 1 at 300, the receiver buffers there, then goes on to Part 2, buffering. */
      function stallThenSkip(t: ReturnType<typeof setup>) {
        t.status({ playerState: 'playing', contentId: t.url(0), position: 290 });
        t.tick(10_000);
        t.status({ customIndex: 0, position: 300 });
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 300 });
        t.tick(3_000);
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.tick(2_000);
      }

      it("a paused reload refused while the receiver plays a later file pauses it, never playing through this phone's pause", async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        stallThenSkip(t);
        const refuse = refuseLoad(t);
        await t.svc.pause();
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, autoplay: false });
        // The fresh token is refused too, and the receiver's queue plays on into Part 3.
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        jest.mocked(t.remote.readStatus).mockResolvedValue({
          playerState: 'playing',
          contentId: t.url(2),
          position: 1,
          rate: 1,
        });
        refuse(new Error('LOAD_FAILED'));
        await flush();
        await flush();
        expect(t.remote.pause).toHaveBeenCalledTimes(2);
        t.status({ playerState: 'paused', contentId: t.url(2), position: 1.2 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 2 });
      });

      it('a paused file jump refused while the receiver plays a later file pauses it there', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 100, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
        await t.svc.pause();
        t.status({ playerState: 'paused', contentId: t.url(0), position: 100 });
        t.tick(20_000);
        // Both sends of Part 2 are refused, and the receiver's queue plays on into Part 3.
        (t.remote.load as jest.Mock).mockImplementation(async (req: CastQueueLoad) => {
          t.remote.loads.push(req);
          t.status({ playerState: 'idle', idleReason: 'error', contentId: req.items[1].url });
        });
        jest.mocked(t.remote.readStatus).mockImplementation(async () => ({
          playerState: 'playing',
          contentId: t.url(2),
          position: 1,
          rate: 1,
        }));
        const pauses = jest.mocked(t.remote.pause).mock.calls.length;
        await expect(t.svc.skipToTrack(1, 0)).rejects.toThrow('LOAD_REFUSED');
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.pause).toHaveBeenCalledTimes(pauses + 1);
        t.status({ playerState: 'paused', contentId: t.url(2), position: 1.2 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 2 });
      });

      it('a stop from the TV remote while it skips on pauses the book at the stalled place', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        stallThenSkip(t);
        t.status({
          playerState: 'idle',
          idleReason: 'cancelled',
          contentId: t.url(1),
          position: 0,
        });
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'paused',
          trackIndex: 0,
          position: 300,
        });
        await t.svc.play();
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 300 });
      });

      for (const from of ['this phone', 'the TV remote'] as const) {
        it(`a pause from ${from} while it skips on loads the stalled file again there, paused`, async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          stallThenSkip(t);
          const snapsFrom = t.snaps.length;
          if (from === 'this phone') {
            await t.svc.pause();
            // Part 2 stops at once rather than playing on through the mint; its `paused` there
            // is held, never followed.
            expect(t.remote.pause).toHaveBeenCalledTimes(1);
            t.status({ playerState: 'paused', contentId: t.url(1), position: 0 });
          } else {
            t.status({ playerState: 'paused', contentId: t.url(1), position: 0 });
            // The receiver is already paused.
            expect(t.remote.pause).not.toHaveBeenCalled();
          }
          await flush();
          expect(t.remote.stop).not.toHaveBeenCalled();
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 0,
            startTime: 300,
            autoplay: false,
          });
          expect(t.url(0)).toContain('token=CAST1');
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'paused',
            trackIndex: 0,
            position: 300,
          });
          t.status({ playerState: 'paused', contentId: t.url(0), position: 300 });
          t.tick(9_000);
          t.progress(300);
          await flush();
          expect(t.snaps.slice(snapsFrom).some((s) => s.trackIndex !== 0)).toBe(false);
          expect(t.snaps.slice(snapsFrom).some((s) => s.state === 'playing')).toBe(false);
          expect(t.moves).toEqual([]);
          // The receiver holds the stalled file paused there: this phone's play resumes it, and
          // so does the TV remote's.
          const plays = (t.remote.play as jest.Mock).mock.calls.length;
          await t.svc.play();
          expect(t.remote.play).toHaveBeenCalledTimes(plays + 1);
          expect(t.remote.loads).toHaveLength(2);
          t.status({ playerState: 'playing', contentId: t.url(0), position: 300 });
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'playing',
            trackIndex: 0,
            position: 300,
          });
          t.tick(5_000);
          t.status({ playerState: 'paused', contentId: t.url(0), position: 305 });
          t.status({ playerState: 'playing', contentId: t.url(0), position: 305 });
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 0 });
          expect(t.remote.loads).toHaveLength(2);
        });

        it(`a pause from ${from} while it skips on, no token to be had: stopped, paused at the stalled place`, async () => {
          const t = setup({ prepare: failingMint });
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          stallThenSkip(t);
          const snapsFrom = t.snaps.length;
          if (from === 'this phone') await t.svc.pause();
          else t.status({ playerState: 'paused', contentId: t.url(1), position: 0 });
          await flush();
          expect(t.remote.pause).toHaveBeenCalledTimes(from === 'this phone' ? 1 : 0);
          expect(t.remote.stop).toHaveBeenCalledTimes(1);
          // A `paused` there after the stop went out (the receiver's answer to this phone's
          // pause, or the TV remote's said again): no second stop.
          t.status({ playerState: 'paused', contentId: t.url(1), position: 0 });
          await flush();
          expect(t.remote.stop).toHaveBeenCalledTimes(1);
          expect(t.remote.loads).toHaveLength(1);
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'paused',
            trackIndex: 0,
            position: 300,
          });
          t.status({
            playerState: 'idle',
            idleReason: 'cancelled',
            contentId: t.url(1),
            position: 0,
          });
          // Never followed on to Part 2 once the hold ends.
          t.tick(9_000);
          t.progress(0);
          await flush();
          expect(
            t.snaps.slice(snapsFrom).some((s) => s.trackIndex !== 0 || s.position !== 300),
          ).toBe(false);
          expect(t.moves).toEqual([]);
          await t.svc.play();
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 0,
            startTime: 300,
            autoplay: true,
          });
        });
      }

      it("a second pause while the first one's token is minted loads the stalled file once", async () => {
        const m = minting({ hold: true });
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        stallThenSkip(t);
        await t.svc.pause();
        await flush();
        // A second pause from this phone while that token is on its way.
        t.tick(1_000);
        await t.svc.pause();
        m.release();
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads).toHaveLength(2);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 300,
          autoplay: false,
        });
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'paused',
          trackIndex: 0,
          position: 300,
        });
      });

      it("a play while the paused reload's token is minted loads the stalled file playing", async () => {
        const m = minting({ hold: true });
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        stallThenSkip(t);
        await t.svc.pause();
        await flush();
        const snapsFrom = t.snaps.length;
        t.tick(1_000);
        await t.svc.play();
        // Shown playing while the receiver takes it, or the store's stall watchdog would fire.
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'playing',
          trackIndex: 0,
          position: 300,
        });
        m.release();
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads).toHaveLength(2);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 300,
          autoplay: true,
        });
        t.status({ playerState: 'playing', contentId: t.url(0), position: 300 });
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'playing',
          trackIndex: 0,
          position: 300,
        });
        expect(t.snaps.slice(snapsFrom).some((s) => s.trackIndex !== 0)).toBe(false);
        expect(t.moves).toEqual([]);
      });

      it("a play while the paused reload's token is minted, then the mint fails: an error", async () => {
        let fail: (err: Error) => void = () => {};
        const prepare: PrepareCast = async (tracks, book, opts) => {
          if (opts?.freshToken) {
            await new Promise<void>((_resolve, reject) => {
              fail = reject;
            });
          }
          return { items: buildCastItems(tracks, book, urls, false) };
        };
        const t = setup({ prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        stallThenSkip(t);
        await t.svc.pause();
        await flush();
        await t.svc.play();
        fail(new Error('offline'));
        await flush();
        expect(t.remote.stop).toHaveBeenCalledTimes(1);
        expect(t.remote.loads).toHaveLength(1);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'error', trackIndex: 0, position: 300 });
      });

      for (const from of ['this phone', 'the TV remote'] as const) {
        it(`a play from the TV remote while the paused reload's token is minted (${from} paused) loads the stalled file playing`, async () => {
          const m = minting({ hold: true });
          const t = setup({ prepare: m.prepare });
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          stallThenSkip(t);
          if (from === 'this phone') {
            await t.svc.pause();
            // A `playing` the receiver sent before this phone's pause reached it: no play.
            t.status({ playerState: 'playing', contentId: t.url(1), position: 1 });
            expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 0 });
          }
          t.status({ playerState: 'paused', contentId: t.url(1), position: 1 });
          await flush();
          const snapsFrom = t.snaps.length;
          t.tick(1_000);
          t.status({ playerState: 'playing', contentId: t.url(1), position: 1 });
          // Shown playing while the receiver takes it, as this phone's play then is.
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'playing',
            trackIndex: 0,
            position: 300,
          });
          m.release();
          await flush();
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads).toHaveLength(2);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 0,
            startTime: 300,
            autoplay: true,
          });
          t.status({ playerState: 'playing', contentId: t.url(0), position: 300 });
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'playing',
            trackIndex: 0,
            position: 300,
          });
          expect(t.snaps.slice(snapsFrom).some((s) => s.trackIndex !== 0)).toBe(false);
          expect(t.moves).toEqual([]);
        });
      }

      it("a second pause while the paused reload's token is minted: a `playing` from before them is no play", async () => {
        const m = minting({ hold: true });
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        stallThenSkip(t);
        await t.svc.pause();
        // The snapshot shows the reload `paused` already: the receiver's state is still to say.
        await t.svc.pause();
        t.status({ playerState: 'playing', contentId: t.url(1), position: 1 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 0 });
        m.release();
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 300,
          autoplay: false,
        });
      });

      it("the receiver skipping on past an error while the paused reload's token is minted: its `playing` there is no play", async () => {
        const m = minting({ hold: true });
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        stallThenSkip(t);
        await t.svc.pause();
        t.status({ playerState: 'paused', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 0 });
        m.release();
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 300,
          autoplay: false,
        });
      });

      it('run on unsettled from 5 s short of the end: no hold, an error after reloads the next file', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 590 });
        t.tick(5_000);
        t.status({ customIndex: 0, position: 595 });
        // Part 1's audio ended there: Part 2 is the book's place at once, not held.
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0 });
        // Part 2 refused from its start: the error reloads it there, not Part 1 at 595.
        t.tick(6_000);
        t.status({ playerState: 'idle', contentId: t.url(2), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
        t.tick(6_000);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 1,
          startTime: 0,
          autoplay: true,
        });
      });

      it('a file whose audio ends 5 s short, the next one played: followed at once', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 590 });
        t.tick(5_000);
        t.status({ customIndex: 0, position: 595 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.tick(1_000);
        t.status({ playerState: 'playing', contentId: t.url(1), position: 0.5 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
        t.tick(1_000);
        t.status({ customIndex: 1, position: 1.5 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 1.5 });
      });

      for (const at of [599, 595]) {
        it(`buffering ${600 - at} s before a file's end, then the next file: followed at once`, async () => {
          const t = setup();
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          t.status({ playerState: 'playing', contentId: t.url(0), position: at - 9 });
          t.tick(9_000);
          t.status({ customIndex: 0, position: at });
          t.status({ playerState: 'buffering', contentId: t.url(0), position: at });
          t.tick(1_000);
          t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
          t.status({ playerState: 'playing', contentId: t.url(1), position: 0.5 });
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
          t.tick(1_000);
          t.status({ customIndex: 1, position: 1.5 });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 1.5 });
        });
      }

      it('buffering mid-file, then the next file played: still held for a move window', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 580 });
        t.tick(5_000);
        t.status({ customIndex: 0, position: 585 });
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 585 });
        t.tick(1_000);
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(1), position: 0.5 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 585 });
      });

      describe('run on to the next file unsettled from mid-file', () => {
        /** Playing Part 1 at 300, the receiver goes straight on to Part 2, buffering. */
        function runOn(t: ReturnType<typeof setup>) {
          t.status({ playerState: 'playing', contentId: t.url(0), position: 290 });
          t.tick(10_000);
          t.status({ customIndex: 0, position: 300 });
          t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        }

        it('keeps showing the file it left until the error, which reloads it there', async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          const from = t.snaps.length;
          runOn(t);
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 300 });
          t.tick(1_000);
          t.progress(0);
          t.tick(5_000);
          t.status({ playerState: 'idle', contentId: t.url(2), position: 0 });
          t.status({ playerState: 'buffering', contentId: t.url(2), position: 0 });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 300 });
          t.tick(6_000);
          t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
          await flush();
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 0,
            startTime: 300,
            autoplay: true,
          });
          expect(t.snaps.slice(from).some((s) => s.trackIndex !== 0)).toBe(false);
          expect(t.moves).toEqual([]);
        });

        it("the receiver's play at the next file's start is followed once it plays on there", async () => {
          // The TV remote's next. A `playing` at the start alone is no proof: a refused receiver
          // says one there before a buffer it never leaves.
          const t = setup();
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          runOn(t);
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 300 });
          t.tick(1_000);
          t.status({ playerState: 'playing', contentId: t.url(1), position: 0.5 });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 300 });
          t.tick(2_000);
          t.status({ playerState: 'playing', contentId: t.url(1), position: 2.5 });
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'playing',
            trackIndex: 1,
            position: 2.5,
          });
          expect(t.remote.loads).toHaveLength(1);
        });

        it('its ticks moving on in the next file read its status, whose play ends the hold', async () => {
          const t = setup();
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          runOn(t);
          // Its `playing` there never reached the phone.
          (t.remote.readStatus as jest.Mock).mockResolvedValue({
            playerState: 'playing',
            contentId: t.url(1),
            position: 3,
            rate: 1,
          });
          jest.mocked(t.remote.readStatus).mockResolvedValueOnce({
            playerState: 'playing',
            contentId: t.url(1),
            position: 1,
            rate: 1,
          });
          t.tick(1_000);
          t.progress(1);
          await flush();
          expect(t.remote.readStatus).toHaveBeenCalled();
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 300 });
          t.tick(2_000);
          t.progress(3);
          await flush();
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'playing',
            trackIndex: 1,
            position: 3,
          });
          expect(t.moves).toEqual([]);
        });

        it('a pause from this phone meanwhile loads the file it left again there, paused', async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          runOn(t);
          await t.svc.pause();
          await flush();
          expect(t.remote.pause).toHaveBeenCalledTimes(1);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 0,
            startTime: 300,
            autoplay: false,
          });
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'paused',
            trackIndex: 0,
            position: 300,
          });
        });
      });

      describe('as a Pixel 6a and a Default Media Receiver reported it (fe-cast verify)', () => {
        /** Four Parts of 90 s. While the receiver loads its next item (`extendedStatus` LOADING)
         * the Android SDK names that item, idle with no reason, at the time of the item it left
         * (refused or ended), and the receiver's first `playing` on it can still carry that time.
         * A receiver refused mid-file sends nothing while it retries: the SDK's ticks count on. */
        const FOUR: PlaybackTrack[] = [0, 1, 2, 3].map((i) => ({
          id: `2:A/B/0${i}.mp3`,
          url: `local-${i}`,
          title: 'Book',
          duration: 90,
        }));

        /** Part `index + 1` loaded and playing from its start, `at` seconds in by its last status,
         * and ticking on to `to` seconds. */
        async function playingFour(
          t: ReturnType<typeof setup>,
          index: number,
          at: number,
          to: number,
        ) {
          await t.svc.load(FOUR, index, 0, [], BOOK);
          await t.svc.play();
          t.status({ playerState: 'playing', contentId: t.url(index), position: 0.3 });
          t.tick(at * 1_000);
          t.status({ playerState: 'playing', contentId: t.url(index), position: at });
          for (let s = Math.ceil(at); s <= to; s++) {
            t.tick(1_000);
            t.status({ customIndex: index, position: s });
          }
          return [0, 1, 2, 3].map((i) => t.url(i));
        }

        /** The refused Part `index + 1` loaded again at `time` with a newly minted token, playing,
         * and every snapshot since `from` showing it held there, never a move. */
        function expectReloadedHeld(
          t: ReturnType<typeof setup>,
          m: ReturnType<typeof minting>,
          from: number,
          index: number,
          time: number,
        ) {
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads).toHaveLength(2);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: index,
            startTime: time,
            autoplay: true,
          });
          const shown = t.snaps.slice(from).map((s) => [s.trackIndex, s.position]);
          expect(shown).toEqual(shown.map(() => [index, time]));
          expect(t.moves).toEqual([]);
        }

        it('r1a: Part 2 refused at 53.1 s, the later files too: Part 2 is reloaded there, never Part 3', async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const old = await playingFour(t, 1, 45, 61);
          const from = t.snaps.length;
          t.status({ playerState: 'idle', contentId: old[2], position: 53.1 });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 53.1 });
          t.status({ playerState: 'playing', contentId: old[2], position: 53.1 });
          t.status({ playerState: 'idle', contentId: old[3], position: 0 });
          t.status({ playerState: 'buffering', contentId: old[3], position: 0 });
          t.status({ playerState: 'idle', idleReason: 'error', contentId: old[3], position: 0 });
          await flush();
          expectReloadedHeld(t, m, from, 1, 53.1);
          t.status({ playerState: 'playing', contentId: t.url(1), position: 53.1 });
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'playing',
            trackIndex: 1,
            position: 53.1,
          });
        });

        it('r1b: Part 3 refused at 66.5 s, Part 4 retried a while: held at Part 3 until the error reloads it there', async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const old = await playingFour(t, 2, 60, 70);
          const from = t.snaps.length;
          t.status({ playerState: 'idle', contentId: old[3], position: 66.5 });
          t.status({ playerState: 'buffering', contentId: old[3], position: 0 });
          t.status({ playerState: 'playing', contentId: old[3], position: 0 });
          t.status({ playerState: 'buffering', contentId: old[3], position: 0 });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 66.5 });
          t.tick(33_000);
          t.status({ playerState: 'idle', idleReason: 'error', contentId: old[3], position: 0 });
          await flush();
          expectReloadedHeld(t, m, from, 2, 66.5);
        });

        it('r1c: Part 2 refused at 28.5 s, Part 4 buffering for good: Part 2 is reloaded there at once', async () => {
          // ccraw 21:36:27.390-21:36:28.041, then nothing for two minutes.
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const old = await playingFour(t, 1, 24.4, 51);
          const from = t.snaps.length;
          t.status({ playerState: 'idle', contentId: old[2], position: 28.5 });
          t.status({ playerState: 'playing', contentId: old[2], position: 28.5 });
          t.status({ playerState: 'idle', contentId: old[3], position: 0 });
          t.status({ playerState: 'buffering', contentId: old[3], position: 0 });
          t.status({ playerState: 'playing', contentId: old[3], position: 0 });
          t.status({ playerState: 'buffering', contentId: old[3], position: 0 });
          await flush();
          expectReloadedHeld(t, m, from, 1, 28.5);
        });

        it('p1c: Part 3 refused from its start, Part 4 playable: Part 3 is reloaded, never skipped', async () => {
          // ccraw 21:59:05.936-21:59:14.255: Part 2 ends, Part 3 is refused, Part 4 plays.
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const old = await playingFour(t, 1, 80.9, 89);
          t.status({ playerState: 'idle', contentId: old[2], position: 0 });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0 });
          const from = t.snaps.length;
          t.status({ playerState: 'idle', contentId: old[3], position: 0 });
          t.status({ playerState: 'buffering', contentId: old[3], position: 0 });
          t.status({ playerState: 'playing', contentId: old[3], position: 0 });
          await flush();
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads).toHaveLength(2);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 2,
            startTime: 0,
            autoplay: true,
          });
          // Its ticks from then on are Part 3's, as reloaded.
          t.tick(9_000);
          t.progress(9);
          await flush();
          expect(t.snaps.slice(from).every((s) => s.trackIndex === 2)).toBe(true);
          expect(t.moves).toEqual([]);
        });

        for (const said of ['its error', 'idle, then a `playing` on Part 3 at its time'] as const) {
          it(`Part 2 refused at 28.5 s, said on Part 2 itself (${said}): reloaded at 28.5, not the ticks`, async () => {
            const m = minting();
            const t = setup({ prepare: m.prepare });
            const old = await playingFour(t, 1, 24.4, 51);
            if (said === 'its error') {
              t.status({
                playerState: 'idle',
                idleReason: 'error',
                contentId: old[1],
                position: 28.5,
              });
            } else {
              t.status({ playerState: 'idle', contentId: old[1], position: 28.5 });
              t.status({ playerState: 'playing', contentId: old[2], position: 28.5 });
            }
            await flush();
            expect(m.asks).toEqual([undefined, true]);
            expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 28.5 });
            expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 28.5 });
            expect(t.moves).toEqual([]);
          });
        }

        it("p1c: the hold shows the book playing, and the phone's play reloads the refused file", async () => {
          // A Play tap while the TV was on Part 4 played Part 4 and ended in "Playback stopped".
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const old = await playingFour(t, 1, 80.9, 89);
          const from = t.snaps.length;
          t.status({ playerState: 'idle', contentId: old[2], position: 0 });
          t.status({ playerState: 'idle', contentId: old[3], position: 0 });
          t.status({ playerState: 'buffering', contentId: old[3], position: 0 });
          expect(t.snaps.slice(from).every((s) => s.state === 'playing')).toBe(true);
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0 });
          const plays = (t.remote.play as jest.Mock).mock.calls.length;
          await t.svc.play();
          await flush();
          expect(t.remote.play).toHaveBeenCalledTimes(plays);
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 2,
            startTime: 0,
            autoplay: true,
          });
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 2 });
        });

        it('a later file that never plays and never errs: the stalled file is reloaded once the hold runs out', async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const old = await playingFour(t, 1, 24.4, 30);
          t.status({ playerState: 'idle', contentId: old[2], position: 28.5 });
          t.status({ playerState: 'buffering', contentId: old[2], position: 0 });
          t.tick(30_000);
          await flush();
          expect(t.remote.loads).toHaveLength(1);
          (t.remote.readStatus as jest.Mock).mockResolvedValue({
            playerState: 'buffering',
            contentId: old[2],
            position: 0,
            rate: 1,
          });
          t.tick(31_000);
          jest.advanceTimersByTime(61_000);
          await flush();
          expect(t.remote.readStatus).toHaveBeenCalled();
          expect(m.asks).toEqual([undefined, true]);
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 1,
            startTime: 28.5,
            autoplay: true,
          });
        });

        it("the TV remote's pause while the held file's token is minted loads it paused", async () => {
          const m = minting({ hold: true });
          const t = setup({ prepare: m.prepare });
          const old = await playingFour(t, 1, 45, 61);
          t.status({ playerState: 'idle', contentId: old[2], position: 53.1 });
          t.status({ playerState: 'playing', contentId: old[2], position: 53.1 });
          t.status({ playerState: 'idle', contentId: old[3], position: 0 });
          await flush();
          expect(m.asks).toEqual([undefined, true]);
          // Part 4 plays on through the mint; the listener pauses it on the TV.
          t.status({ playerState: 'paused', contentId: old[3], position: 1 });
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 1 });
          m.release();
          await flush();
          expect(t.remote.loads.at(-1)).toMatchObject({
            startIndex: 1,
            startTime: 53.1,
            autoplay: false,
          });
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'paused',
            trackIndex: 1,
            position: 53.1,
          });
        });

        it('a later file seen playing for real is followed when the hold runs out, ticks or not', async () => {
          // The TV remote's next while Part 1 buffered; no tick or status comes after.
          const t = setup();
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
          t.status({ playerState: 'buffering', contentId: t.url(0), position: 100 });
          t.status({ playerState: 'playing', contentId: t.url(1), position: 0.5 });
          t.tick(3_000);
          t.status({ playerState: 'playing', contentId: t.url(1), position: 3.5 });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 100 });
          (t.remote.readStatus as jest.Mock).mockResolvedValue({
            playerState: 'playing',
            contentId: t.url(1),
            position: 9.5,
            rate: 1,
          });
          t.tick(6_000);
          jest.advanceTimersByTime(9_000);
          await flush();
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
          expect(t.remote.loads).toHaveLength(1);
        });

        it("a held file's mint that fails late keeps the book where it was held", async () => {
          let fail: () => void = () => {};
          const prepare: PrepareCast = async (tracks, book, opts) => {
            if (opts?.freshToken) {
              await new Promise<void>((resolve) => {
                fail = resolve;
              });
              throw new Error('offline');
            }
            return { items: buildCastItems(tracks, book, urls, false) };
          };
          const t = setup({ prepare });
          const old = await playingFour(t, 1, 45, 61);
          t.status({ playerState: 'idle', contentId: old[2], position: 53.1 });
          t.status({ playerState: 'playing', contentId: old[2], position: 53.1 });
          t.status({ playerState: 'idle', contentId: old[3], position: 0 });
          await flush();
          t.tick(12_000);
          fail();
          await flush();
          expect(t.remote.stop).toHaveBeenCalled();
          // The receiver's answer to that stop, well after the reload began.
          t.status({
            playerState: 'idle',
            idleReason: 'cancelled',
            contentId: old[3],
            position: 12,
          });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 53.1 });
          await t.svc.play();
          expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 53.1 });
          expect(t.moves).toEqual([]);
        });

        it("a run-on whose first play carries the file's time and then plays on (the TV remote's next mid-file) is followed, never reloaded", async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          const old = await playingFour(t, 1, 45, 50);
          t.status({ playerState: 'idle', contentId: old[2], position: 50 });
          t.status({ playerState: 'playing', contentId: old[2], position: 50 });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 50 });
          (t.remote.readStatus as jest.Mock).mockResolvedValue({
            playerState: 'playing',
            contentId: old[2],
            position: 3,
            rate: 1,
          });
          for (let s = 1; s <= 3; s++) {
            t.tick(1_000);
            t.progress(s);
            await flush();
          }
          await flush();
          expect(m.asks).toEqual([undefined]);
          expect(t.remote.loads).toHaveLength(1);
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 2 });
        });

        it("an idle on an earlier file (the TV remote's previous) is reported as the listener's move", async () => {
          const t = setup();
          const old = await playingFour(t, 1, 45, 50);
          t.status({ playerState: 'idle', contentId: old[0], position: 0 });
          t.status({ playerState: 'buffering', contentId: old[0], position: 0 });
          t.status({ playerState: 'playing', contentId: old[0], position: 0.5 });
          expect(t.moves).toEqual([[0, 0]]);
        });
      });

      it("a file whose audio ends short of the server's length goes on to the next at once", async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 590 });
        t.tick(6_000);
        t.status({ customIndex: 0, position: 596 });
        t.tick(1_000);
        // Part 1's audio ends at 597 of the 600 the server measured.
        t.status({ playerState: 'idle', contentId: t.url(0), position: 0 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(1), position: 0.5 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
      });
    });

    describe('a refused queue and its re-send', () => {
      it('a load rejected after the receiver erred on it shows the error when no mint is due', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        // Reloaded with CAST1, which never played: no mint is due within the minute.
        expect(m.asks).toEqual([undefined, true]);
        const refuse = refuseLoad(t);
        const jump = t.svc.skipToTrack(2, 10);
        await flush();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
          playerState: 'idle',
          idleReason: 'error',
          contentId: t.url(2),
          position: 0,
          rate: 1,
        });
        refuse(new Error('LOAD_FAILED'));
        await expect(jump).rejects.toThrow('LOAD_REFUSED');
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'error', trackIndex: 2, position: 10 });
      });

      /** A book load the SDK rejects after the receiver erred on it, sent again with a new token
       * and rejected the same way; `read` is the receiver's status after that. */
      async function rejectedTwice(read: Partial<CastMediaStatus> | null) {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        const first = refuseLoad(t);
        const second = refuseLoad(t);
        const loading = t.svc.load(TRACKS, 0, 0, [], BOOK);
        // Settled at once: the rejection is the test's to expect.
        const outcome = loading.then(
          () => 'stands',
          (err: Error) => err.message,
        );
        await flush();
        const erred = { playerState: 'idle', idleReason: 'error', position: 0 } as const;
        t.status({ ...erred, contentId: t.url(0) });
        first(new Error('LOAD_FAILED'));
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        t.status({ ...erred, contentId: t.url(0) });
        (t.remote.readStatus as jest.Mock).mockResolvedValueOnce(
          read && { position: 0, rate: 1, contentId: t.url(1), ...read },
        );
        second(new Error('LOAD_FAILED'));
        const result = await outcome;
        await flush();
        return { t, result };
      }

      it('a book load rejected to the end fails when the receiver holds nothing: back to the phone', async () => {
        // A file it can't play or find, or a token refused to the end: an error on the TV is no
        // place for the book, the phone plays it (`RoutedPlaybackService`).
        const idle = await rejectedTwice({ playerState: 'idle', idleReason: 'error' });
        expect(idle.result).toBe('LOAD_FAILED');
        // No media at all (or the read timed out).
        expect((await rejectedTwice(null)).result).toBe('LOAD_FAILED');
      });

      it('a book load rejected to the end stands when the receiver went on to a later file', async () => {
        const { t, result } = await rejectedTwice({ playerState: 'playing', position: 2 });
        expect(result).toBe('stands');
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
      });

      it('a play after a confirmed refusal-and-skip reloads the file the TV played', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        const first = holdLoad(t);
        const second = holdLoad(t);
        const loading = t.svc.load(TRACKS, 0, 20, [], BOOK);
        await flush();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        first();
        await flush();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
          playerState: 'playing',
          contentId: t.url(1),
          position: 2,
          rate: 1,
        });
        second();
        await loading;
        await flush();
        // It shows the file the receiver went on to (it plays that one).
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
        // That media stops. Play resumes the file the receiver confirmed.
        t.status(null);
        await t.svc.play();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 1,
          startTime: 2,
          autoplay: true,
        });
      });

      it("the old token's statuses while the queue is sent again with a new one move no place", async () => {
        const m = minting({ hold: true });
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 1, 0, [], BOOK);
        await t.svc.play();
        const old = [0, 1, 2].map((i) => t.url(i));
        t.status({ playerState: 'playing', contentId: old[1], position: 40 });
        t.tick(2_000);
        t.status({ customIndex: 1, position: 42 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: old[1], position: 0 });
        const from = t.snaps.length;
        // While the token is minted, the receiver plays on into its cached Part 3.
        t.status({ playerState: 'playing', customIndex: 2, contentId: old[2], position: 0 });
        t.progress(1);
        m.release();
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        expect(t.url(1)).toContain('token=CAST1');
        // The queue answered; the old one's statuses can still come before the new one lands.
        t.status({ playerState: 'playing', customIndex: 2, contentId: old[2], position: 2 });
        t.status({ playerState: 'playing', contentId: t.url(1), position: 42 });
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'playing',
          trackIndex: 1,
          position: 42,
        });
        expect(t.snaps.slice(from).some((s) => s.trackIndex !== 1)).toBe(false);
      });

      it("a status read answering while a file jump's queue is out is no place", async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 10 });
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(2, 0);
        await flush();
        (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
          playerState: 'playing',
          contentId: t.url(0),
          position: 11,
          rate: 1,
        });
        await t.svc.refresh();
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0 });
        answer();
        await jump;
      });

      it('a seek the receiver took unseen, then a file jump: the media both replace is no refusal', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 300 });
        await t.svc.seekTo(100);
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(0, 0);
        await flush();
        // The seek took (no status said so), and that media plays on until the queue lands.
        t.status({ playerState: 'playing', contentId: t.url(2), position: 101 });
        answer();
        await jump;
        await flush();
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(2);
      });

      it('a new token whose play came while a file jump was in flight is a good one', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        const answer = holdLoad(t);
        const jump = t.svc.skipToTrack(1, 0);
        await flush();
        // Landed paused, then played, both before the load answered.
        t.status({ playerState: 'paused', contentId: t.url(1), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(1), position: 0 });
        answer();
        await jump;
        t.tick(5_000);
        // The server ended CAST1 in turn: its refusal mints at once.
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(1), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined, true, true]);
      });

      it('two books refused in turn each keep their own limit', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        const other = { ...BOOK, path: 'A/C' };
        (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
        await t.svc.load(TRACKS, 0, 0, [], other);
        expect(m.asks).toEqual([undefined, true, undefined, true]);
        // The first book again within the minute: its own limit still holds.
        (t.remote.load as jest.Mock).mockRejectedValueOnce(new Error('LOAD_FAILED'));
        await expect(t.svc.load(TRACKS, 0, 0, [], BOOK)).rejects.toThrow('LOAD_FAILED');
        expect(m.asks).toEqual([undefined, true, undefined, true, undefined]);
      });

      it('a load the receiver never answers, refused while it was out, is sent again with a new token', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        holdLoad(t); // never answered
        const jump = t.svc.skipToTrack(2, 0);
        await flush();
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        jest.advanceTimersByTime(20_000);
        await jump;
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 2, startTime: 0 });
        expect(t.url(2)).toContain('token=CAST1');
      });

      it('a load the receiver never answers, with no error, is taken as answered', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        holdLoad(t);
        const loading = t.svc.load(TRACKS, 1, 30, [], BOOK);
        await flush();
        jest.advanceTimersByTime(19_999);
        await flush();
        expect(t.svc.getSnapshot().state).not.toBe('ready');
        jest.advanceTimersByTime(1);
        await loading;
        expect(m.asks).toEqual([undefined]);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'ready', trackIndex: 1, position: 30 });
      });

      it('a load never answered whose landing the receiver played keeps playing', async () => {
        const t = setup();
        holdLoad(t); // never answered
        const loading = t.svc.load(TRACKS, 1, 30, [], BOOK);
        await flush();
        await t.svc.play();
        t.status({ playerState: 'paused', contentId: t.url(1), position: 30 });
        t.status({ playerState: 'playing', contentId: t.url(1), position: 30 });
        t.tick(10_000);
        t.status({ customIndex: 1, position: 40 });
        jest.advanceTimersByTime(20_000);
        await loading;
        // A `ready` here would read to the store as a start that never played (its watchdog).
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'playing',
          trackIndex: 1,
          position: 40,
        });
      });
    });

    describe('a load the receiver never answers', () => {
      it('a reload it neither answers nor lands is handed to the stall watchdog', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        holdLoad(t); // the reload, never answered
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(t.remote.loads).toHaveLength(2);
        expect(t.svc.getSnapshot().state).toBe('playing');
        jest.advanceTimersByTime(20_000);
        await flush();
        // `playing` was this phone's word alone: as `loading`, the store's watchdog offers a Retry.
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'loading', trackIndex: 0, position: 5 });
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        expect(t.svc.getSnapshot().state).toBe('playing');
      });

      it('a reload it never answers but plays stays playing', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        holdLoad(t);
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        jest.advanceTimersByTime(20_000);
        await flush();
        expect(t.svc.getSnapshot().state).toBe('playing');
        expect(t.snaps.some((s) => s.state === 'loading')).toBe(false);
      });

      it('a reload it answers and then never says a word about is handed to the stall watchdog', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(t.remote.loads).toHaveLength(2);
        expect(t.svc.getSnapshot().state).toBe('playing');
        jest.advanceTimersByTime(19_999);
        expect(t.svc.getSnapshot().state).toBe('playing');
        jest.advanceTimersByTime(1);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'loading', trackIndex: 0, position: 5 });
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        expect(t.svc.getSnapshot().state).toBe('playing');
      });

      it('a reload it answers and then only ticks its 0 on the way is handed to the watchdog', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        // The Android SDK answers before the receiver has the file: its 0 is no word on the load.
        t.progress(0);
        jest.advanceTimersByTime(20_000);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'loading', trackIndex: 0, position: 5 });
      });

      it('a reload it answers and then buffers is not handed to the watchdog', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 5 });
        jest.advanceTimersByTime(20_000);
        expect(t.svc.getSnapshot().state).toBe('playing');
        expect(t.snaps.some((s) => s.state === 'loading')).toBe(false);
      });

      // fe#558: the receiver still holds the media the queue replaces (another book, the file
      // before), which no play, seek or speed of this book is sent to.
      /** The first book playing, then a second's queue never answered within the wait. */
      async function neverAnswered() {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], { ...BOOK, path: 'Other' });
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        holdLoad(t);
        const loading = t.svc.load(TRACKS, 1, 30, [], BOOK);
        await flush();
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await loading;
        jest.mocked(t.remote.play).mockClear();
        jest.mocked(t.remote.setRate).mockClear();
        return t;
      }

      it('sends no play, speed or seek to the media it replaces', async () => {
        const t = await neverAnswered();
        await t.svc.setRate(1.5);
        await t.svc.play();
        await t.svc.play();
        expect(t.remote.play).not.toHaveBeenCalled();
        expect(t.remote.setRate).not.toHaveBeenCalled();
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 30, rate: 1.5 });
        // A seek sends the queue again there, at that speed.
        const loads = t.remote.loads.length;
        await t.svc.seekTo(40);
        expect(t.remote.seek).not.toHaveBeenCalled();
        expect(t.remote.loads).toHaveLength(loads + 1);
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 40, rate: 1.5 });
      });

      it('landing within the hold it takes the speed, and is played once', async () => {
        const t = await neverAnswered();
        await t.svc.setRate(1.5);
        await t.svc.play();
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 30 });
        t.status({ playerState: 'paused', contentId: t.url(1), position: 30 });
        await flush();
        expect(t.remote.setRate).toHaveBeenCalledTimes(1);
        expect(t.remote.setRate).toHaveBeenCalledWith(1.5);
        expect(t.remote.play).toHaveBeenCalledTimes(1);
        t.status({ playerState: 'playing', contentId: t.url(1), position: 31 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
        // Landed: its controls reach it again.
        await t.svc.pause();
        await t.svc.play();
        await t.svc.seekTo(40);
        expect(t.remote.play).toHaveBeenCalledTimes(2);
        expect(t.remote.seek).toHaveBeenCalledWith(40);
      });

      it('landing long after the held play it stays paused', async () => {
        const t = await neverAnswered();
        await t.svc.play();
        t.tick(6_000); // past `PLAY_HOLD_MS` since the queue was sent
        t.status({ playerState: 'paused', contentId: t.url(1), position: 30 });
        await flush();
        expect(t.remote.play).not.toHaveBeenCalled();
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 1 });
      });

      it('a play pressed past the hold loads it again there', async () => {
        const t = await neverAnswered();
        t.tick(6_000);
        const loads = t.remote.loads.length;
        await t.svc.play();
        expect(t.remote.play).not.toHaveBeenCalled();
        expect(t.remote.loads).toHaveLength(loads + 1);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 1,
          startTime: 30,
          autoplay: true,
        });
      });

      /** The book playing, then a file jump (sent playing or paused) with its load held. */
      async function jumpHeld(playing: boolean, to = 2, at = 0) {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        if (playing) await t.svc.play();
        t.status({ playerState: playing ? 'playing' : 'paused', contentId: t.url(0), position: 5 });
        holdLoad(t);
        const jump = t.svc.skipToTrack(to, at);
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({ autoplay: playing });
        jest.mocked(t.remote.play).mockClear();
        return { t, jump };
      }

      /** The book playing, a file jump never answered, and the file it left followed (20 s). */
      async function jumpFollowedOff(to: number, at = 0) {
        const { t, jump } = await jumpHeld(true, to, at);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        t.status({ playerState: 'playing', contentId: t.url(0), position: 26 });
        t.moves.length = 0;
        return t;
      }

      it('a play held for it goes only as it lands', async () => {
        const { t, jump } = await jumpHeld(false);
        await t.svc.play();
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        expect(t.remote.play).not.toHaveBeenCalled();
        t.status({ playerState: 'paused', contentId: t.url(2), position: 0 });
        expect(t.remote.play).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['while it was out', true],
        ['after the wait', false],
      ])('a pause asked %s pauses it as it lands playing', async (_when, early) => {
        const { t, jump } = await jumpHeld(true);
        if (early) await t.svc.pause();
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        if (!early) await t.svc.pause();
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
        t.tick(10_000);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        expect(t.remote.pause).toHaveBeenCalledTimes(2);
        t.status({ playerState: 'paused', contentId: t.url(2), position: 0.5 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 2 });
        expect(t.remote.play).not.toHaveBeenCalled();
      });

      it('a pause owed to it stands over the pause of the file it replaces', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        await t.svc.pause();
        // The file before: still playing as the pause went out, then its answer to it.
        t.status({ playerState: 'playing', contentId: t.url(0), position: 6 });
        t.status({ playerState: 'paused', contentId: t.url(0), position: 6.5 });
        t.status({ playerState: 'paused', contentId: t.url(0), position: 6.5 });
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
        t.tick(10_000);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        expect(t.remote.pause).toHaveBeenCalledTimes(2);
        t.status({ playerState: 'paused', contentId: t.url(2), position: 0.5 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 2 });
      });

      it('a pause owed to it is over once the TV remote plays the file it replaces', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        await t.svc.pause();
        t.status({ playerState: 'paused', contentId: t.url(0), position: 6.5 });
        t.tick(10_000);
        t.status({ playerState: 'playing', contentId: t.url(0), position: 6.5 });
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
        t.tick(10_000);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 2 });
      });

      it('a pause owed to it stands over the pause of the book it replaces', async () => {
        const t = await neverAnswered();
        const other = t.remote.loads[0].book;
        t.tick(6_000);
        holdLoad(t); // sent again, playing, and never answered either
        const playing = t.svc.play();
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, autoplay: true });
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await playing;
        await t.svc.pause();
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
        t.status({ playerState: 'paused', contentId: t.url(0), position: 5, book: other });
        t.tick(5_000);
        t.status({ playerState: 'playing', contentId: t.url(1), position: 30, book: BOOK });
        expect(t.remote.pause).toHaveBeenCalledTimes(2);
        t.status({ playerState: 'paused', contentId: t.url(1), position: 30, book: BOOK });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 1, position: 30 });
      });

      it('a seek made well into its wait leaves the play held for its landing', async () => {
        const { t, jump } = await jumpHeld(false);
        t.tick(10_000);
        await t.svc.seekTo(40);
        await t.svc.play();
        t.tick(10_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        await t.svc.play();
        expect(t.remote.play).not.toHaveBeenCalled();
        t.status({ playerState: 'paused', contentId: t.url(2), position: 40 });
        expect(t.remote.play).toHaveBeenCalledTimes(1);
      });

      it('a play is held for the queue sent last, however long one before it is out', async () => {
        const { t } = await jumpHeld(false);
        t.tick(15_000);
        jest.advanceTimersByTime(15_000);
        holdLoad(t);
        void t.svc.skipToTrack(1, 0);
        await flush();
        t.tick(5_000);
        jest.advanceTimersByTime(5_000); // the first one's wait ran out
        await flush();
        t.tick(6_000);
        await t.svc.play();
        expect(t.remote.play).not.toHaveBeenCalled();
        t.tick(9_000);
        jest.advanceTimersByTime(15_000);
        await flush();
        expect(t.remote.play).not.toHaveBeenCalled();
        t.status({ playerState: 'paused', contentId: t.url(1), position: 0 });
        expect(t.remote.play).toHaveBeenCalledTimes(1);
      });

      it('the stop of the file it replaces, as it is taken at last, is no stop of the book', async () => {
        const { t, jump } = await jumpHeld(false);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        await t.svc.play();
        t.status({ playerState: 'idle', idleReason: 'interrupted', contentId: t.url(0) });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0 });
        t.status({ playerState: 'paused', contentId: t.url(2), position: 0 });
        expect(t.remote.play).toHaveBeenCalledTimes(1);
        expect(t.moves).toEqual([]);
        // Nor is the queue sent again by the next play.
        const loads = t.remote.loads.length;
        t.status({ playerState: 'playing', contentId: t.url(2), position: 1 });
        await t.svc.pause();
        await t.svc.play();
        expect(t.remote.loads).toHaveLength(loads);
      });

      it('a seek that sends it again keeps its file while the one it replaces plays on', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        holdLoad(t);
        const seek = t.svc.seekTo(40);
        await flush();
        t.tick(9_000);
        t.status({ playerState: 'playing', contentId: t.url(0), position: 34 });
        t.tick(11_000);
        jest.advanceTimersByTime(20_000);
        await seek;
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 40 });
      });

      it('sent again by a seek, a later file it replaces is no sign that it was refused', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 50 });
        holdLoad(t);
        const jump = t.svc.skipToTrack(0, 0);
        await flush();
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        const answer = holdLoad(t);
        const seek = t.svc.seekTo(40);
        await flush();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 71 });
        answer();
        await seek;
        await flush();
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(3);
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 40 });
      });

      it('a seek the receiver rejects leaves the play held', async () => {
        const t = await neverAnswered();
        jest.mocked(t.remote.load).mockRejectedValue(new Error('LOAD_FAILED'));
        await expect(t.svc.seekTo(40)).rejects.toThrow('LOAD_FAILED');
        await t.svc.play();
        expect(t.remote.play).not.toHaveBeenCalled();
        t.status({ playerState: 'paused', contentId: t.url(1), position: 30 });
        expect(t.remote.play).toHaveBeenCalledTimes(1);
      });

      it('landing as the session ends it is sent nothing', async () => {
        const t = await neverAnswered();
        await t.svc.setRate(1.5);
        await t.svc.play();
        (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
          playerState: 'paused',
          contentId: t.url(1),
          position: 30,
          rate: 1,
        });
        await t.svc.refresh({ final: true });
        expect(t.remote.play).not.toHaveBeenCalled();
        expect(t.remote.setRate).not.toHaveBeenCalled();
      });

      it.each([
        ['as it was all along', false],
        ['answering a pause pressed before the play', true],
      ])('a play held for it stands over the file it replaces, paused %s', async (_how, paused) => {
        const { t, jump } = await jumpHeld(false);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        if (paused) {
          await t.svc.play();
          await t.svc.pause();
        }
        await t.svc.play();
        t.status({ playerState: 'paused', contentId: t.url(0), position: 5 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0 });
        t.tick(2_000);
        t.status({ playerState: 'paused', contentId: t.url(2), position: 0 });
        expect(t.remote.play).toHaveBeenCalledTimes(1);
        expect(t.moves).toEqual([]);
      });

      it('past the hold, the file it replaces paused is the place again', async () => {
        const { t, jump } = await jumpHeld(false);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        await t.svc.play();
        t.tick(6_000);
        t.status({ playerState: 'paused', contentId: t.url(0), position: 5 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 0, position: 5 });
      });

      it('another stream of the very file it asked for is no landing of it', async () => {
        const t = setup({ transcode: true });
        await t.svc.load(TRACKS, 1, 100, [], BOOK);
        const had = t.url(1);
        t.status({ playerState: 'paused', contentId: had, position: 5 });
        holdLoad(t);
        const seek = t.svc.seekTo(400);
        await flush();
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await seek;
        await t.svc.play();
        t.status({ playerState: 'paused', contentId: had, position: 5 });
        expect(t.remote.play).not.toHaveBeenCalled();
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 400 });
        t.status({ playerState: 'paused', contentId: t.url(1), position: 0 });
        expect(t.remote.play).toHaveBeenCalledTimes(1);
      });

      it('a play past the hold loads it where it asked, whatever place the snapshot shows', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(10_000);
        // Out past the asked place's hold: the file it replaces is shown.
        t.status({ playerState: 'playing', contentId: t.url(0), position: 15 });
        t.tick(10_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 25 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0 });
        t.tick(6_000);
        const loads = t.remote.loads.length;
        await t.svc.play();
        expect(t.remote.play).not.toHaveBeenCalled();
        expect(t.remote.loads).toHaveLength(loads + 1);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 2,
          startTime: 0,
          autoplay: true,
        });
      });

      it('a play pressed after a pause stands over that pause, the queue sent playing', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        await t.svc.pause();
        await t.svc.play();
        t.status({ playerState: 'paused', contentId: t.url(0), position: 26 });
        expect(t.remote.play).not.toHaveBeenCalled();
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0 });
        t.tick(2_000);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 2 });
      });

      it('a pause of the file it replaces with none owed is the place', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        t.status({ playerState: 'paused', contentId: t.url(0), position: 26 }); // the TV remote's
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 0, position: 26 });
      });

      it('a pause with no play held shows, on another stream of the file it asked for', async () => {
        const t = setup({ transcode: true });
        await t.svc.load(TRACKS, 1, 100, [], BOOK);
        await t.svc.play();
        const had = t.url(1);
        t.status({ playerState: 'playing', contentId: had, position: 5 });
        holdLoad(t);
        const seek = t.svc.seekTo(400);
        await flush();
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await seek;
        await t.svc.pause();
        t.status({ playerState: 'paused', contentId: had, position: 26 });
        expect(t.svc.getSnapshot().state).toBe('paused');
      });

      it('the books replaced before it landed are no other senders', async () => {
        const t = setup();
        const other = { ...BOOK, path: 'Other' };
        const mid = { ...BOOK, path: 'Mid' };
        await t.svc.load(TRACKS, 0, 0, [], other);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5, book: other });
        holdLoad(t);
        void t.svc.load(TRACKS, 1, 30, [], mid);
        await flush();
        t.tick(5_000);
        holdLoad(t);
        const loading = t.svc.load(TRACKS, 1, 30, [], BOOK);
        await flush();
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await loading;
        jest.mocked(t.remote.play).mockClear();
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 30, book: other });
        t.status({ playerState: 'paused', contentId: t.url(1), position: 30, book: mid });
        expect(t.remote.play).not.toHaveBeenCalled();
        t.status({ playerState: 'paused', contentId: t.url(1), position: 30, book: BOOK });
        expect(t.remote.play).toHaveBeenCalledTimes(1);
        // Landed: from now another book there is another sender's.
        t.tick(10_000);
        t.status({ playerState: 'playing', contentId: t.url(0), position: 60, book: other });
        expect(t.svc.getSnapshot().state).toBe('paused');
      });

      it('a play once the receiver has no media loads it where it asked', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 30 });
        t.status(null);
        await t.svc.play();
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 2, startTime: 0 });
      });

      it('a pause rejected once it landed paused is owed no more', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        let reject: (err: Error) => void = () => {};
        jest
          .mocked(t.remote.pause)
          .mockImplementationOnce(() => new Promise((_resolve, no) => (reject = no)));
        const pausing = t.svc.pause();
        t.status({ playerState: 'paused', contentId: t.url(2), position: 0 });
        reject(new Error('REPLACED'));
        await pausing; // the queue's landing settled it: nothing to tell
        t.tick(10_000);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 }); // the TV remote's
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
        expect(t.svc.getSnapshot().state).toBe('playing');
      });

      it('taken after the file it replaces was followed, its playing is paused again', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        t.status({ playerState: 'playing', contentId: t.url(0), position: 26 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 0 });
        await t.svc.pause();
        t.status({ playerState: 'paused', contentId: t.url(0), position: 27 });
        t.tick(3_000);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        expect(t.remote.pause).toHaveBeenCalledTimes(2);
        t.status({ playerState: 'paused', contentId: t.url(2), position: 0.5 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 2 });
        // Landed: a pause since is owed nothing, and the TV remote plays.
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 1 });
        await t.svc.pause();
        t.status({ playerState: 'paused', contentId: t.url(2), position: 2 });
        t.tick(10_000);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 2 });
        expect(t.remote.pause).toHaveBeenCalledTimes(3);
      });

      it("shown playing, a play or pause pressed over it leaves the state to the receiver's word", async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        await t.svc.play();
        expect(t.svc.getSnapshot().state).toBe('playing');
        const states: string[] = [];
        t.svc.subscribe((snap) => states.push(snap.state));
        await t.svc.pause();
        // From before the pause: shown paused already, this would read as a play of the remote's.
        t.status({ playerState: 'playing', contentId: t.url(0), position: 26 });
        t.status({ playerState: 'paused', contentId: t.url(0), position: 26 });
        expect(states.indexOf('paused')).toBeGreaterThan(states.lastIndexOf('playing'));
        expect(t.svc.getSnapshot().state).toBe('paused');
      });

      it('a pause the file it replaces took while its answer was hidden shows Play', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(2_000);
        await t.svc.pause();
        t.status({ playerState: 'paused', contentId: t.url(0), position: 7 }); // its only word
        t.tick(18_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 2 });
      });

      it('a second pause shows Play at once when the file it replaces paused already', async () => {
        const { t } = await jumpHeld(true);
        t.tick(2_000);
        await t.svc.pause();
        t.status({ playerState: 'paused', contentId: t.url(0), position: 7 });
        t.tick(1_000);
        await t.svc.pause();
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 2 });
      });

      it.each(['playing', 'paused'] as const)(
        'taken after the file before it was followed, that file stopped last, it lands %s',
        async (lands) => {
          const { t, jump } = await jumpHeld(true, 1);
          t.tick(20_000);
          jest.advanceTimersByTime(20_000);
          await jump;
          t.status({ playerState: 'playing', contentId: t.url(0), position: 26 });
          t.tick(2_000);
          t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
          t.status({ playerState: 'idle', idleReason: 'interrupted', contentId: t.url(0) });
          t.status({ playerState: lands, contentId: t.url(1), position: 0 });
          const plays = jest.mocked(t.remote.play).mock.calls.length;
          expect(plays).toBe(lands === 'paused' ? 1 : 0);
          t.status({ playerState: 'playing', contentId: t.url(1), position: 1 });
          t.status({ playerState: 'paused', contentId: t.url(1), position: 2 });
          await t.svc.play();
          expect(t.remote.loads).toHaveLength(2);
        },
      );

      it('a pause while it buffers, the file before it followed, pauses it as it lands', async () => {
        const { t, jump } = await jumpHeld(true, 1);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        t.status({ playerState: 'playing', contentId: t.url(0), position: 26 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        await t.svc.pause();
        t.tick(10_000);
        t.status({ playerState: 'playing', contentId: t.url(1), position: 0 });
        expect(t.remote.pause).toHaveBeenCalledTimes(2);
      });

      it.each(['buffering', 'loading', 'idle'] as const)(
        'taken after the file before it was followed, %s first, it is no run-on of that file',
        async (first) => {
          const { t, jump } = await jumpHeld(true, 1);
          t.tick(20_000);
          jest.advanceTimersByTime(20_000);
          await jump;
          t.status({ playerState: 'playing', contentId: t.url(0), position: 26 });
          await t.svc.pause();
          t.status({ playerState: 'paused', contentId: t.url(0), position: 27 });
          t.tick(2_000);
          const loadingItemId = first === 'buffering' ? undefined : 8;
          t.status({ playerState: first, loadingItemId, contentId: t.url(1), position: 0 });
          t.status({ playerState: 'playing', contentId: t.url(1), position: 0 });
          expect(t.remote.pause).toHaveBeenCalledTimes(2);
          t.status({ playerState: 'paused', contentId: t.url(1), position: 0.1 });
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 1 });
          expect(t.remote.loads).toHaveLength(2);
          await t.svc.play();
          t.status({ playerState: 'playing', contentId: t.url(1), position: 0.1 });
          expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1 });
        },
      );

      it.each([
        ['buffering', 0],
        ['loading', 27],
      ] as const)(
        'taken so, %s first, it keeps the place it asked for',
        async (first, position) => {
          const { t, jump } = await jumpHeld(true, 1, 300);
          t.tick(20_000);
          jest.advanceTimersByTime(20_000);
          await jump;
          t.status({ playerState: 'playing', contentId: t.url(0), position: 26 });
          const moved = jest.fn();
          t.svc.onRemoteMove(moved);
          const loadingItemId = first === 'loading' ? 8 : undefined;
          t.status({ playerState: first, loadingItemId, contentId: t.url(1), position });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 300 });
          t.status({ playerState: 'playing', contentId: t.url(1), position: 300 });
          // Off the file followed: told once, where it was asked, never from 0 on landing.
          expect(moved.mock.calls).toEqual([[1, 300]]);
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 300 });
        },
      );

      it.each([
        ['the file after it', 1],
        ['a later file', 2],
      ])('taken so, settled at once on %s, it is told as a move once', async (_name, to) => {
        const t = await jumpFollowedOff(to);
        t.tick(2_000);
        t.status({ playerState: 'playing', contentId: t.url(to), position: 0 });
        t.status({ playerState: 'playing', contentId: t.url(to), position: 1 });
        expect(t.moves).toEqual([[to, 0]]);
      });

      it.each(['buffering', 'loading'] as const)(
        'taken so on a later file, %s first, it is told as a move once',
        async (first) => {
          const t = await jumpFollowedOff(2);
          t.status({ playerState: first, contentId: t.url(2), position: 0 });
          t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
          t.status({ playerState: 'playing', contentId: t.url(2), position: 1 });
          expect(t.moves).toEqual([[2, 0]]);
        },
      );

      it.each([
        ['buffering', 0],
        ['buffering', 26],
        ['loading', 27],
        ['idle', 27],
      ] as const)(
        'taken so on a later file, %s at %d s first, it is told once, where it was asked',
        async (first, position) => {
          const t = await jumpFollowedOff(2, 300);
          const loadingItemId = first === 'buffering' ? undefined : 8;
          t.status({ playerState: first, loadingItemId, contentId: t.url(2), position });
          expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 300 });
          t.status({ playerState: 'playing', contentId: t.url(2), position: 300 });
          expect(t.moves).toEqual([[2, 300]]);
        },
      );

      it('a pause reaches the file it replaces over a play sent there and not yet answered', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        t.status({ playerState: 'paused', contentId: t.url(0), position: 5 });
        await t.svc.play();
        expect(t.remote.play).toHaveBeenCalledTimes(1);
        holdLoad(t);
        void t.svc.skipToTrack(2, 0);
        await flush();
        // From before the play: no word on it.
        t.status({ playerState: 'paused', contentId: t.url(0), position: 5 });
        await t.svc.pause();
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
        // Paused there by its own word: nothing more to send.
        t.status({ playerState: 'paused', contentId: t.url(0), position: 6 });
        await t.svc.pause();
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['just after, its word on the way', 500, false, 1],
        ['later, by the TV remote', 3_000, false, 0],
        ['just after, a play asked since', 500, true, 0],
      ])(
        'the file it replaces playing after a pause not sent there: %s',
        async (_name, ms, again, pauses) => {
          const { t } = await jumpHeld(false, 2);
          await t.svc.play();
          await t.svc.pause();
          if (again) await t.svc.play();
          expect(t.remote.pause).not.toHaveBeenCalled();
          t.tick(ms);
          t.status({ playerState: 'playing', contentId: t.url(0), position: 6 });
          t.status({ playerState: 'playing', contentId: t.url(0), position: 6 });
          expect(t.remote.pause).toHaveBeenCalledTimes(pauses);
        },
      );

      it('landing playing just after a pause not sent, it is paused once', async () => {
        const { t, jump } = await jumpHeld(false);
        await t.svc.play();
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        await t.svc.pause();
        expect(t.remote.pause).not.toHaveBeenCalled();
        t.tick(500);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        expect(t.remote.pause).toHaveBeenCalledTimes(1);
      });

      it('the book it replaces playing just after a pause not sent there is paused, another never', async () => {
        for (const [theirs, pauses] of [
          [false, 1],
          [true, 0],
        ] as const) {
          const t = setup();
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          const before = { contentId: t.url(0), book: BOOK };
          t.status({ ...before, playerState: 'paused', position: 5 });
          holdLoad(t);
          void t.svc.load(TRACKS, 0, 0, [], { ...BOOK, path: 'Other' });
          await flush();
          await t.svc.play();
          await t.svc.pause();
          expect(t.remote.pause).not.toHaveBeenCalled();
          const book = theirs ? { ...BOOK, path: 'Theirs' } : BOOK;
          t.status({ ...before, book, playerState: 'playing', position: 6 });
          expect(t.remote.pause).toHaveBeenCalledTimes(pauses);
        }
      });

      it('stopped by the TV remote before it is taken, it is no move to where it is stopped', async () => {
        const t = await jumpFollowedOff(1, 300);
        t.status({
          playerState: 'idle',
          idleReason: 'cancelled',
          contentId: t.url(1),
          position: 0,
        });
        expect(t.moves).toEqual([]);
      });

      it('the file it replaces running on at its end, by a known item, is no move', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        const queue = { queueItemIds: [1, 2, 3] };
        const on = (s: Partial<CastMediaStatus>) => t.status({ ...queue, ...s });
        on({ playerState: 'playing', currentItemId: 1, contentId: t.url(0), position: 570 });
        holdLoad(t);
        const jump = t.svc.skipToTrack(1, 0);
        await flush();
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        on({ playerState: 'playing', currentItemId: 1, contentId: t.url(0), position: 590 });
        t.moves.length = 0;
        t.tick(10_000);
        on({ playerState: 'playing', currentItemId: 2, contentId: t.url(1), position: 0 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0 });
        expect(t.moves).toEqual([]);
      });

      it('the file it replaces, refused mid-way and run on from, is held as ever', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        const queue = { queueItemIds: [1, 2, 3] };
        t.status({ ...queue, playerState: 'playing', currentItemId: 1, contentId: t.url(0) });
        holdLoad(t);
        const jump = t.svc.skipToTrack(1, 0);
        await flush();
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        const on = (s: Partial<CastMediaStatus>) => t.status({ ...queue, ...s });
        on({ playerState: 'playing', currentItemId: 1, contentId: t.url(0), position: 26 });
        on({ playerState: 'buffering', currentItemId: 2, contentId: t.url(1), position: 0 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 26 });
      });

      it('taken after the file it replaces was followed, that stop is no stop of the book', async () => {
        const { t, jump } = await jumpHeld(true);
        t.tick(20_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        t.status({ playerState: 'playing', contentId: t.url(0), position: 26 });
        t.status({ playerState: 'idle', idleReason: 'interrupted', contentId: t.url(0) });
        expect(t.svc.getSnapshot().state).toBe('playing');
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 2 });
        const loads = t.remote.loads.length;
        await t.svc.pause();
        t.status({ playerState: 'paused', contentId: t.url(2), position: 1 });
        await t.svc.play();
        expect(t.remote.loads).toHaveLength(loads);
      });

      it('sent again while still out, a later file it replaces is no sign that it was refused', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 50 });
        holdLoad(t);
        void t.svc.skipToTrack(0, 0);
        await flush();
        t.tick(15_000);
        jest.advanceTimersByTime(15_000);
        const answer = holdLoad(t);
        const again = t.svc.skipToTrack(0, 40);
        await flush();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 66 });
        answer();
        await again;
        await flush();
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(3);
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 40 });
      });

      it('landed before its answer never came, the place played on to since stands', async () => {
        const { t, jump } = await jumpHeld(true);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 0 });
        t.tick(18_000);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 18 });
        t.tick(2_000);
        jest.advanceTimersByTime(20_000);
        await jump;
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 18 });
        t.tick(1_000);
        t.status({ playerState: 'playing', contentId: t.url(2), position: 21 });
        expect(t.moves).toEqual([]);
      });

      it("the play its landing had sent is not sent again over the TV remote's pause", async () => {
        const t = setup();
        holdLoad(t);
        const loading = t.svc.load(TRACKS, 1, 30, [], BOOK);
        await flush();
        await t.svc.play();
        // Landed paused: the held play is sent, and the receiver plays.
        t.status({ playerState: 'paused', contentId: t.url(1), position: 30 });
        await flush();
        expect(t.remote.play).toHaveBeenCalledTimes(1);
        t.status({ playerState: 'playing', contentId: t.url(1), position: 30 });
        t.tick(10_000);
        t.status({ playerState: 'paused', contentId: t.url(1), position: 40 });
        jest.advanceTimersByTime(20_000);
        await loading;
        await flush();
        expect(t.remote.play).toHaveBeenCalledTimes(1);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 1, position: 40 });
      });
    });

    describe('bounds: a stall with no hold, a hold after a suspension, the session end', () => {
      /** The receiver's status a read answers from now on. */
      /** Each read answers `s` (null: no media; undefined: no answer). */
      function reads(t: ReturnType<typeof setup>, s: Partial<CastMediaStatus> | null | undefined) {
        (t.remote.readStatus as jest.Mock).mockResolvedValue(
          s ? { playerState: 'playing', position: 0, rate: 1, ...s } : s,
        );
      }

      /** Wall clock and timers on by `ms` together, as while the app runs. */
      async function wait(t: ReturnType<typeof setup>, ms: number) {
        t.tick(ms);
        jest.advanceTimersByTime(ms);
        await flush();
      }

      /** Playing Part 1 at 300, the receiver buffers there, then goes on to Part 2, buffering:
       * held at Part 1, 300 (its window runs a minute while Part 2 stays unsettled). */
      function heldAt300(t: ReturnType<typeof setup>) {
        t.status({ playerState: 'playing', contentId: t.url(0), position: 290 });
        t.tick(10_000);
        t.status({ customIndex: 0, position: 300 });
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 300 });
        t.tick(3_000);
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 300 });
      }

      it('checks a replayed PLAYING after suspension before showing a stall', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ customIndex: 0, position: 100 });
        t.tick(70_000); // JS timers did not run while the sender was suspended.
        jest.mocked(t.remote.readStatus).mockImplementationOnce(async () => {
          // Another copy of the replay can also arrive while the read is out.
          t.status({ customIndex: 0, position: 100 });
          return { playerState: 'playing', customIndex: 0, position: 170, rate: 1 };
        });
        const from = t.snaps.length;
        t.status({ customIndex: 0, position: 100 });
        await flush();
        expect(t.snaps.slice(from).some((s) => s.state === 'loading')).toBe(false);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', position: 170 });
      });

      it('a buffer no hold takes shows loading at the receiver place after a minute (a Retry)', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 100 });
        reads(t, { playerState: 'buffering', contentId: t.url(0), position: 101 });
        await wait(t, 59_000);
        expect(t.svc.getSnapshot().state).toBe('playing');
        await wait(t, 1_000);
        // The store's stall watchdog takes a `loading` to "Playback stopped" with a Retry.
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'loading',
          trackIndex: 0,
          position: 101,
        });
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(1);
      });

      it('a playing cast whose every status read fails is no stall: loading only on a frozen time it says', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
        // The sender's reads all fail (a hung SDK getter); the receiver plays on, sending
        // nothing, as a receiver that only plays does.
        reads(t, undefined);
        for (let s = 0; s < 130; s++) {
          t.progress();
          await wait(t, 1_000);
        }
        expect(t.snaps.some((s) => s.state === 'loading')).toBe(false);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', position: 100 });
        // Its reads answer again, at the time it was last heard at: frozen, shown loading.
        reads(t, { contentId: t.url(0), position: 100 });
        t.progress();
        await flush();
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'loading', position: 100 });
      });

      it('idle between items, the next file never started: shown loading after a minute', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 595 });
        t.tick(5_000);
        // The SDK names the loading item while carrying the time of the file it left.
        t.status({ playerState: 'idle', contentId: t.url(1), position: 599 });
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 1, position: 0 });
        reads(t, { playerState: 'idle', contentId: t.url(1), position: 0 });
        await wait(t, 60_000);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'loading', trackIndex: 1, position: 0 });
      });

      it('a buffer it comes back from ends the wait: a later stuck read shows nothing', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 100 });
        // Read at any time, the receiver would say it is still stuck where the wait began.
        reads(t, { playerState: 'buffering', contentId: t.url(0), position: 100 });
        await wait(t, 30_000);
        t.status({ playerState: 'playing', contentId: t.url(0), position: 101 });
        await wait(t, 40_000);
        expect(t.remote.readStatus).not.toHaveBeenCalled();
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', position: 101 });
      });

      it('a buffer it moves on through keeps playing, the wait starting again there', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 130 });
        // Buffering again at its status, but its place moved on by the time the wait ends.
        reads(t, { playerState: 'buffering', contentId: t.url(0), position: 160 });
        await wait(t, 60_000);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', position: 160 });
        expect(t.snaps.some((s) => s.state === 'loading')).toBe(false);
        // Stuck there for another minute: shown loading at 160.
        await wait(t, 60_000);
        expect(t.svc.getSnapshot()).toMatchObject({ state: 'loading', position: 160 });
      });

      for (const via of ['its status sent', 'the read as the app comes back'] as const) {
        it(`past the hold's limit after a suspension, ${via} is the place, never the hold's`, async () => {
          const m = minting();
          const t = setup({ prepare: m.prepare });
          await t.svc.load(TRACKS, 0, 0, [], BOOK);
          await t.svc.play();
          heldAt300(t);
          // The iPhone suspends the app (its timers stop); the receiver plays Part 2 on, five
          // minutes, and the TV remote pauses it.
          t.tick(300_000);
          const paused = { playerState: 'paused' as const, contentId: t.url(1), position: 290 };
          if (via === 'its status sent') t.status(paused);
          else {
            reads(t, paused);
            await t.svc.refresh();
          }
          await flush();
          expect(t.svc.getSnapshot()).toMatchObject({
            state: 'paused',
            trackIndex: 1,
            position: 290,
          });
          expect(m.asks).toEqual([undefined]);
          expect(t.remote.loads).toHaveLength(1);
        });
      }

      it("the hold's timer firing past its limit, no status to be had: nothing is reloaded", async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        heldAt300(t);
        await wait(t, 300_000);
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(1);
      });

      it('a status sent while the hold timer is overdue (the app was frozen) is read again first', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        heldAt300(t);
        // Frozen past the window's end (a minute) but within the hold's limit: the SDK replays
        // Part 2 buffering at 0, while the receiver has played it since.
        t.tick(70_000);
        reads(t, { playerState: 'playing', contentId: t.url(1), position: 68 });
        t.status({ playerState: 'buffering', contentId: t.url(1), position: 0 });
        await flush();
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(1);
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'playing',
          trackIndex: 1,
          position: 68,
        });
      });

      it("the session's last read never reloads a held file: it goes back where it was held", async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        heldAt300(t);
        t.tick(61_000);
        // Still on Part 2, unsettled, past the window: read any other time, Part 1 is reloaded.
        reads(t, { playerState: 'buffering', contentId: t.url(1), position: 0 });
        await t.svc.refresh({ final: true });
        await flush();
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'paused',
          trackIndex: 0,
          position: 300,
        });
        jest.advanceTimersByTime(120_000);
        await flush();
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(1);
        expect(t.remote.stop).not.toHaveBeenCalled();
      });

      it("past the hold's limit, the receiver's error on a later file reloads the held file", async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        heldAt300(t);
        // Suspended through the window: the receiver skipped on, refused, and erred on Part 3.
        t.tick(300_000);
        reads(t, { playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 0 });
        await t.svc.refresh();
        await flush();
        // No word that it played on: Part 1 is loaded again where it was held, never Part 3.
        expect(m.asks).toEqual([undefined, true]);
        expect(t.remote.loads).toHaveLength(2);
        expect(t.remote.loads[1]).toMatchObject({ startIndex: 0, startTime: 300 });
      });

      it("the session's last read while a reload's token is minted sends nothing after it", async () => {
        const m = minting({ hold: true });
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 100 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        reads(t, null);
        await t.svc.refresh({ final: true });
        m.release();
        await flush();
        expect(t.remote.loads).toHaveLength(1);
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'paused',
          trackIndex: 0,
          position: 100,
        });
      });

      it('a held mint the session ends with never shows the reload failed: the book waits paused (FE-CAST-5 item 4)', async () => {
        const m = minting({ hold: true });
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 2, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(2), position: 90 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(2), position: 90 });
        await flush();
        expect(m.asks).toEqual([undefined, true]);
        // Stop casting while the mint is held: the session's last read, then the mint is dropped.
        reads(t, null);
        await t.svc.refresh({ final: true });
        m.drop();
        await flush();
        expect(t.remote.loads).toHaveLength(1);
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'paused',
          trackIndex: 2,
          position: 90,
        });
        expect(t.snaps.map((s) => s.state)).not.toContain('error');
      });

      it('a reload of ours ends the wait on a stuck receiver: its own buffer waits a minute', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 100 });
        await wait(t, 50_000);
        // Refused there: reloaded with a new token, the receiver buffering the new queue.
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 100 });
        await flush();
        expect(t.remote.loads).toHaveLength(2);
        t.status({ playerState: 'buffering', contentId: t.url(0), position: 100 });
        reads(t, { playerState: 'buffering', contentId: t.url(0), position: 100 });
        await wait(t, 20_000);
        expect(t.svc.getSnapshot().state).toBe('playing');
      });

      it("an error the minute's read brings reloads shown playing, never handed to the watchdog", async () => {
        const m = minting({ hold: true });
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
        const refused: CastMediaStatus = {
          playerState: 'idle',
          idleReason: 'error',
          contentId: t.url(0),
          position: 100,
          rate: 1,
        };
        // The receiver says its error as the stuck window's read is out.
        (t.remote.readStatus as jest.Mock).mockImplementation(async () => {
          t.status(refused);
          return refused;
        });
        await wait(t, 60_000);
        expect(m.asks).toEqual([undefined, true]);
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'playing',
          trackIndex: 0,
          position: 100,
        });
      });

      it("the session's last read of an error mints no token", async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 100 });
        reads(t, { playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 100 });
        await t.svc.refresh({ final: true });
        await flush();
        expect(m.asks).toEqual([undefined]);
        expect(t.remote.loads).toHaveLength(1);
        expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 100 });
      });
    });

    describe('the play intent a reload follows', () => {
      it("a paused status from before this phone's play is no word on it", async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        t.status({ playerState: 'paused', contentId: t.url(0), position: 10 });
        t.tick(20_000);
        await t.svc.play();
        // The receiver's status from before it took the play.
        t.status({ playerState: 'paused', contentId: t.url(0), position: 10 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 10,
          autoplay: true,
        });
      });

      it('a pause from the TV remote once the receiver played is', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        t.status({ playerState: 'paused', contentId: t.url(0), position: 10 });
        t.tick(20_000);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 10 });
        t.tick(2_000);
        t.status({ playerState: 'paused', contentId: t.url(0), position: 12 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 12, autoplay: false });
      });

      it('a pause from the TV remote just after a play sent while it played is', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 10 });
        t.tick(20_000);
        // Already playing: the receiver sends no status for this play.
        await t.svc.play();
        t.tick(2_000);
        t.status({ playerState: 'paused', contentId: t.url(0), position: 32 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 32, autoplay: false });
      });

      it('after an error shown, a seek loads the place again paused', async () => {
        const t = setup({
          prepare: failingMint,
        });
        await t.svc.load(TRACKS, 0, 0, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 5 });
        t.status({ playerState: 'idle', idleReason: 'error', contentId: t.url(0), position: 0 });
        await flush();
        expect(t.svc.getSnapshot().state).toBe('error');
        await t.svc.seekTo(50);
        expect(t.remote.seek).not.toHaveBeenCalled();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 0,
          startTime: 50,
          autoplay: false,
        });
      });

      it("the replaced media's interrupted stop after the queue landed is no pause", async () => {
        const t = setup();
        await t.svc.load(TRACKS, 0, 30, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'playing', contentId: t.url(0), position: 30 });
        t.tick(1_000);
        t.status({
          playerState: 'idle',
          idleReason: 'interrupted',
          contentId: t.url(0),
          position: 0,
        });
        expect(t.svc.getSnapshot()).toMatchObject({
          state: 'playing',
          trackIndex: 0,
          position: 30,
        });
        await t.svc.pause();
        await t.svc.play();
        expect(t.remote.loads).toHaveLength(1);
        // Long after the queue, an interrupted stop is another sender's load: a pause.
        t.tick(10_000);
        t.status({
          playerState: 'idle',
          idleReason: 'interrupted',
          contentId: t.url(0),
          position: 0,
        });
        expect(t.svc.getSnapshot().state).toBe('paused');
        await t.svc.play();
        expect(t.remote.loads).toHaveLength(2);
      });

      it("a status before the session's book is adopted is no word on its play state", async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        const at = (i: number) => `https://h/stream?path=A/B/0${i}.mp3&token=OLD`;
        // Another app's media playing before the app adopted ours.
        t.status({ playerState: 'playing', contentId: 'https://other/song.mp3', position: 5 });
        t.svc.adoptPlace({ state: 'paused', trackIndex: 1, position: 20, duration: 600, rate: 1 });
        await t.svc.adoptQueue(TRACKS, BOOK, {
          playerState: 'paused',
          customIndex: 1,
          position: 20,
          rate: 1,
          book: BOOK,
          contentId: at(1),
        });
        t.status({
          playerState: 'idle',
          idleReason: 'error',
          customIndex: 1,
          contentId: at(1),
          position: 0,
        });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 1,
          startTime: 20,
          autoplay: false,
        });
      });

      it('a session taken over buffering, its status not read, reloads playing', async () => {
        const m = minting();
        const t = setup({ prepare: m.prepare });
        t.svc.adoptPlace({ state: 'loading', trackIndex: 1, position: 20, duration: 600, rate: 1 });
        await t.svc.adoptQueue(TRACKS, BOOK);
        t.status({ playerState: 'idle', idleReason: 'error', customIndex: 1, position: 0 });
        await flush();
        expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, autoplay: true });
      });

      it('a stream that ends early while it buffered after a play loads again playing', async () => {
        const t = setup();
        await t.svc.load(TRACKS, 2, 100, [], BOOK);
        await t.svc.play();
        t.status({ playerState: 'buffering', contentId: t.url(2), position: 100 });
        t.tick(2_000);
        t.status({ playerState: 'idle', idleReason: 'finished', contentId: t.url(2), position: 0 });
        await flush();
        expect(t.snaps.some((s) => s.state === 'ended')).toBe(false);
        expect(t.remote.loads.at(-1)).toMatchObject({
          startIndex: 2,
          startTime: 100,
          autoplay: true,
        });
      });
    });
  });

  it('reads a stop from elsewhere as a pause, and the next play loads the place again', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 1, 0, [], BOOK);
    t.status({ playerState: 'playing', contentId: t.url(1), position: 80 });
    t.status({ playerState: 'idle', idleReason: 'cancelled', position: NaN });
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 1, position: 80 });
    await t.svc.play();
    expect(t.remote.play).not.toHaveBeenCalled();
    expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 1, startTime: 80, autoplay: true });
  });

  it('a seek after a stop from elsewhere loads the place again paused', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 1, 0, [], BOOK);
    await t.svc.play();
    t.status({ playerState: 'playing', contentId: t.url(1), position: 80 });
    t.status({ playerState: 'idle', idleReason: 'cancelled', position: NaN });
    await t.svc.seekTo(120);
    expect(t.remote.seek).not.toHaveBeenCalled();
    expect(t.remote.loads.at(-1)).toMatchObject({ startTime: 120, autoplay: false });
  });

  it("never touches the receiver's volume (the sleep timer fade would set the TV's)", async () => {
    const t = setup();
    await t.svc.setVolume();
    expect(Object.keys(t.remote)).not.toContain('setVolume');
  });

  it('tells the store about a speed the receiver changed by itself, not one it was just asked for', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    await t.svc.setRate(1.5);
    t.status({ playerState: 'playing', contentId: t.url(0), position: 1, rate: 1 }); // stale
    expect(t.rates).toEqual([]);
    t.tick(10_000);
    t.status({ playerState: 'playing', contentId: t.url(0), position: 16, rate: 2 });
    expect(t.rates).toEqual([2]);
    expect(t.svc.getSnapshot().rate).toBe(2);
  });

  it('stops the receiver media on reset', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    await t.svc.reset();
    expect(t.remote.stop).toHaveBeenCalled();
    expect(t.svc.getSnapshot().state).toBe('idle');
  });

  it('adopts a session it did not load: its place, then its queue for later jumps', async () => {
    const t = setup();
    t.svc.adoptPlace({ state: 'playing', trackIndex: 1, position: 300, duration: 600, rate: 1.25 });
    await t.svc.adoptQueue(TRACKS, BOOK);
    t.status({
      playerState: 'playing',
      contentId: 'https://h/stream?path=A/B/01.mp3&token=CAST',
      position: 301,
    });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 301 });
  });

  it('folds a fresh read into the place (a final read before the book goes back)', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    t.status({ playerState: 'paused', contentId: t.url(0), position: 0 });
    (t.remote.readStatus as jest.Mock).mockResolvedValueOnce({
      playerState: 'paused',
      contentId: t.url(2),
      position: 77,
      rate: 1,
    });
    await t.svc.refresh();
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'paused', trackIndex: 2, position: 77 });
  });

  it('stops listening when detached', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    t.svc.detach();
    t.status({ playerState: 'playing', contentId: t.url(2), position: 9 });
    expect(t.svc.getSnapshot().trackIndex).toBe(0);
  });
});

// fe#594: a transcoded stream asked for in its file's last second sticks BUFFERING on the
// Default Media Receiver. The start moves to the next file (in the book's last, 5 s before the
// end), and the phone shows that place from the send.
describe("a transcoded start in a file's last seconds", () => {
  it('starts the next file at 0, and the snapshot follows that file', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 0, 599.5, [], BOOK);
    const load = t.remote.loads.at(-1)!;
    expect(load.startIndex).toBe(1);
    expect(load.startTime).toBe(0);
    expect(load.items[1].url).not.toContain('&t=');
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'ready', trackIndex: 1, position: 0 });
    // Never the asked file's last second, at any step.
    expect(t.snaps.some((s) => s.trackIndex === 0 && s.position > 598)).toBe(false);
    // The receiver's landing there is the place asked, not a jump of its own.
    t.status({ contentId: t.url(1), customIndex: 1, position: 1, playerState: 'paused' });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 1 });
    expect(t.moves).toEqual([]);
  });

  it("starts the book's last file 5 s before its end", async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 2, 599.5, [], BOOK);
    const load = t.remote.loads.at(-1)!;
    expect(load.startIndex).toBe(2);
    expect(load.items[2].url).toContain('&t=595');
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 595 });
  });

  it('a seek into the tail goes on to the next file too', async () => {
    const t = setup({ transcode: true });
    await t.svc.load(TRACKS, 0, 100, [], BOOK);
    await t.svc.seekTo(599);
    const load = t.remote.loads.at(-1)!;
    expect(load.startIndex).toBe(1);
    expect(load.items[1].url).not.toContain('&t=');
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0 });
  });

  it('a direct stream starts where asked (the receiver seeks it)', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 599.5, [], BOOK);
    const load = t.remote.loads.at(-1)!;
    expect(load).toMatchObject({ startIndex: 0, startTime: 599.5 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 599.5 });
  });
});

describe('November TV captures', () => {
  it('shows loading after 60 seconds of frozen PLAYING reports at the TV time', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    const frozen = { playerState: 'playing' as const, position: 69.59, rate: 1, customIndex: 0 };
    t.status(frozen);
    jest.mocked(t.remote.readStatus).mockResolvedValue(frozen);
    for (let s = 1; s <= 60; s++) {
      t.tick(1000);
      t.progress(69.59 + s);
      jest.advanceTimersByTime(1000);
      await flush();
    }
    expect(Math.max(...t.snaps.map((s) => s.position))).toBe(69.59);
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'loading', position: 69.59 });
    await t.svc.refresh();
    t.status({ ...frozen, playerState: 'idle' });
    expect(t.svc.getSnapshot().state).toBe('loading');
    t.status({ ...frozen, position: 73 });
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', position: 73 });
  });

  // fe#537: a receiver that drops its media and says nothing. The window's last read is the
  // signal: one answered with no media shows loading (the store's Retry), one never answered
  // leaves a healthy cast playing.
  it('shows loading when the window ends on a read that finds no media', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    await t.svc.play();
    t.status({ customIndex: 0, contentId: t.url(0), position: 100 });
    jest.mocked(t.remote.readStatus).mockResolvedValue(null);
    t.tick(60_000);
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'loading', trackIndex: 0, position: 100 });
    // The receiver has nothing of ours to play: the next play loads the book again there.
    await t.svc.play();
    expect(t.remote.loads).toHaveLength(2);
    expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 0, startTime: 100, autoplay: true });
  });

  it('a status of the book playing on after a read that found no media is a seek, not a reload', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    await t.svc.play();
    t.status({ customIndex: 0, contentId: t.url(0), position: 100 });
    jest.mocked(t.remote.readStatus).mockResolvedValue(null);
    t.tick(60_000);
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(t.svc.getSnapshot().state).toBe('loading');
    // The receiver says it plays the book after all, further on.
    t.status({ customIndex: 0, contentId: t.url(0), position: 130 });
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', position: 130 });
    await t.svc.seekTo(200);
    expect(t.remote.seek).toHaveBeenCalledWith(200);
    expect(t.remote.loads).toHaveLength(1);
  });

  it('keeps playing when the window ends on a read that gets no answer', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    await t.svc.play();
    t.status({ customIndex: 0, contentId: t.url(0), position: 100 });
    jest.mocked(t.remote.readStatus).mockResolvedValue(undefined);
    t.tick(60_000);
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', position: 100 });
  });

  it('keeps loading through a reason-less idle after the buffering wait', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 0, [], BOOK);
    t.status({ customIndex: 0, position: 60 });
    t.status({ customIndex: 0, playerState: 'buffering', position: 60 });
    t.tick(60_000);
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(t.svc.getSnapshot().state).toBe('loading');
    t.status({ customIndex: 0, playerState: 'idle', position: 0 });
    expect(t.svc.getSnapshot().state).toBe('loading');
  });

  it('holds the stalled file across a wall-clock correction', async () => {
    const fake = fakeRemote();
    const cast = new CastPlaybackService(fake.remote, prepareWith());
    await cast.load(TRACKS, 0, 300, [], BOOK);
    fake.status({ customIndex: 0, position: 300 });
    fake.status({ customIndex: 0, playerState: 'buffering', position: 300 });
    fake.status({ customIndex: 1, playerState: 'buffering' });
    jest.setSystemTime(Date.now() + 120_000);
    fake.status({ customIndex: 1, position: 0 });
    expect(cast.getSnapshot()).toMatchObject({ trackIndex: 0, position: 300 });
    expect(fake.remote.readStatus).not.toHaveBeenCalled();
  });

  it('follows the next playable file after a second refusal and reloads it after CANCELLED', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 595, [], BOOK);
    t.status({ customIndex: 0, position: 599 });
    t.status({ customIndex: 0, playerState: 'idle', idleReason: 'finished' });
    t.status({ customIndex: 1, playerState: 'idle', idleReason: 'error' });
    await flush();
    t.status({ customIndex: 1, playerState: 'idle', idleReason: 'error' });
    t.status({ customIndex: 2, playerState: 'buffering' });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, state: 'loading' });
    t.status({ customIndex: 2, position: 0 });
    await t.svc.pause();
    t.status({ customIndex: 2, playerState: 'paused', position: 0.1 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, state: 'paused' });
    await t.svc.play();
    expect(t.remote.play).toHaveBeenCalled();
    t.status({ customIndex: 2, position: 0.1 });
    // A status poll from before the stop can finish after the receiver's stop event.
    let finishPoll!: (status: CastMediaStatus) => void;
    jest
      .mocked(t.remote.readStatus)
      .mockImplementationOnce(() => new Promise((resolve) => (finishPoll = resolve)));
    const poll = t.svc.refresh();
    t.status({ customIndex: 2, playerState: 'idle', idleReason: 'cancelled' });
    finishPoll({ customIndex: 2, playerState: 'playing', position: 0.1, rate: 1 });
    await poll;
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, state: 'paused' });
    await t.svc.play();
    expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 2, autoplay: true });
    expect(t.remote.loads).toHaveLength(3);
  });

  it('takes the later file at its start when its first status carries the time of the file it left', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 595, [], BOOK);
    t.status({ customIndex: 0, position: 599 });
    t.status({ customIndex: 0, playerState: 'idle', idleReason: 'finished' });
    t.status({ customIndex: 1, playerState: 'idle', idleReason: 'error' });
    await flush();
    t.status({ customIndex: 1, playerState: 'idle', idleReason: 'error' });
    t.tick(1_000);
    t.status({ customIndex: 2, position: 599 });
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0 });
    expect(t.moves.some(([, position]) => position > 1)).toBe(false);
    t.tick(1_000);
    t.status({ customIndex: 2, position: 1 });
    expect(t.svc.getSnapshot()).toMatchObject({ state: 'playing', trackIndex: 2, position: 1 });
  });

  it('keeps the next item the fresh queue played and stopped before its load answered', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 595, [], BOOK);
    t.status({ customIndex: 0, position: 599 });
    t.status({ customIndex: 0, playerState: 'idle', idleReason: 'finished' });
    const answer = holdLoad(t);
    const refused = {
      customIndex: 1,
      playerState: 'idle',
      idleReason: 'error',
      loadingItemId: 27,
    } as const;
    t.status(refused);
    await flush();
    t.status(refused);
    t.status({ customIndex: 2, currentItemId: 27, playerState: 'buffering' });
    t.status({ customIndex: 2, currentItemId: 27, position: 0.2 });
    const stop = {
      currentItemId: 27,
      playerState: 'idle',
      idleReason: 'cancelled',
      position: 0,
      rate: 1,
    } as const;
    t.status(stop);
    jest.mocked(t.remote.readStatus).mockResolvedValue(stop);
    answer();
    await flush();
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0.2, state: 'paused' });
    await t.svc.play();
    expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 2, startTime: 0.2, autoplay: true });
  });

  it('keeps the file played before a later refusal of the load in flight, its read unanswered', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 595, [], BOOK);
    t.status({ customIndex: 0, position: 599 });
    t.status({ customIndex: 0, playerState: 'idle', idleReason: 'finished' });
    const answer = holdLoad(t);
    const refused = {
      customIndex: 1,
      playerState: 'idle',
      idleReason: 'error',
      loadingItemId: 27,
    } as const;
    t.status(refused);
    await flush();
    // The new queue's own item (above the 27 listed before it went out).
    t.status({ customIndex: 2, currentItemId: 28, playerState: 'buffering' });
    t.status({ customIndex: 2, currentItemId: 28, position: 0.2 });
    // Refused again after it played the next file (`noteRefused` keeps that file), then stopped
    // there; the read once the load answers gets no word, so that kept file is the only place.
    t.status(refused);
    t.status({
      currentItemId: 28,
      playerState: 'idle',
      idleReason: 'cancelled',
      position: 0,
      rate: 1,
    });
    jest.mocked(t.remote.readStatus).mockRejectedValue(new Error('unanswered'));
    answer();
    await flush();
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0.2, state: 'paused' });
    await t.svc.play();
    expect(t.remote.loads.at(-1)).toMatchObject({ startIndex: 2, startTime: 0.2, autoplay: true });
  });

  it('keeps the item the fresh queue played through a later error before its load answered', async () => {
    const t = setup();
    await t.svc.load(TRACKS, 0, 595, [], BOOK);
    t.status({ customIndex: 0, position: 599 });
    t.status({ customIndex: 0, playerState: 'idle', idleReason: 'finished' });
    const answer = holdLoad(t);
    const refused = {
      customIndex: 1,
      playerState: 'idle',
      idleReason: 'error',
      loadingItemId: 27,
    } as const;
    t.status(refused);
    await flush();
    t.status({ customIndex: 2, currentItemId: 27, playerState: 'buffering' });
    t.status({ customIndex: 2, currentItemId: 27, position: 0.2 });
    // The receiver says the first file's error again after it played the next.
    t.status(refused);
    const stop = {
      currentItemId: 27,
      playerState: 'idle',
      idleReason: 'cancelled',
      position: 0,
      rate: 1,
    } as const;
    t.status(stop);
    jest.mocked(t.remote.readStatus).mockResolvedValue(stop);
    answer();
    await flush();
    expect(t.svc.getSnapshot()).toMatchObject({ trackIndex: 2, position: 0.2, state: 'paused' });
  });
});

import { END_STEPS, FakeAudio } from '@/testing/fake-audio';

import {
  ARTWORK_FETCH_MS,
  createPlaybackService,
  freshUrl,
  isSwapReady,
  hasAirPlayPicker,
  sourceFor,
  VOICE_BOOST_COMPRESSOR,
  VOICE_BOOST_LIMITER,
  VOICE_BOOST_TRIM_DB,
} from './service.web';
import {
  AutoplayBlockedError,
  type PlaybackConfig,
  PlaybackStartError,
  type PlaybackService,
  type PlaybackState,
  type PlaybackTrack,
} from './types';

// HTMLMediaElement.readyState levels (numeric so the test reads like the browser).
const HAVE_CURRENT_DATA = 2;
const HAVE_FUTURE_DATA = 3;
const HAVE_ENOUGH_DATA = 4;

describe('isSwapReady', () => {
  it('is ready when it can play through AND the playhead is at the seek target', () => {
    expect(isSwapReady(HAVE_FUTURE_DATA, 30, 30)).toBe(true);
    expect(isSwapReady(HAVE_ENOUGH_DATA, 30.4, 30)).toBe(true); // within ~1.5s tolerance
  });

  it('is not ready until it can play through', () => {
    expect(isSwapReady(HAVE_CURRENT_DATA, 30, 30)).toBe(false);
    expect(isSwapReady(0, 30, 30)).toBe(false);
  });

  it('is not ready until the playhead reaches the target', () => {
    expect(isSwapReady(HAVE_FUTURE_DATA, 0, 30)).toBe(false); // seek not applied yet
    expect(isSwapReady(HAVE_FUTURE_DATA, 28, 30)).toBe(false); // 2s off > tolerance
  });

  it('treats a falsy target as the start of the track', () => {
    expect(isSwapReady(HAVE_FUTURE_DATA, 0.5, 0)).toBe(true);
    expect(isSwapReady(HAVE_FUTURE_DATA, 2, 0)).toBe(false);
  });
});

describe('hasAirPlayPicker', () => {
  it('is true when the Safari/iOS picker is available', () => {
    expect(hasAirPlayPicker({ webkitShowPlaybackTargetPicker: () => {} })).toBe(true);
  });

  it('never offers the Remote Playback API: it would hand the receiver the session token', () => {
    // A Chromium element: it has `remote.prompt()` and no AirPlay picker.
    const chromium = { remote: { prompt: () => Promise.resolve() } } as Parameters<
      typeof hasAirPlayPicker
    >[0];
    expect(hasAirPlayPicker(chromium)).toBe(false);
    expect(hasAirPlayPicker({})).toBe(false);
  });
});

// --- The engine over a fake <audio> (`FakeAudio`) ------------------------------
const STREAM = 'https://s/api/v1/libraries/2/stream?path=A%2F01.ac3&transcode=1&token=k';
const STREAM2 = 'https://s/api/v1/libraries/2/stream?path=A%2F02.ac3&transcode=1&token=k';
const transcodedTracks: PlaybackTrack[] = [
  { id: '2:A/01.ac3', url: STREAM, title: 'B', duration: 1000, transcoded: true },
  { id: '2:A/02.ac3', url: STREAM2, title: 'B', duration: 500, transcoded: true },
];
// Two ordinary files (one chapter per file, the server's default for a chapterless
// folder of MP3s), streamed directly.
const FILE1 = 'https://s/api/v1/libraries/2/stream?path=C%2F01.mp3&token=k';
const FILE2 = 'https://s/api/v1/libraries/2/stream?path=C%2F02.mp3&token=k';
const directTracks: PlaybackTrack[] = [
  { id: '2:C/01.mp3', url: FILE1, title: 'C', duration: 600 },
  { id: '2:C/02.mp3', url: FILE2, title: 'C', duration: 900 },
];

/** The active element: the most recently created one the engine kept. */
const el = () => FakeAudio.all[FakeAudio.all.length - 1];

describe('WebPlaybackService (transcoded tracks)', () => {
  const realAudio = (globalThis as { Audio?: unknown }).Audio;
  let svc: PlaybackService;
  let now = 1_000_000;

  beforeEach(() => {
    FakeAudio.all = [];
    (globalThis as { Audio?: unknown }).Audio = FakeAudio;
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    svc = createPlaybackService();
  });
  afterEach(() => {
    (globalThis as { Audio?: unknown }).Audio = realAudio;
    jest.restoreAllMocks();
  });

  /** Load at `position` and get the engine to `playing`. */
  async function startPlaying(position = 0) {
    await svc.load(transcodedTracks, 0, position);
    el().emit('loadedmetadata');
    await svc.play();
    el().emit('playing');
  }

  it('requests the stream at the start position and reports track-absolute time', async () => {
    await svc.load(transcodedTracks, 0, 250);
    const a = el();
    expect(a.src).toBe(`${STREAM}&t=250`);
    expect(svc.getSnapshot()).toMatchObject({ position: 250, duration: 1000 });
    a.emit('loadedmetadata');
    expect(a.currentTime).toBe(0); // never seeks the element itself
    a.currentTime = 5;
    a.emit('timeupdate');
    expect(svc.getSnapshot().position).toBe(255);
    // The element can't know the length: the queue's duration stands.
    a.duration = Number.POSITIVE_INFINITY;
    a.emit('durationchange');
    a.duration = 12; // a partial read of the remaining output
    a.emit('durationchange');
    expect(svc.getSnapshot().duration).toBe(1000);
  });

  it('starts at the top with no t at 0', async () => {
    await svc.load(transcodedTracks, 0, 0);
    expect(el().src).toBe(STREAM);
  });

  it('seeks by re-requesting at the target, keeping play and the rate', async () => {
    await startPlaying(100);
    await svc.setRate(1.5);
    const a = el();
    const plays = a.plays;
    await svc.seekTo(600);
    expect(a.src).toBe(`${STREAM}&t=600`);
    expect(svc.getSnapshot()).toMatchObject({ position: 600, state: 'loading' });
    // The load algorithm reset playbackRate to the default; the engine set both.
    expect(a.playbackRate).toBe(1.5);
    a.emit('loadedmetadata');
    expect(a.plays).toBe(plays + 1); // resumed
    a.currentTime = 3;
    a.emit('timeupdate');
    expect(svc.getSnapshot().position).toBe(603);
  });

  it('a seek while paused reloads without playing', async () => {
    await svc.load(transcodedTracks, 0, 100);
    el().emit('loadedmetadata');
    const plays = el().plays;
    await svc.seekTo(40);
    el().emit('loadedmetadata');
    expect(el().src).toBe(`${STREAM}&t=40`);
    expect(el().plays).toBe(plays);
  });

  it('a second seek inside the reload window still resumes, once', async () => {
    await startPlaying(100);
    const a = el();
    const plays = a.plays;
    await svc.seekTo(300); // now `loading`
    await svc.seekTo(400); // before the first reload's metadata arrived
    a.emit('loadedmetadata'); // both handlers see it; only the latest load acts
    expect(a.src).toBe(`${STREAM}&t=400`);
    expect(a.plays).toBe(plays + 1);
  });

  it('a pause inside the reload window holds: the new stream does not start', async () => {
    await startPlaying(100);
    const a = el();
    const plays = a.plays;
    await svc.seekTo(600); // reloads, meaning to play on
    await svc.pause(); // e.g. the sleep timer firing before the new stream loaded
    expect(svc.getSnapshot()).toMatchObject({ state: 'paused', position: 600 });
    a.emit('loadedmetadata');
    expect(a.plays).toBe(plays);
    expect(a.paused).toBe(true);
    expect(svc.getSnapshot().state).toBe('paused');
    // The play button still starts it from there.
    await svc.play();
    expect(a.src).toBe(`${STREAM}&t=600`);
    expect(a.plays).toBe(plays + 1);
  });

  it('a seek during a network stall keeps playing', async () => {
    await startPlaying(100);
    const a = el();
    a.emit('waiting'); // the stream stalls: `loading`, but the element is not paused
    expect(svc.getSnapshot().state).toBe('loading');
    const plays = a.plays;
    await svc.seekTo(600); // a skip while it buffers
    a.emit('loadedmetadata');
    expect(a.src).toBe(`${STREAM}&t=600`);
    expect(a.plays).toBe(plays + 1); // not left paused for the stall watchdog to error
  });

  it('a new load forgets the pause before it: no early start, no extra request', async () => {
    await svc.configure({
      autoRewindMax: 30,
      jumpForward: 30,
      jumpBackward: 15,
      smartSpeed: false,
      voiceBoost: false,
      headphoneKeys: 'skip',
    });
    await startPlaying(200);
    await svc.pause();
    now += 10 * 60_000; // long enough to read as a stale transcode
    await svc.load(transcodedTracks, 1, 50); // another chapter or book, from 50 s
    el().emit('loadedmetadata');
    await svc.play();
    expect(el().src).toBe(`${STREAM2}&t=50`); // not re-requested 30 s early
    expect(el().paused).toBe(false);
  });

  it('clamps a seek into the file, short of its very end', async () => {
    await startPlaying(0);
    await svc.seekTo(5000);
    expect(el().src).toBe(`${STREAM}&t=999`);
    await svc.seekTo(-20);
    expect(el().src).toBe(STREAM);
  });

  it('a seek to the very end requests the last second, not an empty stream', async () => {
    await startPlaying(100);
    const a = el();
    await svc.seekTo(1000); // skip forward / a drag to the end of the file
    expect(a.src).toBe(`${STREAM}&t=999`);
    expect(svc.getSnapshot()).toMatchObject({ position: 999, state: 'loading' });
    // That last second plays out and the file ends for real: on to the next one.
    a.emit('loadedmetadata');
    a.emit('playing');
    a.currentTime = 1;
    a.emit('timeupdate');
    expect(svc.getSnapshot().position).toBe(1000);
    a.reachEnd();
    expect(a.src).toBe(STREAM2);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0 });
  });

  it('skipToTrack requests the other file at its position', async () => {
    await startPlaying(0);
    await svc.skipToTrack(1, 50);
    expect(el().src).toBe(`${STREAM2}&t=50`);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 50, duration: 500 });
  });

  // A re-pair while the book plays: the old token may be revoked, so the engine's next
  // request (a seek of the transcoded stream, the next file) goes with the new one.
  it('sends its next requests with the addresses a restream gives the same queue', async () => {
    const withNew = (t: PlaybackTrack) => ({ ...t, url: t.url.replace('token=k', 'token=n') });
    await startPlaying(100);
    svc.restream?.(transcodedTracks.map(withNew));
    await svc.seekTo(300);
    expect(el().src).toBe(`${STREAM.replace('token=k', 'token=n')}&t=300`);
    await svc.skipToTrack(1, 0);
    expect(el().src).toBe(STREAM2.replace('token=k', 'token=n'));
  });

  it('ignores a restream of another queue', async () => {
    await startPlaying(100);
    svc.restream?.(directTracks);
    await svc.skipToTrack(1, 0);
    expect(el().src).toBe(STREAM2);
  });

  it('a load (the store retry path) reloads at the track-absolute position', async () => {
    await startPlaying(100);
    el().currentTime = 20;
    el().emit('timeupdate'); // at 120
    await svc.load(transcodedTracks, 0, svc.getSnapshot().position);
    expect(el().src).toBe(`${STREAM}&t=120`);
  });

  it.each([
    { transcoded: true, shared: false },
    { transcoded: true, shared: true },
    { transcoded: false, shared: true },
  ])(
    'resumes with the pause age of this place (transcoded $transcoded, shared $shared)',
    async ({ transcoded, shared }) => {
      await svc.configure({
        autoRewindMax: 30,
        jumpForward: 30,
        jumpBackward: 15,
        smartSpeed: false,
        voiceBoost: false,
        headphoneKeys: 'skip',
      });
      await svc.load(transcoded ? transcodedTracks : directTracks, 0, 200);
      el().emit('loadedmetadata');
      await svc.play();
      el().emit('playing');
      el().currentTime = transcoded ? 10 : 210;
      el().emit('timeupdate');
      await svc.pause();
      now += 8_000;
      if (shared) {
        await svc.seekTo(300);
        svc.forgetPauseAge!();
      }
      await svc.play();
      if (transcoded) {
        expect(el().src).toBe(`${STREAM}&t=${shared ? 300 : 202}`);
        el().emit('loadedmetadata');
      } else {
        expect(el().currentTime).toBe(300);
      }
      expect(el().paused).toBe(false);
    },
  );

  it('a short pause resumes the same connection', async () => {
    await startPlaying(200);
    const src = el().src;
    await svc.pause();
    now += 5_000;
    await svc.play();
    expect(el().src).toBe(src);
    expect(el().paused).toBe(false);
  });

  it('a long pause re-requests at the position (the transcode may be gone)', async () => {
    await startPlaying(200);
    el().currentTime = 30;
    el().emit('timeupdate'); // at 230
    await svc.pause();
    now += 10 * 60_000;
    await svc.play();
    expect(el().src).toBe(`${STREAM}&t=230`);
  });

  // A book loaded and left unplayed holds a transcode nobody reads, which the server's idle
  // end (or a proxy) can drop: its first play asks again, as after a long pause.
  it('a load left unplayed a long time re-requests on its first play', async () => {
    await svc.load(transcodedTracks, 0, 250);
    el().emit('loadedmetadata');
    now += 10 * 60_000;
    await svc.play();
    expect(el().src).toBe(`${STREAM}&t=250`);
    expect(svc.getSnapshot().state).toBe('loading');
    const plays = el().plays;
    el().emit('loadedmetadata');
    expect(el().plays).toBe(plays + 1);
  });

  it('a load played soon reads the stream it already asked for', async () => {
    await svc.load(transcodedTracks, 0, 250);
    const a = el();
    a.emit('loadedmetadata');
    const loads = a.loads;
    now += 5_000;
    await svc.play();
    expect(a.loads).toBe(loads);
    expect(a.paused).toBe(false);
  });

  // No gesture yet (a book opened by a link): the browser refuses the first play, and the
  // load it was for stays unread.
  it('a first play the browser refused leaves the load unread for a play long after', async () => {
    await svc.load(transcodedTracks, 0, 250);
    el().emit('loadedmetadata');
    jest
      .spyOn(FakeAudio.prototype, 'play')
      .mockRejectedValueOnce(Object.assign(new Error('refused'), { name: 'NotAllowedError' }));
    await expect(svc.play()).rejects.toBeInstanceOf(AutoplayBlockedError);
    now += 10 * 60_000;
    await svc.play();
    expect(el().src).toBe(`${STREAM}&t=250`);
    expect(svc.getSnapshot().state).toBe('loading');
  });

  // An OS interruption or a headset unplugged pauses the element without `pause()`.
  it('a pause the element made itself, left a long time, re-requests on play', async () => {
    await startPlaying(200);
    el().currentTime = 30;
    el().emit('timeupdate'); // at 230
    el().pause();
    now += 10 * 60_000;
    await svc.play();
    expect(el().src).toBe(`${STREAM}&t=230`);
  });

  it('a pause the element made and undid itself leaves a later short pause alone', async () => {
    await startPlaying(200);
    const a = el();
    const src = a.src;
    a.pause();
    now += 10 * 60_000;
    // The browser resumes it (audio focus back after a transient loss).
    void a.play();
    a.emit('playing');
    await svc.pause();
    now += 5_000;
    await svc.play();
    expect(el()).toBe(a);
    expect(a.src).toBe(src);
    expect(a.paused).toBe(false);
  });

  // The interruption lands in the start window: a play is out, 'playing' not yet reported.
  it('a pause the element made before a play began, left a long time, re-requests on play', async () => {
    await svc.load(transcodedTracks, 0, 200);
    el().emit('loadedmetadata');
    await svc.play(); // asked, still buffering: no 'playing' yet
    el().pause();
    expect(svc.getSnapshot().state).toBe('paused');
    now += 10 * 60_000;
    await svc.play();
    expect(el().src).toBe(`${STREAM}&t=200`);
    expect(svc.getSnapshot().state).toBe('loading');
  });

  // A play that never started reads nothing: the clock runs on from the load through it.
  it('a play that never started and a pause leave the load unread from the load', async () => {
    await svc.load(transcodedTracks, 0, 250);
    el().emit('loadedmetadata');
    const loads = el().loads;
    now += 29_000;
    await svc.play(); // asked, still buffering: no 'playing'
    await svc.pause();
    now += 29_000; // 58 s since the load, 29 s since the pause
    await svc.play();
    expect(el().loads).toBe(loads + 1);
    expect(el().src).toBe(`${STREAM}&t=250`);
  });

  it('an autoplaying load that never played is unread from the load', async () => {
    await startPlaying(200);
    await svc.seekTo(600); // reloads, meaning to play on
    el().emit('loadedmetadata'); // plays on metadata; no 'playing' yet
    now += 29_000;
    await svc.pause();
    now += 2_000; // 31 s since the load, 2 s since the pause
    const loads = el().loads;
    await svc.play();
    expect(el().loads).toBe(loads + 1);
  });

  it('a pause the element made in the start window ends the play intent', async () => {
    await svc.load(transcodedTracks, 0, 200);
    el().emit('loadedmetadata');
    await svc.play(); // asked, still buffering: no 'playing' yet
    el().pause(); // an OS interruption
    const plays = el().plays;
    await svc.seekTo(400);
    el().emit('loadedmetadata');
    expect(el().src).toBe(`${STREAM}&t=400`);
    expect(el().plays).toBe(plays); // the seek does not start the book
    await svc.skipToTrack(1, 0);
    el().emit('loadedmetadata');
    expect(el().src).toBe(STREAM2);
    expect(el().plays).toBe(plays); // nor does a skip
  });

  // Firefox (and a 'pause' queued just before the src changed) fires one while the new load
  // waits on its metadata: the browser's own, never the listener's.
  it("a 'pause' while an autoplaying load waits on its metadata keeps its autoplay", async () => {
    await startPlaying(100);
    const a = el();
    const plays = a.plays;
    await svc.seekTo(600); // reloads, meaning to play on
    expect(a.paused).toBe(true); // the load algorithm paused it
    a.emit('pause');
    a.emit('loadedmetadata');
    expect(a.plays).toBe(plays + 1);
    expect(a.paused).toBe(false);
  });

  it('a pause the element made after a play inside a load ends that load autoplay', async () => {
    await svc.load(transcodedTracks, 0, 200);
    const a = el();
    await svc.play(); // asked before the metadata: the element plays from here
    a.pause(); // an OS interruption, still before the metadata
    const plays = a.plays;
    a.emit('loadedmetadata');
    expect(a.plays).toBe(plays); // the load does not start the book after it
    expect(a.paused).toBe(true);
  });

  it("a 'pause' that lands after a play went out keeps the play intent", async () => {
    await svc.load(transcodedTracks, 0, 200);
    el().emit('loadedmetadata');
    await svc.play(); // the element is no longer paused
    el().emit('pause'); // a stale one, queued before the play
    const plays = el().plays;
    await svc.seekTo(400);
    el().emit('loadedmetadata');
    expect(el().plays).toBe(plays + 1);
  });

  it('the same pause while a seek reloads the stream under a playing book', async () => {
    await startPlaying(200);
    await svc.seekTo(600);
    el().emit('loadedmetadata'); // plays on metadata; no 'playing' yet
    const loads = el().loads;
    el().pause();
    now += 10 * 60_000;
    await svc.play();
    expect(el().loads).toBe(loads + 1);
    expect(el().src).toBe(`${STREAM}&t=600`);
  });

  it('a seek before the first play, left a long time, asks again from there', async () => {
    await svc.load(transcodedTracks, 0, 100);
    el().emit('loadedmetadata');
    await svc.seekTo(40);
    el().emit('loadedmetadata');
    const loads = el().loads;
    now += 10 * 60_000;
    await svc.play();
    expect(el().loads).toBe(loads + 1);
    expect(el().src).toBe(`${STREAM}&t=40`);
  });

  it('an early end reloads where it stopped; a real end advances', async () => {
    await startPlaying(0);
    const a = el();
    a.currentTime = 400;
    a.emit('ended'); // the connection died at 400 of 1000
    expect(a.src).toBe(`${STREAM}&t=400`);
    expect(svc.getSnapshot().trackIndex).toBe(0);
    // It dies again without real progress: accept it as the end and move on.
    a.currentTime = 1;
    a.emit('ended');
    expect(a.src).toBe(STREAM2);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0 });
    // The next file finishing normally ends the book.
    a.currentTime = 498;
    a.emit('ended');
    expect(svc.getSnapshot().state).toBe('ended');
  });

  it('a pause as a stream dies early holds where it stopped', async () => {
    await startPlaying(0);
    const a = el();
    const plays = a.plays;
    a.currentTime = 400; // the connection died at 400 of 1000
    await a.reachEndWith('pause', () => svc.pause());
    a.emit('loadedmetadata');
    expect(a.src).toBe(`${STREAM}&t=400`);
    expect(a.plays).toBe(plays);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 0, position: 400, state: 'paused' });
  });

  it('swaps from a transcoded stream to the local copy with no offset left over', async () => {
    jest.useFakeTimers();
    try {
      await startPlaying(300);
      const streaming = el();
      const local: PlaybackTrack[] = transcodedTracks.map((t, i) => ({
        id: t.id,
        url: `file:///local/${i}.ac3`,
        title: t.title,
        duration: t.duration,
      }));
      const swap = svc.swapTo!(local, 0, 300);
      const pending = el();
      expect(pending).not.toBe(streaming);
      expect(pending.src).toBe('file:///local/0.ac3');
      pending.emit('loadedmetadata');
      expect(pending.currentTime).toBe(300); // a local file seeks in place
      pending.readyState = 4;
      pending.emit('canplay');
      expect(await swap).toBe('swapped');
      expect(streaming.src).toBe(''); // the transcode connection is closed
      pending.currentTime = 310;
      pending.emit('timeupdate');
      expect(svc.getSnapshot().position).toBe(310); // not 310 + the old offset
      // ...and a seek on the local file is an ordinary in-place seek.
      const loads = pending.loads;
      await svc.seekTo(50);
      expect(pending.loads).toBe(loads);
      expect(pending.currentTime).toBe(50);
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves a direct stream exactly as before', async () => {
    const direct: PlaybackTrack[] = [{ id: '2:x', url: 'https://s/x.mp3?token=k', title: 'B' }];
    await svc.load(direct, 0, 70);
    const a = el();
    expect(a.src).toBe('https://s/x.mp3?token=k');
    a.emit('loadedmetadata');
    expect(a.currentTime).toBe(70); // seeks the element itself
    a.duration = 900;
    a.emit('durationchange');
    expect(svc.getSnapshot().duration).toBe(900);
    const loads = a.loads;
    await svc.seekTo(120);
    expect(a.loads).toBe(loads); // byte-range seek, no reload
    expect(a.currentTime).toBe(120);
  });
});

describe('WebPlaybackService file boundaries (direct tracks)', () => {
  const realAudio = (globalThis as { Audio?: unknown }).Audio;
  let svc: PlaybackService;
  /** Every state the engine reported, in order. */
  let states: PlaybackState[];

  beforeEach(() => {
    FakeAudio.all = [];
    (globalThis as { Audio?: unknown }).Audio = FakeAudio;
    svc = createPlaybackService();
    states = [];
    svc.subscribe((s) => void states.push(s.state));
  });
  afterEach(() => {
    (globalThis as { Audio?: unknown }).Audio = realAudio;
  });

  /** Load file `index` and get the engine to `playing`; `states` records from there. */
  async function startPlaying(index: number) {
    await svc.load(directTracks, index, 0);
    el().emit('loadedmetadata');
    await svc.play();
    el().emit('playing');
    states.length = 0;
  }

  describe('a swap to the local copy still buffering', () => {
    const local = directTracks.map((t, i) => ({ ...t, url: `https://s/local/${i}.mp3` }));
    /** The swap's element gets ready at its place. */
    function ready(pending: FakeAudio) {
      pending.emit('loadedmetadata');
      pending.readyState = 4;
      pending.emit('canplay');
    }
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('keeps a pause made meanwhile once it swaps in', async () => {
      await startPlaying(0);
      const streaming = el();
      const swap = svc.swapTo!(local, 0, 0);
      const pending = el();
      expect(pending).not.toBe(streaming);
      // Paused while the copy buffers (the listener, or another tab began playing).
      await svc.pause();
      expect(svc.getSnapshot().state).toBe('paused');
      ready(pending);
      expect(await swap).toBe('swapped');
      expect(pending.plays).toBe(0);
      expect(svc.getSnapshot().state).toBe('paused');
      expect(states).not.toContain('playing');
    });

    it('switches to nothing once the book was reset meanwhile (a stop, a cast taking over)', async () => {
      await startPlaying(0);
      const swap = svc.swapTo!(local, 0, 30);
      const pending = el();
      await svc.reset();
      ready(pending);
      expect(await swap).toBe('refused');
      expect(pending.src).toBe(''); // let go, never played
      expect(pending.plays).toBe(0);
      expect(svc.getSnapshot().state).toBe('idle');
    });

    it('keeps what another load put in meanwhile (another book started)', async () => {
      await startPlaying(0);
      const streaming = el();
      const swap = svc.swapTo!(local, 0, 30);
      const pending = el();
      await svc.load(directTracks, 1, 0);
      ready(pending);
      expect(await swap).toBe('refused');
      expect(pending.src).toBe('');
      expect(pending.plays).toBe(0);
      expect(streaming.src).toBe(FILE2);
      expect(svc.getSnapshot().trackIndex).toBe(1);
    });

    it('re-seeks the buffered copy after a same-file seek', async () => {
      await startPlaying(0);
      const streaming = el();
      const swap = svc.swapTo!(local, 0, 30);
      const pending = el();
      await svc.seekTo(45);
      ready(pending);
      expect(await swap).toBe('swapped');
      expect(pending.currentTime).toBe(45);
      expect(streaming.src).toBe('');
      expect(svc.getSnapshot().position).toBe(45);
    });

    it('counts the auto-rewind of a play after a pause meanwhile as a move', async () => {
      await svc.configure({
        autoRewindMax: 30,
        jumpForward: 30,
        jumpBackward: 15,
        smartSpeed: false,
        voiceBoost: false,
        headphoneKeys: 'skip',
      });
      await startPlaying(0);
      const streaming = el();
      streaming.currentTime = 30;
      const swap = svc.swapTo!(local, 0, 30);
      const pending = el();
      await svc.pause();
      jest.advanceTimersByTime(5_000);
      await svc.play(); // rewinds the stream in place
      ready(pending);
      expect(await swap).toBe('swapped');
      expect(pending.currentTime).toBeLessThan(30);
      expect(pending.currentTime).toBeGreaterThan(0);
    });

    it('keeps the stream on a file the listener moved to meanwhile, as a move', async () => {
      await startPlaying(0);
      const streaming = el();
      const swap = svc.swapTo!(local, 0, 30);
      const pending = el();
      await svc.skipToTrack(1);
      ready(pending);
      expect(await swap).toBe('moved');
      expect(pending.plays).toBe(0);
      expect(streaming.src).toBe(FILE2);
    });

    it('catches up with the stream when the copy takes seconds to buffer', async () => {
      await startPlaying(0);
      const streaming = el();
      streaming.currentTime = 30;
      const swap = svc.swapTo!(local, 0, 30);
      const pending = el();
      pending.emit('loadedmetadata');
      streaming.currentTime = 36;
      pending.readyState = 4;
      pending.emit('canplay');
      pending.emit('seeked');
      expect(await swap).toBe('swapped');
      expect(pending.currentTime).toBe(36);
      expect(svc.getSnapshot().position).toBe(36);
    });

    it('refuses a copy that never becomes playable', async () => {
      await startPlaying(0);
      const streaming = el();
      const swap = svc.swapTo!(local, 0, 30);
      const pending = el();
      pending.emit('error');
      expect(await swap).toBe('refused');
      expect(pending.src).toBe('');
      expect(streaming.src).toBe(FILE1);
    });

    it('asks again from a seek the copy was still following at the deadline', async () => {
      await startPlaying(0);
      const swap = svc.swapTo!(local, 0, 30);
      const pending = el();
      pending.emit('loadedmetadata');
      await svc.seekTo(45);
      jest.advanceTimersByTime(8_000);
      expect(await swap).toBe('moved');
      expect(pending.src).toBe('');
    });

    it('refuses a copy still buffering at the deadline when nothing moved', async () => {
      await startPlaying(0);
      const swap = svc.swapTo!(local, 0, 30);
      el().emit('loadedmetadata');
      jest.advanceTimersByTime(8_000);
      expect(await swap).toBe('refused');
    });

    it('tells the switch before its first report in the new order, and never a refusal', async () => {
      await startPlaying(0);
      const seen: (number | 'switch')[] = [];
      svc.subscribe((s) => void seen.push(s.trackIndex));
      const onSwitch = () => void seen.push('switch');
      // The copy holds the playing file at index 1.
      const swap = svc.swapTo!([local[1], local[0]], 1, 30, undefined, undefined, onSwitch);
      const pending = el();
      seen.length = 0;
      ready(pending);
      expect(await swap).toBe('swapped');
      expect(seen.indexOf('switch')).toBe(0);
      expect(seen.slice(1).every((index) => index === 1)).toBe(true);

      seen.length = 0;
      const refused = svc.swapTo!(local, 0, 30, undefined, undefined, onSwitch);
      const dropped = el();
      await svc.skipToTrack(0, 45);
      ready(dropped);
      expect(await refused).toBe('moved');
      expect(seen).not.toContain('switch');
    });

    it('plays the swapped-in copy at a volume set while it buffered', async () => {
      await startPlaying(0);
      const swap = svc.swapTo!(local, 0, 30);
      const pending = el();
      await svc.setVolume(0.25); // the sleep timer's fade
      ready(pending);
      expect(await swap).toBe('swapped');
      expect(pending.volume).toBe(0.25);
    });

    it('plays the swapped-in copy at a speed set while it buffered', async () => {
      await startPlaying(0);
      const swap = svc.swapTo!(local, 0, 30);
      const pending = el();
      await svc.setRate(1.5);
      ready(pending);
      expect(await swap).toBe('swapped');
      expect(pending.plays).toBe(1);
      expect(pending.playbackRate).toBe(1.5);
      expect(pending.defaultPlaybackRate).toBe(1.5);
    });
  });

  it('a `playing` that arrives after a pause is not reported: the element is paused', async () => {
    await svc.load(directTracks, 0, 0);
    const a = el();
    a.emit('loadedmetadata');
    await svc.play();
    states.length = 0;
    // The browser queued the element's `playing`; a pause lands before it is delivered (the
    // listener's, or this tab giving way to another tab's play).
    await svc.pause();
    a.emit('playing');
    expect(states).toEqual(['paused']);
    expect(svc.getSnapshot().state).toBe('paused');
  });

  it('moves on at the natural end of a file without ever reporting a pause', async () => {
    await startPlaying(0);
    const a = el();
    const plays = a.plays;
    a.reachEnd(); // 'pause', then 'ended'
    expect(a.src).toBe(FILE2);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0, state: 'loading' });
    a.emit('loadedmetadata');
    expect(a.plays).toBe(plays + 1); // the next file starts on its own
    a.emit('playing');
    // No 'paused' in between: the store keeps its play intent across the boundary.
    expect(states).toEqual(['loading', 'playing']);
  });

  it('still reports the pause, then the end, at the end of the last file', async () => {
    await startPlaying(1);
    el().reachEnd();
    expect(states).toEqual(['paused', 'ended']);
  });

  it('a pause while the next file loads holds: it does not start on its own', async () => {
    await startPlaying(0);
    const a = el();
    a.reachEnd(); // on to file 2, meaning to play
    const plays = a.plays;
    await svc.pause(); // e.g. the sleep timer stopping the book at this chapter's end
    a.emit('loadedmetadata');
    expect(a.plays).toBe(plays);
    expect(a.paused).toBe(true);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, state: 'paused' });
  });

  // fe#681: the element has ended, so a pause() there does nothing to it, and the next file
  // loaded playing.
  it.each(END_STEPS)(
    "a pause at the '%s' of a file's end holds: the next file waits at its start",
    async (step) => {
      await startPlaying(0);
      const a = el();
      const plays = a.plays;
      await a.reachEndWith(step, () => svc.pause());
      a.emit('loadedmetadata');
      expect(a.src).toBe(FILE2);
      expect(a.plays).toBe(plays);
      expect(a.paused).toBe(true);
      // Settled on `paused`, never left on a spinner.
      expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 0, state: 'paused' });
      // Play goes on from there, and the next end plays on again by itself.
      await svc.play();
      a.emit('playing');
      expect(a.src).toBe(FILE2);
      expect(a.plays).toBe(plays + 1);
      expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, state: 'playing' });
    },
  );

  it('a play pressed after a pause at the end of a file plays on into the next', async () => {
    await startPlaying(0);
    const a = el();
    const plays = a.plays;
    await a.reachEndWith('pause', () => svc.pause());
    await svc.play(); // before the next file's metadata
    a.emit('loadedmetadata');
    a.emit('playing');
    expect(a.plays).toBeGreaterThan(plays);
    expect(a.paused).toBe(false);
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, state: 'playing' });
  });

  it('a paused file sought to its end moves on to the next without playing it', async () => {
    await startPlaying(0);
    const a = el();
    await svc.pause();
    const plays = a.plays;
    await svc.seekTo(600);
    a.reachEnd(); // a browser ends a paused element sought to its end too
    a.emit('loadedmetadata');
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, state: 'paused' });
    expect(a.plays).toBe(plays);
  });

  it('a pause at the end of the last file still ends the book, and no skip after it plays', async () => {
    await startPlaying(1);
    const a = el();
    await a.reachEndWith('timeupdate', () => svc.pause());
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, state: 'ended' });
    const plays = a.plays;
    await svc.skipToTrack(0, 30);
    a.emit('loadedmetadata');
    expect(a.plays).toBe(plays);
  });

  it('a skip after the book played out waits for the play button', async () => {
    await startPlaying(1);
    const a = el();
    a.reachEnd();
    const plays = a.plays;
    await svc.skipToTrack(0, 30);
    a.emit('loadedmetadata');
    expect(a.plays).toBe(plays);
  });

  it('a skip while the next file loads keeps playing', async () => {
    await startPlaying(0);
    const a = el();
    a.reachEnd(); // file 2 loading, not playing yet
    await svc.skipToTrack(0, 30); // e.g. a chapter picked before it started
    const plays = a.plays;
    a.emit('loadedmetadata');
    expect(a.src).toBe(FILE1);
    expect(a.currentTime).toBe(30);
    expect(a.plays).toBe(plays + 1);
  });

  it('a file that fails to load leaves no intent to play behind', async () => {
    await startPlaying(0);
    const a = el();
    a.reachEnd(); // file 2 loading, meaning to play...
    a.emit('error'); // ...but it never loads
    expect(svc.getSnapshot().state).toBe('error');
    await svc.skipToTrack(0, 30); // a later chapter pick waits for the play button
    const plays = a.plays;
    a.emit('loadedmetadata');
    expect(a.plays).toBe(plays);
    expect(a.paused).toBe(true);
  });
});

describe('WebPlaybackService autoplay policy', () => {
  const realAudio = (globalThis as { Audio?: unknown }).Audio;
  let svc: PlaybackService;
  const direct: PlaybackTrack[] = [{ id: '2:x', url: 'https://s/x.mp3?token=k', title: 'B' }];
  const refuse = (name: string) =>
    jest
      .spyOn(FakeAudio.prototype, 'play')
      .mockRejectedValueOnce(Object.assign(new Error('refused'), { name }));

  beforeEach(() => {
    FakeAudio.all = [];
    (globalThis as { Audio?: unknown }).Audio = FakeAudio;
    svc = createPlaybackService();
  });
  afterEach(() => {
    (globalThis as { Audio?: unknown }).Audio = realAudio;
    jest.restoreAllMocks();
  });

  it('reports a NotAllowedError (no user gesture yet) as AutoplayBlockedError, paused', async () => {
    await svc.load(direct, 0, 70);
    refuse('NotAllowedError');
    await expect(svc.play()).rejects.toBeInstanceOf(AutoplayBlockedError);
    expect(svc.getSnapshot().state).toBe('paused');
  });

  it('does the same for a transcoded track', async () => {
    await svc.load(transcodedTracks, 0, 0);
    refuse('NotAllowedError');
    await expect(svc.play()).rejects.toBeInstanceOf(AutoplayBlockedError);
    expect(svc.getSnapshot().state).toBe('paused');
  });

  it('reports a source that failed (no supported sources) as PlaybackStartError audio, errored', async () => {
    await svc.load(direct, 0, 70);
    el().fail();
    refuse('NotSupportedError');
    const played = svc.play();
    await expect(played).rejects.toBeInstanceOf(PlaybackStartError);
    await expect(played).rejects.toMatchObject({ reason: 'audio' });
    expect(svc.getSnapshot()).toMatchObject({ state: 'error', position: 70 });
  });

  it('reads an AbortError from an errored element as the same failure', async () => {
    await svc.load(direct, 0, 0);
    el().fail();
    refuse('AbortError');
    await expect(svc.play()).rejects.toMatchObject({ name: 'PlaybackStartError', reason: 'audio' });
    expect(svc.getSnapshot().state).toBe('error');
  });

  it('lets an AbortError from a healthy element go: a pause or the next source took over', async () => {
    await svc.load(direct, 0, 0);
    refuse('AbortError');
    await expect(svc.play()).resolves.toBeUndefined();
    expect(svc.getSnapshot().state).not.toBe('error');
  });

  it('passes any other play() failure through untouched', async () => {
    await svc.load(direct, 0, 0);
    refuse('TypeError');
    await expect(svc.play()).rejects.toMatchObject({ name: 'TypeError' });
    expect(svc.getSnapshot().state).not.toBe('paused');
  });
});

describe('WebPlaybackService placing a load at its position', () => {
  const realAudio = (globalThis as { Audio?: unknown }).Audio;
  let svc: PlaybackService;
  beforeEach(() => {
    FakeAudio.all = [];
    (globalThis as { Audio?: unknown }).Audio = FakeAudio;
    svc = createPlaybackService();
  });
  afterEach(() => {
    (globalThis as { Audio?: unknown }).Audio = realAudio;
  });

  it("ignores the load's own timeupdate at 0 before the metadata, then reports again", async () => {
    await svc.load(directTracks, 1, 420);
    const a = el();
    // The load algorithm queues a timeupdate at the reset currentTime 0.
    a.emit('timeupdate');
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 420 });
    a.emit('loadedmetadata'); // the seek to 420 is made
    expect(a.currentTime).toBe(420);
    a.currentTime = 421;
    a.emit('timeupdate');
    expect(svc.getSnapshot().position).toBe(421);
  });

  it('a source that fails keeps the place it was loaded at', async () => {
    await svc.load(directTracks, 1, 420);
    const a = el();
    a.emit('timeupdate');
    a.fail();
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 420, state: 'error' });
  });

  it('is placed by a seeked too', async () => {
    await svc.load(directTracks, 0, 30);
    const a = el();
    a.currentTime = 30;
    a.emit('seeked');
    a.currentTime = 31;
    a.emit('timeupdate');
    expect(svc.getSnapshot().position).toBe(31);
  });

  it('a seek before the metadata holds: the load places the element there (fe#155)', async () => {
    await svc.load(directTracks, 0, 30);
    const a = el();
    await svc.seekTo(250);
    a.currentTime = 0; // the load algorithm resets it meanwhile
    a.emit('loadedmetadata');
    expect(a.currentTime).toBe(250);
    a.currentTime = 251;
    a.emit('timeupdate');
    expect(svc.getSnapshot().position).toBe(251);
    // The next load starts with no seek of its own.
    await svc.skipToTrack(1, 40);
    a.emit('loadedmetadata');
    expect(a.currentTime).toBe(40);
  });

  it('asks again for a source that failed, with a fresh url, until one loads (fe#155)', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(77);
    try {
      await svc.load(directTracks, 0, 30);
      const a = el();
      expect(a.src).toBe(FILE1);
      a.fail();
      // Retry: the store loads the same track again.
      await svc.load(directTracks, 0, 30);
      expect(a.src).toBe(`${FILE1}&retry=77`);
      a.emit('loadedmetadata');
      // Loaded: the next load of it is the plain url again.
      await svc.load(directTracks, 0, 30);
      expect(a.src).toBe(FILE1);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('places every load again: a skip ignores its 0 until it is placed', async () => {
    await svc.load(directTracks, 0, 0);
    const a = el();
    a.emit('loadedmetadata');
    a.currentTime = 12;
    a.emit('timeupdate');
    expect(svc.getSnapshot().position).toBe(12);
    await svc.skipToTrack(1, 200);
    a.emit('timeupdate'); // the reset 0 of the new source
    expect(svc.getSnapshot()).toMatchObject({ trackIndex: 1, position: 200 });
  });
});

describe('freshUrl', () => {
  it("adds a retry stamp, leaving a download's offline url as it is", () => {
    expect(freshUrl(FILE1, 5)).toBe(`${FILE1}&retry=5`);
    expect(freshUrl('https://s/x.mp3', 5)).toBe('https://s/x.mp3?retry=5');
    expect(freshUrl('https://h/web/_offline/c1/2/b/0.mp3', 5)).toBe(
      'https://h/web/_offline/c1/2/b/0.mp3',
    );
  });
});

describe('sourceFor', () => {
  it('is the track url at offset 0 for a direct stream', () => {
    expect(sourceFor({ id: 'x', url: 'u?a=1', title: 'T' }, 40)).toEqual({
      url: 'u?a=1',
      offset: 0,
    });
  });

  it('starts a transcoded stream at the clamped position, short of the very end', () => {
    const track = { id: 'x', url: 'u?transcode=1', title: 'T', duration: 100, transcoded: true };
    expect(sourceFor(track, 40)).toEqual({ url: 'u?transcode=1&t=40', offset: 40 });
    expect(sourceFor(track, 100)).toEqual({ url: 'u?transcode=1&t=99', offset: 99 });
    expect(sourceFor(track, 400)).toEqual({ url: 'u?transcode=1&t=99', offset: 99 });
  });
});

describe('WebPlaybackService Media Session (transcoded tracks)', () => {
  const realAudio = (globalThis as { Audio?: unknown }).Audio;
  const g = globalThis as unknown as { MediaMetadata?: unknown };
  const realMetadata = g.MediaMetadata;
  const handlers = new Map<string, unknown>();
  const setPositionState = jest.fn();

  beforeEach(() => {
    FakeAudio.all = [];
    handlers.clear();
    setPositionState.mockReset();
    (globalThis as { Audio?: unknown }).Audio = FakeAudio;
    g.MediaMetadata = class {
      constructor(public init: unknown) {}
    };
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        metadata: null,
        setActionHandler: (name: string, fn: unknown) => handlers.set(name, fn),
        setPositionState,
      },
    });
  });
  afterEach(() => {
    (globalThis as { Audio?: unknown }).Audio = realAudio;
    g.MediaMetadata = realMetadata;
    delete (navigator as { mediaSession?: unknown }).mediaSession;
  });

  it('reports the track-absolute position and known duration, and routes the scrubber', async () => {
    const svc = createPlaybackService();
    await svc.load(transcodedTracks, 0, 250);
    el().emit('loadedmetadata');
    el().currentTime = 4;
    el().emit('timeupdate');
    expect(setPositionState).toHaveBeenLastCalledWith({
      duration: 1000,
      playbackRate: 1,
      position: 254,
    });
    // The OS scrubber seeks through the engine (a re-request), not the element.
    const seekto = handlers.get('seekto') as (d: { seekTime?: number }) => void;
    seekto({ seekTime: 700 });
    expect(el().src).toBe(`${STREAM}&t=700`);
  });

  it('signals only a Media Session play, before the element plays', async () => {
    const svc = createPlaybackService();
    await svc.load(transcodedTracks, 0, 0);
    const signalled = jest.fn(() => {
      expect(el().paused).toBe(true);
      return false;
    });
    svc.onRemotePlay!(signalled);
    await svc.play();
    expect(signalled).not.toHaveBeenCalled();
    await svc.pause();
    (handlers.get('play') as () => void)();
    expect(signalled).toHaveBeenCalledTimes(1);
    expect(el().paused).toBe(false);
  });

  it('plays nothing itself when the store plays the book', async () => {
    const svc = createPlaybackService();
    await svc.load(transcodedTracks, 0, 0);
    const play = jest.spyOn(el(), 'play');
    svc.onRemotePlay!(() => true);
    (handlers.get('play') as () => void)();
    expect(play).not.toHaveBeenCalled();
    svc.onRemotePlay!(() => false);
    (handlers.get('play') as () => void)();
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('cancels a refused OS play and a press on the OS pause control', async () => {
    const svc = createPlaybackService();
    await svc.load(transcodedTracks, 0, 0);
    const cancelled = jest.fn();
    svc.onPauseAsked!(cancelled);
    jest.spyOn(el(), 'play').mockRejectedValueOnce({ name: 'NotAllowedError' });
    (handlers.get('play') as () => void)();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(svc.getSnapshot().state).toBe('paused');
    (handlers.get('pause') as () => void)();
    expect(cancelled).toHaveBeenCalledTimes(2);
  });

  it('sends the OS seeks through the store when it listens', async () => {
    const svc = createPlaybackService();
    const storeSeek = jest.fn();
    svc.onRemoteSeek!(storeSeek);
    await svc.configure({
      autoRewindMax: 0,
      jumpForward: 30,
      jumpBackward: 15,
      smartSpeed: false,
      voiceBoost: false,
      headphoneKeys: 'skip',
    });
    await svc.load(transcodedTracks, 0, 250);
    const src = el().src;
    (handlers.get('seekto') as (d: { seekTime?: number }) => void)({ seekTime: 20 });
    (handlers.get('seekbackward') as () => void)();
    (handlers.get('seekforward') as () => void)();
    // The store's seek lowers the resume floor and saves; the engine is not seeked behind
    // its back.
    expect(storeSeek.mock.calls).toEqual([[20], [-15, true], [30, true]]);
    expect(el().src).toBe(src);
  });

  it('skips inside the file itself while no store listens', async () => {
    const svc = createPlaybackService();
    await svc.load(transcodedTracks, 0, 10);
    (handlers.get('seekforward') as () => void)();
    expect(el().src).toBe(`${STREAM}&t=40`);
    (handlers.get('seekbackward') as () => void)();
    (handlers.get('seekbackward') as () => void)();
    (handlers.get('seekbackward') as () => void)();
    expect(svc.getSnapshot().position).toBe(0);
  });

  it('hands next and previous track to the store (fe#247), and does nothing without it', async () => {
    const svc = createPlaybackService();
    await svc.load(transcodedTracks, 0, 250);
    const src = el().src;
    const next = handlers.get('nexttrack') as () => void;
    const previous = handlers.get('previoustrack') as () => void;
    next();
    expect(el().src).toBe(src);
    const pressed = jest.fn();
    svc.onTrackKey!(pressed);
    next();
    previous();
    expect(pressed.mock.calls).toEqual([[1], [-1]]);
    expect(el().src).toBe(src);
  });

  it('hands the position back to the browser for a direct stream', async () => {
    const svc = createPlaybackService();
    await svc.load(transcodedTracks, 0, 0);
    setPositionState.mockClear();
    await svc.load([{ id: 'd', url: 'https://s/d.mp3', title: 'D' }], 0, 0);
    expect(setPositionState).toHaveBeenCalledWith(); // cleared once
    expect(handlers.get('seekto')).toBeNull();
    setPositionState.mockClear();
    el().emit('timeupdate');
    expect(setPositionState).not.toHaveBeenCalled(); // then left alone
  });
});

// fe#155 (server#201): the Media Session cover from another origin loads in CORS mode, as
// the covers on screen do, and reaches the OS as an object URL.
describe('WebPlaybackService Media Session artwork', () => {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    Audio: g.Audio,
    MediaMetadata: g.MediaMetadata,
    fetch: g.fetch,
    location: Object.getOwnPropertyDescriptor(globalThis, 'location'),
  };
  const fetchMock = jest.fn();
  const created: string[] = [];
  const revoked: string[] = [];
  let session: { metadata: { init: { artwork: { src: string }[] } } | null };
  const artwork = () => session.metadata?.init.artwork.map((a) => a.src);
  const COVER = 'https://s/api/v1/libraries/2/cover?path=C&token=k';
  const withCover = (cover: string) => directTracks.map((t) => ({ ...t, artwork: cover }));
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  beforeEach(() => {
    FakeAudio.all = [];
    created.length = 0;
    revoked.length = 0;
    g.Audio = FakeAudio;
    g.MediaMetadata = class {
      constructor(public init: unknown) {}
    };
    g.fetch = fetchMock.mockReset().mockResolvedValue({ ok: true, blob: async () => 'img' });
    jest.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:p/${created.length + 1}`;
      created.push(url);
      return url;
    });
    jest.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void revoked.push(url));
    Object.defineProperty(globalThis, 'location', {
      value: { href: 'https://player.example/web', origin: 'https://player.example' },
      configurable: true,
    });
    session = { metadata: null };
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: Object.assign(session, { setActionHandler: () => {}, setPositionState: () => {} }),
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    g.Audio = saved.Audio;
    g.MediaMetadata = saved.MediaMetadata;
    g.fetch = saved.fetch;
    if (saved.location) Object.defineProperty(globalThis, 'location', saved.location);
    else delete g.location;
    delete (navigator as { mediaSession?: unknown }).mediaSession;
  });

  it("hands another origin's cover over as an object URL fetched in CORS mode", async () => {
    const svc = createPlaybackService();
    await svc.load(withCover(COVER), 0, 0);
    expect(artwork()).toEqual([]); // not the plain URL while it loads
    await settle();
    expect(fetchMock).toHaveBeenCalledWith(COVER, {
      mode: 'cors',
      credentials: 'omit',
      signal: expect.any(AbortSignal),
    });
    expect(artwork()).toEqual(['blob:p/1']);
    // The next file keeps the same cover: no second fetch.
    await svc.skipToTrack(1);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(artwork()).toEqual(['blob:p/1']);
  });

  it('revokes the object URL when the cover changes or playback ends', async () => {
    const svc = createPlaybackService();
    await svc.load(withCover(COVER), 0, 0);
    await settle();
    await svc.load(withCover(`${COVER}2`), 0, 0);
    await settle();
    expect(revoked).toEqual(['blob:p/1']);
    expect(artwork()).toEqual(['blob:p/2']);
    await svc.reset();
    expect(revoked).toEqual(['blob:p/1', 'blob:p/2']);
  });

  it('drops a cover that lands after another book loaded', async () => {
    let land: (v: unknown) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise((r) => (land = r)));
    const svc = createPlaybackService();
    await svc.load(withCover(COVER), 0, 0);
    await svc.load(withCover(`${COVER}2`), 0, 0);
    await settle();
    land({ ok: true, blob: async () => 'old' });
    await settle();
    expect(artwork()).toEqual(['blob:p/1']); // the second book's, created first
    expect(created).toEqual(['blob:p/1', 'blob:p/2']);
    expect(revoked).toEqual(['blob:p/2']); // the late first cover, never shown
  });

  // fe#358: a cover that hangs falls back to its plain URL, and one another cover replaced
  // is no longer fetched.
  it('gives up on a cover that hangs, and stops the one another cover replaced', async () => {
    jest.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      fetchMock.mockImplementation(
        (_src: string, init: { signal: AbortSignal }) =>
          new Promise((_, reject) => {
            signals.push(init.signal);
            init.signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      );
      const svc = createPlaybackService();
      await svc.load(withCover(COVER), 0, 0);
      await svc.load(withCover(`${COVER}2`), 0, 0);
      expect(signals[0].aborted).toBe(true);
      expect(signals[1].aborted).toBe(false);
      jest.advanceTimersByTime(ARTWORK_FETCH_MS);
      await settle();
      expect(signals[1].aborted).toBe(true);
      expect(artwork()).toEqual([`${COVER}2`]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps the page's own cover as its URL, and falls back to it when a fetch fails", async () => {
    const svc = createPlaybackService();
    await svc.load(withCover('https://player.example/api/v1/cover'), 0, 0);
    expect(artwork()).toEqual(['https://player.example/api/v1/cover']);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403 });
    await svc.load(withCover(COVER), 0, 0);
    await settle();
    expect(artwork()).toEqual([COVER]);
  });
});

// --- Voice Boost over a fake Web Audio graph ------------------------------------------
class FakeNode {
  targets: FakeNode[] = [];
  disconnects = 0;
  connect(n: FakeNode) {
    this.targets.push(n);
    return n;
  }
  disconnect() {
    this.disconnects++;
    this.targets = [];
  }
}
class FakeCompressor extends FakeNode {
  threshold = { value: 0 };
  knee = { value: 0 };
  ratio = { value: 0 };
  attack = { value: 0 };
  release = { value: 0 };
}
class FakeGain extends FakeNode {
  gain = { value: 1 };
}
class FakeAudioContext {
  static all: FakeAudioContext[] = [];
  /** What the next `resume()` does: run (a gesture allowed it) or stay suspended. */
  static resumeRuns = true;
  state = 'suspended';
  destination = new FakeNode();
  compressors: FakeCompressor[] = [];
  /** The first compressor made: Voice Boost's (the second is its limiter). */
  get compressor(): FakeCompressor | null {
    return this.compressors[0] ?? null;
  }
  gains: FakeGain[] = [];
  sources = new Map<unknown, FakeNode>();
  resumes = 0;
  private listeners: (() => void)[] = [];
  constructor() {
    FakeAudioContext.all.push(this);
  }
  createDynamicsCompressor() {
    const node = new FakeCompressor();
    this.compressors.push(node);
    return node;
  }
  createGain() {
    const node = new FakeGain();
    this.gains.push(node);
    return node;
  }
  createMediaElementSource(el: unknown) {
    if (this.sources.has(el)) throw new Error('InvalidStateError: already has a source');
    const node = new FakeNode();
    this.sources.set(el, node);
    return node;
  }
  addEventListener(_type: string, fn: () => void) {
    this.listeners.push(fn);
  }
  resume() {
    this.resumes++;
    if (FakeAudioContext.resumeRuns) this.run();
    return Promise.resolve();
  }
  /** The browser lets it run (a later gesture). */
  run() {
    this.state = 'running';
    for (const fn of this.listeners) fn();
  }
}

const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

describe('WebPlaybackService Voice Boost (Web Audio)', () => {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    Audio: g.Audio,
    AudioContext: g.AudioContext,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    location: Object.getOwnPropertyDescriptor(globalThis, 'location'),
  };
  let svc: PlaybackService;
  const config = (voiceBoost: boolean): PlaybackConfig => ({
    autoRewindMax: 0,
    jumpForward: 30,
    jumpBackward: 15,
    smartSpeed: false,
    voiceBoost,
    headphoneKeys: 'skip',
  });
  const ctx = () => FakeAudioContext.all[0];
  /** Where the element's source node sends its sound, by name. */
  const routeOf = (a: FakeAudio) => {
    const source = ctx()?.sources.get(a);
    if (!source) return 'element';
    const [target] = source.targets;
    return target === ctx().compressor
      ? 'compressor'
      : target === ctx().destination
        ? 'destination'
        : 'nowhere';
  };
  function browser(userAgent: string) {
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
  }

  beforeEach(async () => {
    FakeAudio.all = [];
    FakeAudioContext.all = [];
    FakeAudioContext.resumeRuns = true;
    g.Audio = FakeAudio;
    g.AudioContext = FakeAudioContext;
    browser(CHROME);
    Object.defineProperty(globalThis, 'location', {
      value: { href: 'https://s/web/player', origin: 'https://s' },
      configurable: true,
    });
    svc = createPlaybackService();
  });
  afterEach(() => {
    g.Audio = saved.Audio;
    g.AudioContext = saved.AudioContext;
    for (const key of ['navigator', 'location'] as const) {
      const d = saved[key];
      if (d) Object.defineProperty(globalThis, key, d);
      else delete g[key];
    }
  });

  it('makes nothing at set-up, even with the setting on: only a gesture may', async () => {
    await svc.configure(config(true)); // the store's set-up call
    await svc.load(directTracks, 0, 0);
    expect(FakeAudioContext.all).toHaveLength(0);
    expect(routeOf(el())).toBe('element');
  });

  it('builds the graph on the first play tap with the setting on, and routes the book through it', async () => {
    await svc.configure(config(true));
    await svc.load(directTracks, 0, 0);
    await svc.play();
    expect(FakeAudioContext.all).toHaveLength(1);
    expect(ctx().resumes).toBe(1);
    expect(ctx().compressor).toMatchObject({
      threshold: { value: VOICE_BOOST_COMPRESSOR.threshold },
      knee: { value: VOICE_BOOST_COMPRESSOR.knee },
      ratio: { value: VOICE_BOOST_COMPRESSOR.ratio },
      attack: { value: VOICE_BOOST_COMPRESSOR.attack },
      release: { value: VOICE_BOOST_COMPRESSOR.release },
    });
    // compressor -> trim -> limiter -> destination
    const [trim] = ctx().gains;
    const limiter = ctx().compressors[1];
    expect(ctx().compressors).toHaveLength(2);
    expect(ctx().compressor!.targets).toEqual([trim]);
    expect(trim.targets).toEqual([limiter]);
    expect(trim.gain.value).toBeCloseTo(10 ** (VOICE_BOOST_TRIM_DB / 20), 6);
    expect(limiter).toMatchObject({
      threshold: { value: VOICE_BOOST_LIMITER.threshold },
      knee: { value: VOICE_BOOST_LIMITER.knee },
      ratio: { value: VOICE_BOOST_LIMITER.ratio },
      attack: { value: VOICE_BOOST_LIMITER.attack },
      release: { value: VOICE_BOOST_LIMITER.release },
    });
    expect(limiter.targets).toEqual([ctx().destination]);
    expect(routeOf(el())).toBe('compressor');
  });

  it('builds it on the switch (a gesture), and a later play makes no second one', async () => {
    await svc.configure(config(false));
    await svc.load(directTracks, 0, 0);
    await svc.configure(config(true)); // the listener's switch
    expect(FakeAudioContext.all).toHaveLength(1);
    expect(routeOf(el())).toBe('compressor');
    await svc.play();
    expect(FakeAudioContext.all).toHaveLength(1);
  });

  it('switching off reconnects the source to the destination, and never tears the graph down', async () => {
    await svc.configure(config(true));
    await svc.load(directTracks, 0, 0);
    await svc.play();
    const a = el();
    await svc.configure(config(false));
    expect(routeOf(a)).toBe('destination');
    await svc.configure(config(true));
    expect(routeOf(a)).toBe('compressor');
    expect(FakeAudioContext.all).toHaveLength(1);
    expect(ctx().sources.size).toBe(1); // one source for the element's whole life
  });

  it('leaves the wiring alone when another setting changes (no glitch mid-book)', async () => {
    await svc.configure(config(true));
    await svc.load(directTracks, 0, 0);
    await svc.play();
    const source = ctx().sources.get(el())!;
    const before = source.disconnects;
    await svc.configure({ ...config(true), jumpForward: 45 });
    expect(source.disconnects).toBe(before);
    expect(routeOf(el())).toBe('compressor');
  });

  it('never makes a graph while the boost is off', async () => {
    await svc.configure(config(false));
    await svc.load(directTracks, 0, 0);
    await svc.play();
    expect(FakeAudioContext.all).toHaveLength(0);
  });

  it('waits for a running context before routing (a suspended one would silence the book)', async () => {
    FakeAudioContext.resumeRuns = false;
    await svc.configure(config(true));
    await svc.load(directTracks, 0, 0);
    await svc.play();
    expect(routeOf(el())).toBe('element');
    ctx().run();
    expect(routeOf(el())).toBe('compressor');
  });

  it('keeps one source per element: a next file reuses it, the swapped-in element gets its own', async () => {
    jest.useFakeTimers();
    try {
      await svc.configure(config(true));
      await svc.load(directTracks, 0, 0);
      await svc.play();
      const first = el();
      await svc.skipToTrack(1, 0); // same element, new src
      expect(el()).toBe(first);
      expect(ctx().sources.size).toBe(1);
      expect(routeOf(first)).toBe('compressor');

      const local: PlaybackTrack[] = directTracks.map((t, i) => ({
        ...t,
        url: `https://s/local/${i}.mp3`,
      }));
      const swap = svc.swapTo!(local, 1, 0);
      const pending = el();
      pending.emit('loadedmetadata');
      pending.readyState = 4;
      pending.emit('canplay');
      expect(await swap).toBe('swapped');
      expect(ctx().sources.size).toBe(2);
      expect(routeOf(pending)).toBe('compressor');
      expect(ctx().sources.get(first)!.targets).toEqual([]); // the old one is let go
    } finally {
      jest.useRealTimers();
    }
  });

  // server#201: a stream from another origin loads in CORS mode, so Web Audio hears it.
  it("boosts another server's stream too: it loads in CORS mode", async () => {
    await svc.configure(config(true));
    await svc.load(directTracks, 0, 0);
    await svc.play();
    const routed = el();
    expect(routeOf(routed)).toBe('compressor');
    const foreign: PlaybackTrack[] = [{ id: 'x', url: 'https://other/stream?path=x', title: 'X' }];
    await svc.load(foreign, 0, 0);
    expect(el()).toBe(routed);
    expect(routed.src).toBe('https://other/stream?path=x');
    expect(routed.crossOrigin).toBe('anonymous');
    expect(routeOf(routed)).toBe('compressor');
  });

  it('plays a source Web Audio cannot hear unboosted, on a fresh element, never through the graph', async () => {
    await svc.configure(config(true));
    await svc.load(directTracks, 0, 0);
    await svc.play();
    const routed = el();
    expect(routeOf(routed)).toBe('compressor');
    const opaque: PlaybackTrack[] = [{ id: 'x', url: 'data:audio/mpeg;base64,AAAA', title: 'X' }];
    await svc.load(opaque, 0, 0);
    const fresh = el();
    expect(fresh).not.toBe(routed);
    expect(fresh.src).toBe('data:audio/mpeg;base64,AAAA');
    expect(fresh.crossOrigin).toBeNull();
    expect(routeOf(fresh)).toBe('element');
    expect(routed.src).toBe('');
  });

  it('loads the same origin, and its offline copies, with no crossOrigin, as before', async () => {
    await svc.load(directTracks, 0, 0); // https://s, the page's own origin
    expect(el().srcLog.at(-1)).toEqual({ src: FILE1, crossOrigin: null });
    const local: PlaybackTrack[] = [
      { id: 'l', url: 'https://s/web/_offline/c1/2/C/01.mp3', title: 'C', duration: 600 },
    ];
    await svc.load(local, 0, 0);
    expect(el().srcLog.at(-1)).toEqual({ src: local[0].url, crossOrigin: null });
  });

  it('sets crossOrigin before src: on a load, a skip and the swap onto a downloaded copy', async () => {
    jest.useFakeTimers();
    try {
      const foreign: PlaybackTrack[] = [
        { id: 'a', url: 'https://other/a.mp3?token=k', title: 'A', duration: 600 },
        { id: 'b', url: 'https://other/b.mp3?token=k', title: 'A', duration: 600 },
      ];
      await svc.load(foreign, 0, 0);
      const a = el();
      expect(a.srcLog.at(-1)).toEqual({ src: foreign[0].url, crossOrigin: 'anonymous' });
      await svc.skipToTrack(1, 0);
      expect(a.srcLog.at(-1)).toEqual({ src: foreign[1].url, crossOrigin: 'anonymous' });

      // A copy on another origin swaps in, loaded in CORS mode from its first request.
      const copy = foreign.map((t) => ({ ...t, url: t.url.replace('other', 'cdn.other') }));
      const swap = svc.swapTo!(copy, 1, 0);
      const pending = el();
      expect(pending).not.toBe(a);
      expect(pending.srcLog[0]).toEqual({ src: copy[1].url, crossOrigin: 'anonymous' });
      pending.emit('loadedmetadata');
      pending.readyState = 4;
      pending.emit('canplay');
      expect(await swap).toBe('swapped');
    } finally {
      jest.useRealTimers();
    }
  });

  it('never in Safari', async () => {
    browser(SAFARI);
    await svc.configure(config(false));
    await svc.load(directTracks, 0, 0);
    await svc.configure(config(true));
    await svc.play();
    expect(FakeAudioContext.all).toHaveLength(0);
  });
});

// --- The web Voice Boost's level, from the browser compressor's own curve ----------------
/**
 * `DynamicsCompressorNode`'s static curve with its automatic make-up gain, as browsers compute
 * it (Web Audio spec "DynamicsCompressorNode" processing; Chromium's DynamicsCompressorKernel,
 * which Firefox shares): linear below the threshold, an exponential knee from the threshold to
 * threshold + knee whose slope there meets 1/ratio, then the ratio; the make-up gain is
 * `(1 / curve(1.0))^0.6`. Maps a steady input level (dBFS) to the output level.
 */
function webCompressor(c: { threshold: number; knee: number; ratio: number }) {
  const toDb = (x: number) => 20 * Math.log10(x);
  const toLin = (d: number) => 10 ** (d / 20);
  const lt = toLin(c.threshold);
  const kneeCurve = (x: number, k: number) => (x < lt ? x : lt + (1 - Math.exp(-k * (x - lt))) / k);
  const slopeAt = (x: number, k: number) => {
    const x2 = x * 1.001;
    return (toDb(kneeCurve(x2, k)) - toDb(kneeCurve(x, k))) / (toDb(x2) - toDb(x));
  };
  const kneeEndDb = c.threshold + c.knee;
  const kneeEnd = toLin(kneeEndDb);
  let [minK, maxK, k] = [0.1, 10000, 5];
  for (let i = 0; i < 15; i++) {
    if (slopeAt(kneeEnd, k) < 1 / c.ratio) maxK = k;
    else minK = k;
    k = Math.sqrt(minK * maxK);
  }
  const yKneeEndDb = toDb(kneeCurve(kneeEnd, k));
  const curve = (x: number) =>
    x < kneeEnd ? kneeCurve(x, k) : toLin(yKneeEndDb + (toDb(x) - kneeEndDb) / c.ratio);
  const makeupDb = 0.6 * -toDb(curve(1));
  return (levelDb: number) => toDb(curve(toLin(levelDb))) + makeupDb;
}

/** The native boost's static lift (VoiceBoostProcessor / VoiceBoostTap): -20 dBFS, 3:1, a
 * 6 dB knee centred on the threshold, +12 dB make-up. */
function nativeLiftDb(levelDb: number): number {
  const over = levelDb + 20;
  const cut =
    2 * over < -6
      ? 0
      : 2 * Math.abs(over) <= 6
        ? ((1 / 3 - 1) * (over + 3) ** 2) / 12
        : (1 / 3 - 1) * over;
  return cut + 12;
}

describe('the web Voice Boost level', () => {
  const compressor = webCompressor(VOICE_BOOST_COMPRESSOR);
  const limiter = webCompressor(VOICE_BOOST_LIMITER);
  /** The chain's output level for a steady input level. */
  const out = (levelDb: number) => limiter(compressor(levelDb) + VOICE_BOOST_TRIM_DB);

  it('lifts narration like the native boost (+8 dB for -14 dBFS peaks), within 0.5 dB above the knee', () => {
    expect(out(-14) + 14).toBeCloseTo(8, 0);
    for (const level of [-14, -12, -10, -8, -6, -4]) {
      expect(Math.abs(out(level) - level - nativeLiftDb(level))).toBeLessThan(0.5);
    }
  });

  it('lifts quiet speech by about 10 dB (the native boost: 12)', () => {
    expect(out(-40) + 40).toBeGreaterThan(9.5);
    expect(out(-40) + 40).toBeLessThan(12.5);
  });

  it('keeps a full-scale input under -1 dBFS (the limiter, with its own make-up)', () => {
    expect(out(0)).toBeLessThan(-1);
    expect(out(0)).toBeGreaterThan(-2);
  });
});

/// <reference lib="dom" />
import { routed } from '@/cast/routed-service';
import { corsModeFor } from '@/lib/cors-mode';
import { pageLocation, sameOrigin } from '@/lib/same-origin';

import { sameTrackOrder } from './book-queue';
import { supportsVoiceBoost } from './effects';
import {
  AutoplayBlockedError,
  type BookRef,
  PlaybackStartError,
  INITIAL_SNAPSHOT,
  type PlaybackChapter,
  type PlaybackConfig,
  type PlaybackService,
  type PlaybackSnapshot,
  type PlaybackTrack,
  type SwapOutcome,
} from './types';
import {
  isEarlyTranscodeEnd,
  TRANSCODE_STALE_PAUSE_MS,
  transcodedTrackPosition,
  transcodeStartAt,
  transcodeUrlAt,
} from './transcode';

const SWAP_SEEK_TOLERANCE = 1.5;

/**
 * Whether a buffered <audio> element is ready to be swapped in for the gapless
 * offline swap: it can play through (`readyState >= HAVE_FUTURE_DATA`, i.e. 3) AND
 * its playhead has reached the seek target (within ~1.5s, since the browser may
 * land slightly off after a seek). A falsy target means the start of the track.
 * Pure and exported so the readiness rule is unit-testable without the DOM.
 */
export function isSwapReady(readyState: number, currentTime: number, target: number): boolean {
  return readyState >= 3 && Math.abs(currentTime - (target || 0)) < SWAP_SEEK_TOLERANCE;
}

/**
 * Whether a media element can present the OS output picker: Safari / iOS expose
 * `webkitShowPlaybackTargetPicker` (AirPlay → HomePod, AirPlay speakers). Anything else has
 * no in-page picker. Chromium's Remote Playback API (`el.remote.prompt()`) is deliberately
 * NOT used: it hands the receiver the element's own URL, which carries the session token,
 * and the receiver must never get that. Chromium casts through the Cast Web Sender with a
 * cast token instead (`src/cast/`). Pure + exported so the choice is unit-testable without
 * a real <audio> element.
 */
export function hasAirPlayPicker(el: {
  webkitShowPlaybackTargetPicker?: unknown;
}): el is { webkitShowPlaybackTargetPicker: () => void } {
  return typeof el.webkitShowPlaybackTargetPicker === 'function';
}

/** The numbers of a `DynamicsCompressorNode`, in the units it takes (seconds for the times). */
type CompressorSettings = {
  threshold: number;
  knee: number;
  ratio: number;
  attack: number;
  release: number;
};

/** Voice boost's compressor (the stronger preset a device test called for): the native
 * boost's numbers. */
export const VOICE_BOOST_COMPRESSOR = {
  threshold: -20,
  knee: 6,
  ratio: 3,
  attack: 0.01,
  release: 0.2,
} as const satisfies CompressorSettings;

/**
 * A gain between the compressor and the limiter (dB), so the web lifts narration as much as
 * the native boost (+8 dB for -14 dBFS peaks, its make-up being +12). `DynamicsCompressorNode`
 * has no make-up setting: it applies its own, `(1 / curve(1.0))^0.6` (Web Audio spec, "makeup
 * gain"; Chromium and Firefox share the curve): +6.9 dB for this compressor and +1.7 dB for
 * the limiter. Its knee runs from the threshold UP (the native knee is centred on it), so
 * above the knee the browser's curve sits 3.3 dB under the native one: this +1.6 and the
 * limiter's +1.7 make it up, and below the threshold the web lifts ~10.2 dB (native 12).
 * `service.web.test.ts` recomputes the whole chain from the browser's curve.
 */
export const VOICE_BOOST_TRIM_DB = 1.6;

/** The peak limiter after the trim (the native ceiling is -1 dBFS): a hard 20:1 at -3 dBFS,
 * which with its own +1.7 dB make-up lands a full-scale input near -1.1 dBFS. Its 1 ms attack
 * (and the browser's ~6 ms look-ahead) catches the onsets the compressor's 10 ms lets by. */
export const VOICE_BOOST_LIMITER = {
  threshold: -3,
  knee: 0,
  ratio: 20,
  attack: 0.001,
  release: 0.08,
} as const satisfies CompressorSettings;

function makeCompressor(ctx: AudioContext, c: CompressorSettings): DynamicsCompressorNode {
  const node = ctx.createDynamicsCompressor();
  node.threshold.value = c.threshold;
  node.knee.value = c.knee;
  node.ratio.value = c.ratio;
  node.attack.value = c.attack;
  node.release.value = c.release;
  return node;
}

/** How long the Media Session's cover from another origin may take to load before the
 * lock screen takes its plain URL instead (`artworkFor`). */
export const ARTWORK_FETCH_MS = 10_000;

/**
 * The `crossOrigin` an element takes for `url`: `'anonymous'` for another origin's http(s)
 * stream (the server a player served elsewhere plays from, a second signed-in server), so
 * it loads in CORS mode, which the server's `cors_origins` grant; none (null) for the
 * page's own origin, the service worker's `/_offline/` copies, `blob:` and `data:`, as
 * before. Set before every `src`: it decides how that load is made.
 */
const crossOriginFor = (url: string): string | null => corsModeFor(url, pageLocation()) ?? null;

/**
 * Can Web Audio hear `url`? A media element routed through Web Audio whose source is
 * cross-origin WITHOUT CORS plays SILENCE (the spec's "outputs zeroes" for a tainted
 * source), so only a source that is same-origin (the player served at `/web` by the server
 * it plays from, the service worker's `/_offline/` copies) or loaded in CORS mode (another
 * origin's stream, `crossOriginFor`) is ever routed. Anything else (a `data:` URL) plays
 * on unboosted.
 */
const routable = (url: string): boolean => {
  const page = pageLocation();
  return sameOrigin(url, page) || corsModeFor(url, page) !== undefined;
};

/** A media element augmented with Safari's (non-standard) picker entry point. */
type RoutePickerEl = { webkitShowPlaybackTargetPicker?: () => void };

/**
 * The source to give an element for `track` starting `positionInTrack` in, and the
 * track-absolute time its `currentTime` 0 stands for. A direct stream is the track's
 * own url (the element seeks it by byte range, so `currentTime` is already
 * track-absolute: offset 0). A transcoded stream can't be byte-seeked, so it is
 * requested starting AT the position (`&t=`, never inside the file's last second: see
 * `transcodeStartAt`) and the offset records where it began.
 * Pure + exported so the rule is unit-testable without the DOM.
 */
export function sourceFor(
  track: PlaybackTrack,
  positionInTrack: number,
): { url: string; offset: number } {
  if (!track.transcoded) return { url: track.url, offset: 0 };
  const t = transcodeStartAt(positionInTrack, track.duration);
  return { url: transcodeUrlAt(track.url, t), offset: t };
}

/**
 * `url` asked for afresh (a `retry` stamp), so the browser fetches it again instead of
 * reusing what it has: after garbled bytes, Retry on the same url kept failing until a
 * reload (fe#155). A download's `_offline/` url is left as it is: the service worker
 * matches it by its whole url.
 */
export function freshUrl(url: string, stamp: number): string {
  if (url.includes('/_offline/')) return url;
  return `${url}${url.includes('?') ? '&' : '?'}retry=${stamp}`;
}

/**
 * Web playback via a single HTML5 <audio> element. The token is already in the
 * track URL (query param), so Range requests (seek/scrub) work natively. The
 * queue is advanced manually on `ended`. Media Session API wires up OS / browser
 * lock-screen transport controls.
 *
 * A TRANSCODED track (`track.transcoded`, see `playback/transcode.ts`) is the
 * server's on-the-fly MP3, which has no byte ranges and no length the element knows:
 * every seek re-requests it with `&t=`, `offset` holds where the current request
 * began, and the snapshot's `position` stays track-absolute (`currentTime + offset`)
 * so the store's whole-book math never sees the restart. Its duration comes from the
 * queue (`track.duration`), never the element (which reads Infinity/NaN).
 */
class WebPlaybackService implements PlaybackService {
  private audio: HTMLAudioElement | null = null;
  private tracks: PlaybackTrack[] = [];
  private index = 0;
  private rate = 1;
  /** Last requested output volume, re-applied to every element we create (a fade
   * mid-`swapTo` would otherwise jump back to full on the swapped-in element). */
  private volume = 1;
  private config: PlaybackConfig = {
    autoRewindMax: 0,
    jumpForward: 30,
    jumpBackward: 15,
    smartSpeed: false,
    voiceBoost: false,
  };
  /** Whether `configure` has run once: the first call is the store's set-up (no gesture),
   * every later one is a setting the listener changed. */
  private configured = false;
  /** Voice Boost's Web Audio graph: ONE context and ONE compressor (-> trim -> limiter ->
   * destination), created lazily inside a listener's gesture (the switch, or a play tap with
   * the setting on) and never torn down; switching the boost off reconnects each source straight to
   * the destination. Never created where `supportsVoiceBoost` says no (Safari). */
  private boost: { ctx: AudioContext; compressor: DynamicsCompressorNode } | null = null;
  /** Each element's source node. An element takes exactly ONE for its whole life (a second
   * `createMediaElementSource` throws), and once it has one its sound only comes out
   * through the graph: so it is only made while the context is running (a suspended one
   * would silence the book) and only for a source Web Audio can hear (see `routable`). */
  private sources = new Map<HTMLAudioElement, MediaElementAudioSourceNode>();
  /** Where each element's source node is connected now. */
  private routedTo = new Map<HTMLAudioElement, AudioNode>();
  private pausedAt: number | null = null;
  /** Since when the active element's stream has gone unread: stamped by every load (a new
   * request, unread until it plays) and by a pause (through `pause()` or the element's own)
   * after one played, and cleared only by 'playing', so a play that never started (the
   * browser refused it, a pause landed first) leaves the clock where it was. A transcode
   * left unread this long may be gone (dropped by the server or a proxy), so the next
   * `play()` re-requests it (`TRANSCODE_STALE_PAUSE_MS`): a book loaded and never played as
   * much as one paused. */
  private unreadSince: number | null = null;
  /** Track-absolute start (seconds) of the active element's source: the `t` a
   * transcoded stream was requested at, 0 for a direct stream. */
  private offset = 0;
  /** Bumped per `loadTrack`, so a `loadedmetadata` handler left over from an earlier
   * source (a quick second seek replaces the src before the first one loads) can't seek
   * or autoplay the new one. */
  private loadSeq = 0;
  /** Bumped per seek made in place (a direct stream's; a transcoded one's is a `loadTrack`):
   * a copy `swapTo` buffered at the place before it is no longer where the listener is. */
  private seekSeq = 0;
  /** Bumped per `load` and `reset`: a new queue (or none). A `loadSeq` move without it is a
   * move to another file of the same queue (a skip, a track's end, a transcoded seek). */
  private queueSeq = 0;
  /** The element a load is placing at its start position, until its metadata arrives
   * and the seek is made (or it reports `seeked`). The load algorithm queues a
   * `timeupdate` at `currentTime` 0 as soon as `src` changes, before any metadata: read
   * as the position, it overwrote the place the load set (a book resumed at 70% showed
   * its first chapter at 0:00), and kept it when the source then failed. While placing,
   * its `timeupdate`s are ignored; the snapshot keeps the load's position. */
  private placing: HTMLAudioElement | null = null;
  /** The element whose load has no metadata yet, and a seek made meanwhile: where the
   * load places the element instead of the position it was loaded at, which would undo
   * the seek (fe#155). */
  private awaitingMetadata: HTMLAudioElement | null = null;
  private placeAt: number | null = null;
  /** A play went out (`playElement`) since the current load began: from then, a 'pause' the
   * element makes while that load still awaits its metadata is a real one (see the 'pause'
   * listener), not the browser's own around the src change. */
  private playedSinceLoad = false;
  /** The source (as `sourceFor` gives it) of the load in flight, and the last one that
   * failed: a load of a failed source asks for it afresh (`freshUrl`). */
  private loadingUrl: string | null = null;
  private failedUrl: string | null = null;
  /** Playback is intended but hasn't started yet: set by an autoplaying load (the
   * advance to the next file, a skip or a transcoded seek while playing) and by `play()`
   * on a transcoded track; cleared on `playing`, `error`, `pause()`, `reset()` and a pause
   * the element made itself (an OS interruption in the start window: see the 'pause'
   * listener for the ones it ignores). A load plays only if this is still set when its
   * metadata arrives, so a pause inside the window (the listener's, or the sleep timer's at
   * a chapter end) holds. A transcoded
   * seek reloads the source, so the window recurs on every seek, and a second seek (or a
   * skip) inside it must keep playing. */
  private pendingAutoplay = false;
  /** The track-absolute position the last early-end reload started from (see
   * `isEarlyTranscodeEnd`), null when none is in play. */
  private earlyEndRetryAt: number | null = null;
  /** Whether we set an explicit Media Session position state (transcoded tracks), so a
   * later direct track can clear it back to the browser's own. */
  private positionStateSet = false;
  /** The Media Session's cover from another origin, loaded in CORS mode as `CoverImage`
   * loads covers and handed over as an object URL (`url`, null while it loads or after it
   * failed), kept while the same cover plays on and revoked when it changes. Its fetch
   * (`stop`) is aborted when the cover changes first, and gives up after
   * `ARTWORK_FETCH_MS`. */
  private artwork: { src: string; url: string | null; stop: AbortController } | null = null;
  private remotePlay: (() => void) | null = null;
  private pauseAsked: (() => void) | null = null;
  /** The store's seek, for the OS media controls (see `onRemoteSeek`). */
  private remoteSeek: ((positionInTrack: number) => void) | null = null;
  private snapshot: PlaybackSnapshot = { ...INITIAL_SNAPSHOT };
  private listeners = new Set<(s: PlaybackSnapshot) => void>();

  private emit() {
    for (const listener of this.listeners) listener(this.snapshot);
  }
  private update(patch: Partial<PlaybackSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.syncPositionState();
    this.emit();
  }

  private current(): PlaybackTrack | undefined {
    return this.tracks[this.index];
  }

  /** The active element's track-absolute position: `currentTime` itself for a direct
   * stream (unchanged behaviour), `currentTime + offset` for a transcoded one. */
  private positionOf(a: HTMLAudioElement): number {
    const track = this.current();
    return track?.transcoded
      ? transcodedTrackPosition(a.currentTime, this.offset, track.duration)
      : a.currentTime;
  }

  /** Is playback running or about to (see `pendingAutoplay`)? A skip while the next file
   * loads after an advance, or while a transcoded seek reloads, keeps playing. So does one
   * during a network stall: 'waiting' reports `loading` but leaves the element unpaused,
   * and a transcoded seek there reloads the source; reloading it paused would leave the
   * store wanting playback that never comes, which its stall watchdog turns into an error.
   * (A load pauses the element, so a `loading` from a load never reads as playing here.) */
  private intendsToPlay(): boolean {
    if (this.pendingAutoplay) return true;
    const { state } = this.snapshot;
    return state === 'playing' || (state === 'loading' && !!this.audio && !this.audio.paused);
  }

  /** Apply the rate so it survives a source change: the media element load algorithm
   * resets `playbackRate` to `defaultPlaybackRate`, which a transcoded seek (a new src
   * each time) would otherwise drop back to 1x. */
  private applyRate(a: HTMLAudioElement) {
    a.defaultPlaybackRate = this.rate;
    a.playbackRate = this.rate;
  }

  /** Create an <audio> with all listeners wired. Each listener no-ops unless its
   * element is the active one, so a buffering element being prepared by `swapTo`
   * can't drive the snapshot until we switch to it. */
  private createAudio(): HTMLAudioElement {
    const a = new Audio();
    a.preload = 'auto';
    this.applyVolume(a);
    const active = () => a === this.audio;
    a.addEventListener('timeupdate', () => {
      // Not while a load is placing it: its currentTime is the reset 0 (see `placing`).
      if (active() && this.placing !== a) this.update({ position: this.positionOf(a) });
    });
    a.addEventListener('seeked', () => {
      if (this.placing === a) this.placing = null;
    });
    a.addEventListener('durationchange', () => {
      // A transcoded stream's element duration is Infinity/NaN or, at best, the length
      // of the remaining output; the track's known duration stands (set on load).
      if (active() && !this.current()?.transcoded && Number.isFinite(a.duration)) {
        this.update({ duration: a.duration });
      }
    });
    a.addEventListener('playing', () => {
      // A `playing` queued before a pause that has since landed (the element is paused, and
      // its 'pause' follows) is not playback: reported, the store would read it as a play
      // begun here, and with its intent dropped (a give-way, a pause in the start window)
      // as a new play that takes the connection from the tab playing now
      // (`playing-claim.ts`).
      if (!active() || a.paused) return;
      this.pendingAutoplay = false;
      // Read again, however it started (a browser resuming it after a transient interruption).
      this.unreadSince = null;
      this.update({ state: 'playing' });
    });
    a.addEventListener('pause', () => {
      if (!active() || this.snapshot.state === 'ended') return;
      // At a file's natural end the element pauses itself just before 'ended' (the HTML
      // spec's order). When another file follows, handleEnded moves straight on to it, so
      // this is not the listener pausing: reporting it would clear the store's play intent
      // at every file boundary, and a sleep timer aimed at that boundary would find the
      // book stopped, expire without pausing it, and let the next file play on. The last
      // file still reports the pause, then 'ended'.
      if (a.ended && this.index < this.tracks.length - 1) return;
      // A pause the element made itself (an OS interruption, a headset unplugged) is one as
      // through `pause()`: the stream goes unread, and the play intent ends, in the start
      // window too (a play out, no 'playing' yet), or a later transcoded seek or skip would
      // start the book by itself (`intendsToPlay`). Two 'pause' events are not that pause:
      // - one while the current load waits on its metadata (`awaitingMetadata`) with no play
      //   out since (`playedSinceLoad`): the load algorithm paused the element and nothing
      //   has played it since, so it is the browser's own around the src change (or one
      //   queued before it), and that load's autoplay stands (the load stamped the clock
      //   itself);
      // - one that lands with the element no longer paused: a play went out after it.
      if (a.paused && !a.ended && (this.awaitingMetadata !== a || this.playedSinceLoad)) {
        this.unreadSince ??= Date.now();
        this.pendingAutoplay = false;
      }
      this.update({ state: 'paused' });
    });
    a.addEventListener('waiting', () => active() && this.update({ state: 'loading' }));
    a.addEventListener('ended', () => active() && this.handleEnded());
    a.addEventListener('error', () => {
      if (!active()) return;
      // A source that failed will never start, so nothing is about to play: a stale
      // intent would have a later skip, or the swap onto the downloaded copy, start the
      // book by itself long after the error. The position stays where the load put it
      // (the place to retry from), never the dead element's 0.
      this.pendingAutoplay = false;
      this.failedUrl = this.loadingUrl;
      this.update({ state: 'error' });
    });
    return a;
  }

  private el(): HTMLAudioElement {
    if (!this.audio) this.audio = this.createAudio();
    return this.audio;
  }

  private loadTrack(index: number, positionInTrack: number, autoplay: boolean) {
    const track = this.tracks[index];
    if (!track) return;
    const source = sourceFor(track, positionInTrack);
    // An element already routed through Voice Boost would play a source Web Audio can't
    // hear as silence (see `routable`): give that source a fresh, unrouted element. A load
    // interrupts playback anyway, so the change is inaudible.
    if (this.audio && this.sources.has(this.audio) && !routable(source.url)) {
      this.discard(this.audio);
      this.audio = null;
    }
    const a = this.el();
    this.index = index;
    this.offset = source.offset;
    this.earlyEndRetryAt = null; // handleEnded re-sets it for its own reload
    this.pendingAutoplay = autoplay;
    // A new request, unread until its 'playing', autoplay or not.
    this.unreadSince = Date.now();
    const seq = ++this.loadSeq;
    this.placing = a;
    this.awaitingMetadata = a;
    this.playedSinceLoad = false;
    this.placeAt = null;
    this.loadingUrl = source.url;
    a.crossOrigin = crossOriginFor(source.url);
    a.src = source.url === this.failedUrl ? freshUrl(source.url, Date.now()) : source.url;
    this.applyRate(a);
    this.routeBoost(a);
    this.update({
      trackIndex: index,
      // A transcoded stream starts at the `t` it was requested at (see `sourceFor`).
      position: track.transcoded ? source.offset : positionInTrack,
      duration: track.duration ?? 0,
      state: 'loading',
    });
    this.setMediaSession(track);
    const onLoaded = () => {
      a.removeEventListener('loadedmetadata', onLoaded);
      if (seq !== this.loadSeq) return; // a later load replaced this source
      if (this.failedUrl === source.url) this.failedUrl = null;
      // A transcoded stream already starts at the position (its 0 is `offset`). A seek made
      // while it loaded wins over where it was loaded at.
      if (!track.transcoded) {
        try {
          a.currentTime = this.placeAt ?? (positionInTrack || 0);
        } catch {
          // seeking before ready; timeupdate will correct
        }
      }
      this.placeAt = null;
      this.awaitingMetadata = null;
      // Placed: from here its currentTime is the position.
      if (this.placing === a) this.placing = null;
      // Read the intent now, not as it was when the load began: a pause inside the load
      // (the listener's, or the sleep timer's) cleared it and must hold.
      if (this.pendingAutoplay) {
        // A play() interrupted by the next source change rejects with AbortError;
        // that load owns playback now.
        a.play()?.catch(() => undefined);
      }
    };
    a.addEventListener('loadedmetadata', onLoaded);
    a.load();
  }

  /** Re-request the current transcoded track at a track-absolute position (a seek, an
   * auto-rewind, a stale resume, an early end), keeping play intent. */
  private reloadTranscodedAt(positionInTrack: number, autoplay: boolean) {
    this.loadTrack(this.index, positionInTrack, autoplay);
  }

  private handleEnded() {
    const track = this.current();
    if (track?.transcoded && this.audio) {
      // An unsized stream that the server or a proxy closed reads as a normal end; if
      // that happened well before the file's known end, pick up where it stopped
      // instead of skipping the rest of the file.
      const position = this.positionOf(this.audio);
      if (isEarlyTranscodeEnd(position, track.duration, this.earlyEndRetryAt)) {
        this.reloadTranscodedAt(position, true);
        this.earlyEndRetryAt = position; // after the reload, which clears it
        return;
      }
    }
    if (this.index < this.tracks.length - 1) {
      this.loadTrack(this.index + 1, 0, true);
    } else {
      this.update({ state: 'ended' });
    }
  }

  async setup() {
    /* no-op on web */
  }

  async configure(config: PlaybackConfig) {
    const switchedOn = config.voiceBoost && !this.config.voiceBoost;
    this.config = config;
    // Turned on by the listener (a later call than the store's set-up): that is a gesture,
    // the moment a browser lets an AudioContext start. Smart Speed has no web engine.
    if (switchedOn && this.configured) this.ensureBoostGraph();
    this.configured = true;
    if (this.audio) this.routeBoost(this.audio);
  }

  /** Voice Boost wanted, and possible in this browser. */
  private wantsBoost(): boolean {
    return this.config.voiceBoost && supportsVoiceBoost();
  }

  /** Make the graph if Voice Boost is wanted and there is none yet, and ask the context to
   * run. Call it inside a listener's gesture (the switch, a play tap): the browser only
   * lets an AudioContext start then. Synchronous up to `resume()`, so the gesture holds. */
  private ensureBoostGraph() {
    if (!this.wantsBoost()) return;
    if (!this.boost) {
      try {
        const ctx = new AudioContext();
        const compressor = makeCompressor(ctx, VOICE_BOOST_COMPRESSOR);
        const trim = ctx.createGain();
        trim.gain.value = 10 ** (VOICE_BOOST_TRIM_DB / 20);
        const limiter = makeCompressor(ctx, VOICE_BOOST_LIMITER);
        compressor.connect(trim);
        trim.connect(limiter);
        limiter.connect(ctx.destination);
        this.boost = { ctx, compressor };
        // Route the playing element once the context actually runs (see `sources`).
        ctx.addEventListener('statechange', () => {
          if (this.audio) this.routeBoost(this.audio);
        });
      } catch {
        return; // no Web Audio after all: the book plays on unboosted
      }
    }
    if (this.boost.ctx.state !== 'running') {
      this.boost.ctx.resume().catch(() => undefined);
    }
  }

  /**
   * Point `a`'s sound where the setting says: through the compressor when Voice Boost is
   * on, straight to the destination when it is off. An element is only given a source node
   * (which it then keeps for life) while the context RUNS and Web Audio can hear its
   * source (`routable`); until then it plays on by itself, unboosted, which is never worse than silence. An
   * element that never had one stays as it is while the boost is off.
   */
  private routeBoost(a: HTMLAudioElement) {
    const boost = this.boost;
    if (!boost) return;
    let source = this.sources.get(a);
    if (!source) {
      if (!this.wantsBoost() || boost.ctx.state !== 'running') return;
      if (!routable(a.src)) return;
      try {
        source = boost.ctx.createMediaElementSource(a);
      } catch {
        return;
      }
      this.sources.set(a, source);
    }
    // Re-wired only when the target changes: a load, or any other setting, re-asks.
    const target = this.wantsBoost() ? boost.compressor : boost.ctx.destination;
    if (this.routedTo.get(a) === target) return;
    source.disconnect();
    source.connect(target);
    this.routedTo.set(a, target);
  }

  /** Stop and drop an element we no longer use, and its source node with it. */
  private discard(a: HTMLAudioElement) {
    a.pause();
    a.removeAttribute('src');
    a.load();
    const source = this.sources.get(a);
    if (source) {
      source.disconnect();
      this.sources.delete(a);
      this.routedTo.delete(a);
    }
  }

  async load(
    tracks: PlaybackTrack[],
    startIndex: number,
    positionInTrack: number,
    _chapters?: PlaybackChapter[], // chapters are a native lock-screen concern; web ignores them
    _book?: BookRef, // a native concern too (the Android service)
  ) {
    this.tracks = tracks;
    // A pause belongs to what was loaded before: the first play() of a new load must not
    // auto-rewind for it.
    this.pausedAt = null;
    this.queueSeq++;
    this.loadTrack(startIndex, positionInTrack, false);
    this.update({ state: 'ready' });
  }

  restream(tracks: PlaybackTrack[]) {
    // The same files in the same order only: the index and the place read the same.
    if (sameTrackOrder(this.tracks, tracks)) this.tracks = tracks;
  }

  async swapTo(
    tracks: PlaybackTrack[],
    startIndex: number,
    positionInTrack: number,
    _chapters?: PlaybackChapter[], // ignored on web (see load)
    _book?: BookRef, // ignored on web (see load)
    onSwitch?: () => void,
  ): Promise<SwapOutcome> {
    const track = tracks[startIndex];
    if (!track) return 'refused';

    // Downloaded files live behind synthetic `…/_offline/…` urls that only resolve
    // when our service worker is controlling this page (it serves them from the
    // Cache API). If it isn't - unsupported, registration delayed/failed, or a
    // non-PWA first load that hasn't been claimed yet - the url 404s. Switching to a
    // dead source would stop playback with no way to resume, so refuse the swap and
    // keep streaming; a later open of the book will pick up the local copy.
    if (
      track.url.includes('/_offline/') &&
      !(typeof navigator !== 'undefined' && navigator.serviceWorker?.controller)
    ) {
      return 'refused';
    }

    // Buffer the new (local) source on a separate element while the current one
    // keeps playing, then switch - so there's no silent gap while it loads/seeks.
    // (A local copy is never transcoded, so `source` is the plain url at offset 0;
    // sourceFor keeps the rule in one place should that ever change.)
    const source = sourceFor(track, positionInTrack);
    const pending = this.createAudio();
    pending.crossOrigin = crossOriginFor(source.url);
    pending.src = source.url;
    this.applyRate(pending);
    const queues = this.queueSeq;
    const seq = this.loadSeq;
    const seeks = this.seekSeq;
    const initialFile = this.index;
    const sameFile = track.id === this.current()?.id;
    const livePosition = () =>
      this.audio && this.placing !== this.audio
        ? this.positionOf(this.audio)
        : this.snapshot.position;
    const beganAt = livePosition();
    // For a missing file the store supplied a place on the download's timeline. Advance
    // that place by the seconds actually played. A seek then needs the store to map again.
    const movedFile = () =>
      this.index !== initialFile || (!sameFile && (seq !== this.loadSeq || seeks !== this.seekSeq));
    const target = () => {
      const live = livePosition();
      return Math.max(0, (sameFile ? live : positionInTrack + live - beganAt) - source.offset);
    };
    const deadline = Date.now() + 8_000;
    let placedSeek = seeks;
    let placedLoad = seq;
    let first = true;
    let timedOut = false;
    for (;;) {
      const ready = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(
          () => {
            timedOut = true;
            done(false);
          },
          Math.max(0, deadline - Date.now()),
        );
        const done = (ok: boolean) => {
          clearTimeout(timer);
          pending.removeEventListener('loadedmetadata', onLoaded);
          pending.removeEventListener('canplay', onReady);
          pending.removeEventListener('seeked', onReady);
          pending.removeEventListener('error', onError);
          resolve(ok);
        };
        const place = (at: number) => {
          try {
            if (pending.currentTime !== at) pending.currentTime = at;
            placedSeek = this.seekSeq;
            placedLoad = this.loadSeq;
          } catch {
            // Metadata may still be unavailable. The next readiness event retries.
          }
        };
        const onLoaded = () => place(target());
        const onReady = () => {
          if (queues !== this.queueSeq || movedFile()) return done(false);
          const at = target();
          // Within the takeover tolerance the copy is left to buffer: seeking it again
          // for every second the stream plays would restart its buffering each time.
          if (
            placedSeek !== this.seekSeq ||
            placedLoad !== this.loadSeq ||
            Math.abs(pending.currentTime - at) >= SWAP_SEEK_TOLERANCE
          )
            place(at);
          if (
            placedSeek === this.seekSeq &&
            placedLoad === this.loadSeq &&
            !pending.seeking &&
            isSwapReady(pending.readyState, pending.currentTime, at)
          )
            done(true);
        };
        const onError = () => done(false);
        pending.addEventListener('loadedmetadata', onLoaded);
        pending.addEventListener('canplay', onReady);
        pending.addEventListener('seeked', onReady);
        pending.addEventListener('error', onError);
        if (first) pending.load();
        else onReady();
      });
      if (!ready || queues !== this.queueSeq || movedFile()) {
        this.discard(pending);
        if (queues !== this.queueSeq) return 'refused';
        // A move of the stream the copy followed (a same-file seek, an auto-rewind, a
        // transcoded reload) can leave it short of the deadline: retried from there, as a
        // move to another file is. Playing on alone never asks again.
        const followedMove = timedOut && (seeks !== this.seekSeq || seq !== this.loadSeq);
        return movedFile() || followedMove ? 'moved' : 'refused';
      }
      // A seek between the event and this continuation also gets the same buffered copy.
      if (placedSeek === this.seekSeq && placedLoad === this.loadSeq) break;
      first = false;
    }
    // A speed or a volume (the sleep timer's fade) set while it buffered reached only the
    // old element (`setRate`, `setVolume`).
    this.applyRate(pending);
    this.applyVolume(pending);

    // Read now, not before the wait: a pause made while the local source buffered stands
    // (the listener's, or this tab giving way to another tab's play: the swapped-in element
    // playing regardless would take the connection back, `playing-claim.ts`).
    const wasPlaying = this.intendsToPlay();

    // Switch. The active() guard makes the old element's teardown events no-ops.
    const old = this.audio;
    this.audio = pending;
    this.tracks = tracks;
    this.index = startIndex;
    this.offset = source.offset;
    this.pendingAutoplay = false;
    this.earlyEndRetryAt = null;
    this.loadSeq++; // the old element's pending load handler (if any) is moot
    this.placing = null; // the swapped-in element is already at its place
    if (old) this.discard(old);
    // The swapped-in element gets its own source node (an element's one for life).
    this.routeBoost(pending);
    this.setMediaSession(track);
    // Told before the first report in the new queue's order (the one below).
    onSwitch?.();
    this.update({
      trackIndex: startIndex,
      position: pending.currentTime + source.offset,
      duration:
        track.duration ??
        (!track.transcoded && Number.isFinite(pending.duration) ? pending.duration : 0),
      state: wasPlaying ? 'playing' : 'paused',
    });
    if (wasPlaying) {
      try {
        await pending.play();
      } catch {
        // autoplay shouldn't be blocked mid-session, but ignore if it is
      }
    }
    return 'swapped';
  }

  /**
   * `a.play()`, its refusals told apart:
   * - the browser's autoplay refusal (`NotAllowedError`: no user gesture yet) settles to
   *   `paused` and is reported as `AutoplayBlockedError`, so the store can read it as a pause;
   *   the stream stays unread from when it was (`unreadSince`: only 'playing' clears it);
   * - a source that failed to load (`NotSupportedError`, "no supported sources", or an
   *   `AbortError` from an element that has errored) settles to `error` and is reported as
   *   `PlaybackStartError('audio')`, so the start can say why;
   * - an `AbortError` from a healthy element is a play() superseded by a pause or the next
   *   source (which owns playback now): nothing failed;
   * - anything else is rethrown as is.
   */
  private async playElement(a: HTMLAudioElement) {
    this.playedSinceLoad = true;
    try {
      await a.play();
    } catch (err) {
      const name = (err as { name?: unknown } | null)?.name;
      if (name === 'NotAllowedError') {
        this.pendingAutoplay = false;
        this.unreadSince ??= Date.now();
        if (a === this.audio) this.update({ state: 'paused' });
        throw new AutoplayBlockedError();
      }
      if (name === 'NotSupportedError' || (name === 'AbortError' && a.error)) {
        this.pendingAutoplay = false;
        if (a === this.audio) this.update({ state: 'error' });
        throw new PlaybackStartError('audio', { cause: err });
      }
      if (name === 'AbortError') return;
      throw err;
    }
  }

  forgetPauseAge() {
    this.pausedAt = null;
  }

  async play() {
    // A play tap is a gesture: the moment to make (or wake) Voice Boost's graph, before
    // anything here awaits.
    this.ensureBoostGraph();
    const a = this.el();
    const pausedFor = this.pausedAt != null ? Date.now() - this.pausedAt : 0;
    const rewind =
      this.config.autoRewindMax > 0 && this.pausedAt != null
        ? Math.min(this.config.autoRewindMax, pausedFor / 1000)
        : 0;
    this.pausedAt = null;
    // Not cleared here: a play that never starts (refused, or paused before its 'playing')
    // leaves the stream as unread as before it.
    const unreadFor = this.unreadSince != null ? Date.now() - this.unreadSince : 0;
    if (this.current()?.transcoded) {
      this.pendingAutoplay = true;
      // A transcoded stream can't seek in place: an auto-rewind re-requests it further
      // back, and so does a play after the stream went unread a long time, paused or loaded
      // and never played (the transcode may have been dropped; reading a dead connection
      // would only stall into the watchdog).
      if (rewind > 0.5 || unreadFor > TRANSCODE_STALE_PAUSE_MS) {
        this.reloadTranscodedAt(Math.max(0, this.snapshot.position - rewind), true);
        return;
      }
      await this.playElement(a);
      return;
    }
    if (rewind > 0.5) {
      // A seek in place like `seekTo`'s: a copy `swapTo` buffered before it is behind it.
      this.seekSeq++;
      a.currentTime = Math.max(0, a.currentTime - rewind);
    }
    await this.playElement(a);
  }

  async pause() {
    const a = this.el();
    // Inside a load the element is already paused (the load algorithm pauses it without
    // a 'pause' event), so no event will settle the snapshot: settle it here, or a pause
    // during a load would leave it on 'loading', a spinner nothing comes to end.
    const settle = a.paused && this.snapshot.state === 'loading';
    a.pause();
    this.pausedAt = Date.now();
    // Unread from the first pause, or from the load before it: a second one moves nothing.
    this.unreadSince ??= Date.now();
    this.pendingAutoplay = false;
    if (settle) this.update({ state: 'paused' });
  }

  async seekTo(positionInTrack: number, trackIndex = this.snapshot.trackIndex) {
    if (trackIndex !== this.snapshot.trackIndex)
      return this.skipToTrack(trackIndex, positionInTrack);
    const track = this.current();
    if (track?.transcoded) {
      // Not byte-seekable: re-request the stream from the target (track-absolute),
      // never at the very end, where there is nothing left to encode.
      this.reloadTranscodedAt(
        transcodeStartAt(positionInTrack, track.duration),
        this.intendsToPlay(),
      );
      return;
    }
    const a = this.el();
    // Clamp to [0, duration] so the optimistic snapshot can't momentarily exceed
    // the real track length (the browser clamps currentTime, but the snapshot
    // drives the whole-book position mapping).
    const dur = Number.isFinite(a.duration) ? a.duration : undefined;
    const clamped = Math.max(0, dur != null ? Math.min(positionInTrack, dur) : positionInTrack);
    // Before its metadata the load would place the element back at its start: it places
    // it here instead.
    if (this.awaitingMetadata === a) this.placeAt = clamped;
    this.seekSeq++;
    a.currentTime = clamped;
    this.update({ position: clamped });
  }

  async skipToTrack(index: number, positionInTrack = 0) {
    const wasPlaying = this.intendsToPlay();
    this.loadTrack(index, positionInTrack, wasPlaying);
  }

  async setRate(rate: number) {
    this.rate = rate;
    if (this.audio) this.applyRate(this.audio);
    this.update({ rate });
  }

  async setVolume(volume: number) {
    // Stored as given: the store clamps into [0,1] before it gets here (see
    // `PlaybackService.setVolume`), so re-clamping would only hide a caller bug.
    this.volume = volume;
    if (this.audio) this.applyVolume(this.audio);
  }

  /** iOS Safari refuses per-element volume (the system volume is the only control there),
   * so a fade is simply inaudible on iPhone/iPad web - it must never become a thrown
   * error that kills playback. Everywhere else this is the real gain control. */
  private applyVolume(a: HTMLAudioElement) {
    try {
      a.volume = this.volume;
    } catch {
      // read-only / unsupported on this platform; degrade to no fade
    }
  }

  async reset() {
    if (this.audio) {
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    this.tracks = [];
    this.index = 0;
    this.offset = 0;
    this.pausedAt = null;
    this.unreadSince = null;
    this.loadSeq++;
    this.queueSeq++;
    this.placing = null;
    this.pendingAutoplay = false;
    this.earlyEndRetryAt = null;
    this.snapshot = { ...INITIAL_SNAPSHOT, rate: this.rate };
    this.releaseArtwork();
    this.syncPositionState();
    this.emit();
  }

  canShowRoutePicker(): boolean {
    if (typeof Audio === 'undefined') return false;
    return hasAirPlayPicker(this.el() as unknown as RoutePickerEl);
  }

  async showRoutePicker(): Promise<boolean> {
    const el = this.el() as unknown as RoutePickerEl;
    if (!hasAirPlayPicker(el)) return false;
    // Safari / iOS: opens the native AirPlay route sheet for this element. Can throw (e.g.
    // InvalidStateError when AirPlay can't be presented); treat that as "not shown" rather
    // than letting it become an unhandled rejection (the caller uses `void showRoutePicker()`).
    try {
      el.webkitShowPlaybackTargetPicker();
      return true;
    } catch {
      return false;
    }
  }

  onRemotePlay(handler: (() => void) | null) {
    this.remotePlay = handler;
  }

  onPauseAsked(handler: (() => void) | null) {
    this.pauseAsked = handler;
  }

  onRemoteSeek(handler: ((positionInTrack: number) => void) | null) {
    this.remoteSeek = handler;
  }

  /** A seek from the OS media controls: through the store when it listens, so the resume
   * floor and the save treat it like any deliberate seek. */
  private seekFromOs(positionInTrack: number) {
    if (this.remoteSeek) this.remoteSeek(positionInTrack);
    else void this.seekTo(positionInTrack);
  }

  getSnapshot() {
    return this.snapshot;
  }

  subscribe(listener: (s: PlaybackSnapshot) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setMediaSession(track: PlaybackTrack) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      this.writeMetadata(track, this.artworkFor(track));
      navigator.mediaSession.setActionHandler('play', () => {
        this.remotePlay?.();
        void this.play().catch(() => this.pauseAsked?.());
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        this.pauseAsked?.();
        void this.pause();
      });
      navigator.mediaSession.setActionHandler('seekbackward', () =>
        this.seekFromOs(Math.max(0, this.snapshot.position - this.config.jumpBackward)),
      );
      navigator.mediaSession.setActionHandler('seekforward', () =>
        this.seekFromOs(this.snapshot.position + this.config.jumpForward),
      );
      // The OS scrubber would otherwise seek the element itself, which a transcoded
      // stream can't do (no byte ranges); route it through the store's seek, which
      // re-requests it. A direct stream keeps the browser's default (null = no handler,
      // as before).
      navigator.mediaSession.setActionHandler(
        'seekto',
        track.transcoded ? (d) => this.seekFromOs(d.seekTime ?? 0) : null,
      );
    } catch {
      // unsupported action handlers; ignore
    }
  }

  private writeMetadata(track: PlaybackTrack, artwork: MediaImage[]) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album,
      artwork,
    });
  }

  /**
   * The Media Session artwork for `track`. A same-origin cover (the player at `/web`) is
   * its plain URL; another origin's is fetched in CORS mode (server#201: the server's
   * `cors_origins` grant it, so it never leans on the server's CORP) and given as an object
   * URL once it lands, the metadata written again then if the same cover still plays. A
   * failed fetch falls back to the plain URL.
   */
  private artworkFor(track: PlaybackTrack): MediaImage[] {
    const src = track.artwork;
    if (!src || !corsModeFor(src, pageLocation())) {
      this.releaseArtwork();
      return src ? [{ src }] : [];
    }
    if (this.artwork?.src === src) return this.artwork.url ? [{ src: this.artwork.url }] : [];
    this.releaseArtwork();
    const entry = { src, url: null as string | null, stop: new AbortController() };
    this.artwork = entry;
    const landed = (url: string) => {
      if (this.artwork !== entry) return false; // another cover (or none) since
      entry.url = url;
      const current = this.current();
      if (current?.artwork === src) {
        try {
          this.writeMetadata(current, [{ src: url }]);
        } catch {
          // no Media Session metadata here
        }
      }
      return true;
    };
    // A cover that hangs falls back to its plain URL, as a failed one does.
    const timer = setTimeout(() => entry.stop.abort(), ARTWORK_FETCH_MS);
    void fetch(src, { mode: 'cors', credentials: 'omit', signal: entry.stop.signal })
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error(String(res.status)))))
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        if (!landed(url)) URL.revokeObjectURL(url);
      })
      .catch(() => landed(src))
      .finally(() => clearTimeout(timer));
    return [];
  }

  private releaseArtwork() {
    this.artwork?.stop.abort();
    if (this.artwork?.url?.startsWith('blob:')) URL.revokeObjectURL(this.artwork.url);
    this.artwork = null;
  }

  /**
   * Media Session position state for a transcoded track: the browser would derive it
   * from the element, whose duration is Infinity and whose time restarts at 0 on every
   * seek. So report the track-absolute position and the known duration ourselves, and
   * hand control back (clear it) once a direct track plays. Untouched for direct
   * streams that never had one set.
   */
  private syncPositionState() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    if (typeof ms.setPositionState !== 'function') return;
    const track = this.current();
    const duration = track?.transcoded ? (track.duration ?? 0) : 0;
    try {
      if (duration > 0) {
        ms.setPositionState({
          duration,
          playbackRate: this.rate,
          position: Math.min(Math.max(0, this.snapshot.position), duration),
        });
        this.positionStateSet = true;
      } else if (this.positionStateSet) {
        ms.setPositionState();
        this.positionStateSet = false;
      }
    } catch {
      // a browser that rejects the values; the lock screen just shows less
    }
  }
}

/** The store's one engine: this platform's, behind the Cast route switch (`routed`), which
 * hands playback to a Cast receiver while a session is connected and back after it. */
export function createPlaybackService(): PlaybackService {
  return routed(new WebPlaybackService());
}

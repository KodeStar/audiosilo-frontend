import type {
  BookRef,
  NativeTrack,
} from '../../modules/audiosilo-player/src/AudiosiloPlayer.types';
import type { HeadphoneKeys } from '@/stores/settings';

export type { BookRef };

export type PlaybackTrack = {
  id: string;
  url: string;
  /** Auth headers for the native engine; web uses ?token= in the URL. */
  headers?: Record<string, string>;
  title: string;
  album?: string;
  artist?: string;
  artwork?: string;
  /** Track duration in seconds, if known. */
  duration?: number;
  /** Web only: `url` is the server's transcoded stream (`?transcode=1`, see
   * `playback/transcode.ts`). It isn't byte-seekable and the element can't know its
   * length, so the web engine seeks by re-requesting with `&t=` and takes the duration
   * from `duration` above. Never set on a local file or on native. */
  transcoded?: boolean;
  /** `url` is a file on this device (a download's), not the server's stream: playing it
   * needs no network, so the periodic save keeps the slower pace (`saveIntervalMs` in
   * `store.ts`). JS only, like `transcoded`. */
  local?: boolean;
};

/**
 * A chapter clip for the native engine: the basis for the lock screen's chapter-relative
 * scrubber and prev/next-chapter buttons (Android plays each as a clipped media item; iOS
 * maps the file-relative place onto it). `fileIndex` indexes into the `tracks` passed to
 * `load`; `startInFile`/`endInFile` bound the clip within that file (`endInFile <= 0` ⇒
 * play to end of file). The whole-book timeline stays file-based in the store; the native
 * module translates between its chapters and the file-relative positions it reports. The
 * web ignores this (optional `load` arg).
 */
export type PlaybackChapter = {
  fileIndex: number;
  startInFile: number;
  endInFile: number;
  title: string;
};

/**
 * The browser refused `play()` because nothing the user did allowed sound yet (its
 * autoplay policy, `NotAllowedError`; web only, e.g. a cold `/player` deep link). Not a
 * playback failure: the store reads it as a plain pause, so the play button comes back
 * (a press is the gesture the browser wanted) instead of an error.
 */
export class AutoplayBlockedError extends Error {
  constructor() {
    super('The browser blocked playback until the user interacts with the page');
    this.name = 'AutoplayBlockedError';
  }
}

/** Why a start failed, as the listener is told (`PlaybackStartError`): the book's server
 * can't be reached, its audio didn't load, or something else. */
export type PlaybackStartReason = 'offline' | 'audio' | 'unknown';

/**
 * The engine could not start playback. The web engine throws it with `audio` when the
 * element's source failed (`play()` rejects "no supported sources"); the store's
 * `startEngine` turns every other start failure into one, `offline` when the book streams
 * from a server known to be unreachable, so a start's caller can say why (`playFailedToast`).
 */
export class PlaybackStartError extends Error {
  readonly reason: PlaybackStartReason;
  /** The server the book plays from, when known (the `offline` reason names it). */
  readonly connectionId?: string;
  constructor(reason: PlaybackStartReason, options?: { cause?: unknown; connectionId?: string }) {
    super(`Playback could not start (${reason})`);
    this.name = 'PlaybackStartError';
    this.reason = reason;
    this.connectionId = options?.connectionId;
    // The engine's own failure, for the console (set here: not every engine takes the option).
    if (options) this.cause = options.cause;
  }
}

export type PlaybackState = 'idle' | 'loading' | 'ready' | 'playing' | 'paused' | 'ended' | 'error';

/** Engine status, expressed per-track (the store maps it to the whole-book timeline). */
export type PlaybackSnapshot = {
  state: PlaybackState;
  trackIndex: number;
  /** Position within the current track (seconds). */
  position: number;
  /** Duration of the current track (seconds), if known. */
  duration: number;
  rate: number;
};

export const INITIAL_SNAPSHOT: PlaybackSnapshot = {
  state: 'idle',
  trackIndex: 0,
  position: 0,
  duration: 0,
  rate: 1,
};

/** Runtime tunables, driven by the settings store. */
export type PlaybackConfig = {
  /** Max seconds to rewind when resuming after a pause (0 = disabled). */
  autoRewindMax: number;
  /** Lock-screen / media-session skip-forward interval (seconds). */
  jumpForward: number;
  /** Lock-screen / media-session skip-backward interval (seconds). */
  jumpBackward: number;
  /** Trim the silences between words (Android only; iOS and the web ignore it). */
  smartSpeed: boolean;
  /** Compress and lift speech (native; web through Web Audio, never in Safari). */
  voiceBoost: boolean;
  /** Native: what a next / previous track press from headphones or a keyboard does (the
   * web asks the store, `onTrackKey`). */
  headphoneKeys: HeadphoneKeys;
};

/** A book's identity (the module's `BookRef`, re-exported above: the one definition), as
 * the native engine is told it (`load`'s optional `book`) and the car names it: path is the
 * identity, scoped by connection. Built from anything that carries the three fields (a
 * `NowPlaying`, a `LoadedBook`, a download entry) without its other fields riding along
 * into JSON or the bridge. */
export function bookRefOf(b: BookRef): BookRef {
  return { connectionId: b.connectionId, libraryId: b.libraryId, path: b.path };
}

/** A track as the native module takes it (exactly its fields, so nothing JS-only, such as
 * `transcoded`, crosses the bridge or lands in the car snapshot). */
export function toNativeTrack(t: PlaybackTrack): NativeTrack {
  return {
    id: t.id,
    url: t.url,
    headers: t.headers,
    title: t.title,
    album: t.album,
    artist: t.artist,
    artwork: t.artwork,
    duration: t.duration,
  };
}

/**
 * Coerce a caller's volume into the [0,1] linear-gain range every engine expects.
 * A non-finite value (a NaN from a fade computation dividing by a zero duration)
 * falls back to **1**, not 0: an out-of-range volume is a bug, and silence the user
 * can't undo is a far worse failure than a fade that doesn't fade. Web throws on an
 * out-of-range `audio.volume`, so this can't just be advisory.
 */
export function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 1;
  return Math.min(1, Math.max(0, volume));
}

/** Whether the handler plays the book itself (see `onRemotePlay`). */
export type RemotePlayHandler = () => boolean;

/** A seek the OS media controls ask for: to second `seconds` of the playing file, or by `seconds`
 * from the listener's place when `relative` (see `onRemoteSeek`). */
export type RemoteSeekHandler = (seconds: number, relative?: boolean) => void;

/** A native move can name the load whose file indexes it uses. */
export type RemoteMoveHandler = (
  trackIndex: number,
  positionInTrack: number,
  checkpoint?: boolean,
  load?: number,
) => void;

/** How `PlaybackService.swapTo` ended (see there). */
export type SwapOutcome = 'swapped' | 'moved' | 'refused';

/** A load the route switch made on the phone, identified by the book it restored. */
export type OwnLoadHandler = (
  trackIndex: number,
  positionInTrack: number,
  loaded: Promise<unknown>,
  book: BookRef,
) => void;

/**
 * Platform-agnostic playback engine. Implemented by a custom native module
 * (AVQueuePlayer / Media3) on native and HTML5 Audio on web; the player store
 * talks only to this interface so the engine stays swappable.
 */
export interface PlaybackService {
  setup(): Promise<void>;
  /** Apply runtime tunables (auto-rewind, skip intervals). */
  configure(config: PlaybackConfig): Promise<void>;
  /** `book` names the book being loaded, so a native engine that outlives the JS (the
   * Android service, played from the car) can tell later which book its queue is. The web
   * ignores it. */
  load(
    tracks: PlaybackTrack[],
    startIndex: number,
    positionInTrack: number,
    chapters?: PlaybackChapter[],
    book?: BookRef,
  ): Promise<void>;
  /** Tag assigned synchronously to the latest native load. Used to match a remote move
   * to the particular queue the download swap is installing. */
  loadGeneration?(): number | undefined;
  /**
   * Swap the queue to a new source as gaplessly as possible: keep the current
   * source playing until the new one is buffered and ready at `positionInTrack`,
   * then switch. Used to move a streaming book onto its just-downloaded local files
   * without an audible gap. Optional - callers fall back to `load` + `play`.
   *
   * Resolves `'swapped'` when the local copy takes over. It follows playback and seeks
   * within the same file while it buffers. A file change, a seek that needs a different
   * mapping, or a Cast transition returns `'moved'` so the caller can retry at the new
   * place. An unusable copy, a stop or a replacement book returns `'refused'`.
   *
   * `onSwitch` is called as the engine switches, before its first report from the new
   * source: every report until then is still the original source's, in its own track order.
   */
  swapTo?(
    tracks: PlaybackTrack[],
    startIndex: number,
    positionInTrack: number,
    chapters?: PlaybackChapter[],
    book?: BookRef,
    onSwitch?: () => void,
  ): Promise<SwapOutcome>;
  /**
   * The loaded queue's tracks again, the same files in the same order at new addresses (a
   * re-pair's token, `restreamTracks`): every request the engine makes from now on uses them
   * (its next file, a transcoded stream's seek), and what plays goes on where it is. Ignored
   * when the engine holds another queue. Optional: an engine without it keeps the items it
   * loaded until its next load (a Retry, a start, the download hot-swap).
   */
  restream?(tracks: PlaybackTrack[]): void;
  /** The loaded place came from another tab. Its next play has no local pause to rewind. */
  forgetPauseAge?(): void;
  play(): Promise<void>;
  pause(): Promise<void>;
  /** Seek within file `trackIndex` (the current one when omitted): a service in another file
   * moves to that one, so a scrub lands in the file it was made in. */
  seekTo(positionInTrack: number, trackIndex?: number): Promise<void>;
  skipToTrack(index: number, positionInTrack?: number): Promise<void>;
  setRate(rate: number): Promise<void>;
  /**
   * Set output volume as a linear gain applied to the engine's own volume (NOT the
   * device volume). Used by the sleep timer's fade-out.
   *
   * REQUIRED, and it must stay required: both engines implement it, and the one real
   * "no volume here" case (an installed native binary older than this JS bundle, or
   * iOS Safari's read-only `audio.volume`) is that engine's own private business -
   * each degrades internally to "no fade" and still resolves. An optional marker
   * would push a `?.` onto every caller to model something no caller can act on.
   *
   * Callers pass a value already inside **[0,1]** - `usePlayer.setOutputVolume` is
   * the only route here and clamps once, so engines don't re-clamp (the native side
   * still does, because that crosses a language boundary).
   */
  setVolume(volume: number): Promise<void>;
  reset(): Promise<void>;
  /**
   * Present the OS audio-route picker so the user can send playback to another output:
   * AirPlay on iOS / Safari (→ HomePod, AirPlay speakers) and the media-output switcher on
   * Android (→ Bluetooth, e.g. an Echo). Resolves `true` if a picker was shown. Optional:
   * engines/platforms without route support omit it. Chromecast is not a route picker: it
   * is a playback route of its own (`src/cast/`), with a cast token in the receiver's URLs.
   */
  showRoutePicker?(): Promise<boolean>;
  /**
   * Whether a route picker can be shown right now, so the UI can hide the button
   * where there is no support (any browser but Safari, which has AirPlay). Native engines
   * return true; web checks for the AirPlay picker.
   */
  canShowRoutePicker?(): boolean;
  /** A play pressed on the OS media controls, before the engine starts it (web Media Session).
   * `true` from the handler: it plays the book itself, and the engine starts nothing. */
  onRemotePlay?(handler: RemotePlayHandler | null): void;
  /**
   * Route the seeks the OS media controls make on the engine itself (web: the Media
   * Session's seekto, seekbackward and seekforward) through `handler` instead of seeking
   * directly. The store passes its own seek, so such a seek lowers the resume floor and saves
   * like any deliberate one: a lock-screen scrub back past the floor's tolerance would
   * otherwise never be saved. A seekto gives a track-absolute position; a seekbackward or
   * seekforward gives `relative` seconds, which the store skips by as the app's own buttons
   * do, across file edges. Optional; the native module handles its remote commands itself.
   */
  onRemoteSeek?(handler: RemoteSeekHandler | null): void;
  /**
   * Web: route the OS's next (1) / previous (-1) track (Media Session: headphones, media
   * keys, the browser's media controls) through `handler`, which skips or steps by chapter
   * as the listener chose (`runTrackKey`). Optional; the native module decides itself.
   */
  onTrackKey?(handler: ((direction: 1 | -1) => void) | null): void;
  /**
   * Native: the engine moved (iOS: is moving) because of something outside the JS API (the lock
   * screen or notification scrubber, its skip and chapter buttons, a headset, CarPlay,
   * Android Auto and their chapter lists), to `(trackIndex, positionInTrack)`.
   * iOS tells it as the seek is made, and tells a second move when it lands elsewhere.
   * The place reaches the snapshot's listeners right AFTER `handler`, on the native
   * engine and the Cast route alike (fe#211: the handler ends the listening span where the
   * engine was, before any save, cut or keep sees the new place), so a save for the move
   * waits a microtask, never runs inside `handler`. The store treats it as
   * the listener's own move (it lowers the resume floor). Not called for moves the JS asked
   * for, auto-rewind, Smart speed's skips, or a file running on into the next. Optional: the
   * web routes its OS seeks through `onRemoteSeek` instead (its engine has not moved yet when
   * the OS asks). `checkpoint`: no move at all, the engine's place told so the store saves it
   * now (Cast, as iOS suspends the app: `RoutedService.checkpoint`).
   */
  onRemoteMove?(handler: RemoteMoveHandler | null): void;
  /** Native: the OS changed the speed (CarPlay's rate button, iOS's rate command, an
   * Android controller) and the engine already applied it. Optional. */
  onRateChange?(handler: ((rate: number) => void) | null): void;
  /** Native: book seconds Smart speed has removed since the app's process started (Android's
   * total is process-wide, summed over every player the service builds, so it never goes
   * down; it can predate this JS, since the service can outlive it), reported with the
   * engine's progress ticks. Not playback state, so not in the snapshot. Optional, and never
   * called by a binary that predates Smart speed, nor on iOS (no Smart speed there). */
  onSilenceSaved?(handler: ((totalSeconds: number) => void) | null): void;
  /**
   * Native: a place the engine held back for its move (`service.native.ts`, fe#211) reached
   * the snapshot with no move told, after playing stopped (a pause or the book's end inside
   * the wait). The save made as playing stopped has the place before it, so the store saves
   * again. Optional.
   */
  onLanded?(handler: (() => void) | null): void;
  /**
   * Native (Android): the engine was asked to play, by the app or from outside it (the car, a
   * headset, the notification), told before the state that comes with it. The store follows
   * one from outside after playback stopped in `error` as a press (`playAskedFromOutside`).
   * Optional: iOS and the web never tell, nor an Android binary older than the
   * `playWhenReady` on its `onState`.
   */
  onPlayAsked?(handler: (() => void) | null): void;
  /**
   * The service loaded the book into an engine by itself, at `(trackIndex, positionInTrack)`:
   * the Cast route switch putting it back on the phone as a session ends, or when it can't be
   * cast (`RoutedPlaybackService`). `loaded` settles as that load does. The store did not ask
   * for this move, so it is told of it, and counts it as an ask of its own (`askedPlace`): the
   * phone's engine can measure a file short on this load as on any other. Optional: only the
   * route switch loads by itself.
   */
  onOwnLoad?(handler: OwnLoadHandler | null): void;
  /**
   * Native (Android): the engine stopped wanting to play (its playWhenReady turned off), told
   * before the state that comes with it. A pause the store sent has reached the engine, so a
   * `playing` it reports from here is a new play (the fence of a pause the store sent ends,
   * `pauseFenceUntil`). Web Media Session also tells of its Pause or a refused Play, which
   * cancels that remote play request before a playing report. Either keeps the next book from
   * starting by itself when this one ends now (the store's `pausedSincePlay`). Optional.
   */
  onPauseAsked?(handler: (() => void) | null): void;
  /**
   * For the store's `adoptLoaded`: where an engine this bridge did NOT load is now (a
   * queue the Android playback service loaded itself, for the car or before the app's JS
   * restarted). Seeds the bridge's merged snapshot WITHOUT emitting, so the next event it
   * re-emits carries the adopted track, place and state instead of the initial ones (a file
   * index left at 0 would map the engine's place onto the wrong file). Optional: only the
   * native bridge has an engine it did not load.
   */
  adoptPlace?(snapshot: PlaybackSnapshot): void;
  /**
   * The queue of a book the store took over without `load` (`adoptLoaded`: the Android
   * service's book, a Cast receiver's), or the phone's own copy of the loaded book (its
   * download landed while casting). The Cast route switch (`RoutedPlaybackService`) hands
   * this queue to a receiver when a session starts, and back to the phone when it ends.
   * Optional: only the route switch keeps one.
   */
  rememberLoad?(load: {
    tracks: PlaybackTrack[];
    chapters?: PlaybackChapter[];
    book?: BookRef;
  }): void;
  /** Whether playback is on a Cast receiver, or on its way there (the route switch). A
   * receiver streams the book from the server whatever the phone holds. */
  isCasting?(): boolean;
  /** Run the local swap from the returned book's place once hand-back finishes. A download
   * in the receiver's order can already be remembered while the receiver has the route. */
  deferLocalSwap?(sameOrder: boolean, resume: () => void): boolean;
  /**
   * Native: the book the engine's last report named (the module's `BookReport`), else null.
   * Valid inside the service's listeners, for the report being handled. The store drops a
   * report of a book it does not hold (`reportedOtherBook`). Absent on the web; while casting,
   * the book loaded on the receiver once it landed there (the route switch's word, else null).
   */
  reportedBook?(): BookRef | null;
  /**
   * The route switch asks this as a Cast session begins: where the loaded book is when the
   * phone's engine holds another book than the store's (Android: the car started one that was
   * not adopted, so the engine's own place is that book's), as the place the store's book shows
   * at its own speed, else null. Optional: only the route switch hands a book over.
   */
  onLoadedPlace?(handler: (() => PlaybackSnapshot | null) | null): void;
  getSnapshot(): PlaybackSnapshot;
  subscribe(listener: (snapshot: PlaybackSnapshot) => void): () => void;
}

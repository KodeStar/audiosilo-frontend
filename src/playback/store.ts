import { Platform } from 'react-native';
import { createStore } from 'zustand';

import type { ApiClient } from '@/api/client';
import { resolveClient } from '@/api/connection-clients';
import { liveClient } from '@/api/live-client';
import { invalidateFinishedProgress, qk } from '@/api/hooks';
import { queryClient } from '@/api/provider';
import { isReachable, noteFailure, noteSuccess } from '@/api/reachability';
import type { Book, Chapter, ChaptersResponse, ListeningStart, Progress } from '@/api/types';
import { engine as downloadEngine } from '@/downloads/engine';
import {
  adoptStartedChapters,
  downloadedEntryOf,
  downloadKey,
  noteDownloadEnd,
  useDownloads,
} from '@/downloads/store';
import type { DownloadManifest } from '@/downloads/types';
import { isAway, onAppStateEdge } from '@/lib/app-activity';
import { legacyIdOf, resolveConnectionId, sameConnection } from '@/lib/connection-id';
import { contentKey, contentKeyOf } from '@/lib/content-key';
import { isDeviceOnline, waitForDeviceOnline, watchDeviceOnline } from '@/lib/device-online';
import { canAutoDownload } from '@/lib/network';
import type { FilePlace } from '@/lib/paths';
import { quietly } from '@/lib/quietly';
import { flushReadingConnection } from '@/reader/reading-progress';
import { quietOffScreen } from '@/lib/visible-store';
import { withTimeout } from '@/lib/with-timeout';
import { mayActFor } from '@/stores/profiles';
import { tellOtherTabsGoing, useSession } from '@/stores/session';
import { useSettings } from '@/stores/settings';

import type { LoadedBook } from '../../modules/audiosilo-player/src/AudiosiloPlayer.types';

import { sendBookmarksBeforeRemoval } from './annotation-outbox';
import {
  bookFileSpecs,
  bookEndReachable,
  bookLengthOf,
  buildBookQueue,
  chapterAt,
  fileOf,
  endsBeforeBook,
  filePlaceIn,
  fileStartsOf,
  endsShortOfBook,
  fileDurationOf,
  FINISHED_TOLERANCE,
  holdsPlace,
  locate,
  locateBookPlace,
  placeBehind,
  queueEndsBook,
  restreamQueue,
  restreamTracks,
  shortOfFileEnd,
  skipPlace,
  toBookPosition,
  trackIdOf,
  trackIndexById,
  type BookQueue,
  type FileSpec,
  type FilePlaceAt,
} from './book-queue';
import {
  bookSourceOf,
  fetchChapters,
  localFromManifest,
  resumeStart,
  type LocalFiles,
} from './book-source';
import { connectionGeneration } from './connection-generation';
import { engineTick, engineTicker, engineTimeout, engineTimeoutsTick } from './engine-ticks';
import { tellFinishChangedElsewhere } from './finish-delivery';
import { type FinishRef, finishedSave, setFinishRecorder, type UndoRef } from './finish-route';
import {
  afterInTurn,
  appendInTurn,
  closeSpan,
  finishEvent,
  flushOutbox,
  movesNowhere,
  newEventId,
  noteOpeningBase,
  type OpenSpan,
  type OutboxEntry,
  seenBase,
  seenEvent,
  sendOnPageHide,
  type SpanEnd,
  spanIsBareMove,
  spanSaysSomething,
  spanToEvent,
  storeOpenSpan,
  usesListeningStay,
  usesListeningSync,
  waitingInTurn,
  withdrawFinish,
} from './listening-outbox';
import {
  noPress,
  overtaken,
  pausedAfter,
  pausedByItself,
  pausePressed,
  pauseReported,
  playedAfter,
  playedOnByItself,
  playerTakenAfter,
  playPressed,
  playReported,
  startedAfter,
  startPressed,
  startReached,
  type StartPress,
} from './latest-press';
import {
  ackVersion,
  cachedDeviceId,
  flushConnection,
  flushQueue,
  getDeviceId,
  guardSettled,
  type LatePlace,
  loadInitialProgress,
  mirrorIsNewest,
  mirrorTimeOf,
  noteUndoneFinish,
  type PlacedProgress,
  type ProgressSave,
  readMirror,
  saveProgress,
  updateMirror,
  writeFinishedMirror,
  writeMirror,
} from './progress-sync';
import { hearOutsidePresses, holdPlayAtEnd } from './outside-presses';
import { refreshLocalPlaces } from './use-local-places';
import { listenerSettings } from './listener-settings';
import {
  bookPlayPressed,
  newerTabPlay,
  type GaveWay,
  givesWayTo,
  type PlayingClaim,
  tabClaims,
} from './playing-claim';
import { clampRate } from './rate';
import { createPlaybackService } from './service';
import { atShownPlace, placeUnread, type QueuePlace } from './shown-place';
import { provideSpanCut } from './span-cut';
import { spanRecovered } from './span-recovery';
import { bookSpeed } from './time-left';
import { flushTimeSaved, noteSilenceSaved, silenceDelta } from './time-saved';
import { runTrackKey } from './track-keys';
import { mayNeedWebTranscode } from './transcode';
import { resolveWebTranscode, webTranscodeFromCache } from './transcode-capability';
import {
  AutoplayBlockedError,
  bookRefOf,
  type BookRef,
  clampVolume,
  INITIAL_SNAPSHOT,
  type PlaybackService,
  type PlaybackSnapshot,
  PlaybackStartError,
  type PlaybackState,
  type SwapOutcome,
} from './types';

/**
 * Is the engine actually producing audio? The strict reading of "the user is
 * listening": a buffering book is NOT playing, because no time is being spent on the
 * book yet. Used for the listening-history spans (a span must cover audio the listener
 * actually heard) and by `selectIsPlaying` for the play/pause glyph.
 *
 * The deliberately looser reading is `isTransportLiveState` below - see it for when to
 * pick which.
 */
function isPlayingState(state: PlaybackState): boolean {
  return state === 'playing';
}

/**
 * Is the transport running right now, INCLUDING a book that is buffering with playback
 * intended? The loose reading of "the user is listening": `loading` counts because the
 * book is on its way to playing, so time is about to be spent listening. (A stall that
 * outlasts the watchdog becomes `error`, which does not count - so a dead stream reads
 * as not-listening rather than listening forever.)
 *
 * Which to use: pick this one for anything that must not treat a two-second buffer as
 * the listener having stopped - the sleep timer's freeze (a countdown that froze and
 * thawed on every buffer would be jitter, and a buffering book is still a book being
 * listened to), and the words on a play/pause button (a press on one still loading calls it
 * off, so it says Pause). Pick `isPlayingState` when the answer must be "audio came out of the
 * speaker": the history spans, and the full player's glyph.
 *
 * The difference IS deliberate. The two live side by side here, rather than one being
 * re-derived in the feature that needs it, so the choice is visible at both call sites.
 */
function isTransportLiveState(state: PlaybackState): boolean {
  return state === 'playing' || state === 'loading';
}

let service: PlaybackService | null = null;
let deviceId = '';
/** The place a `stop` is saving and the book it stops (`selectBookKey`), until that save
 * ends (`saveForStop`). */
let pendingStopSave: { key: string | null; saved: Promise<unknown> } | null = null;
/** Counts the starts (`claimPlayer`: a play or an adoption, one that then fails included), so a
 * `stop` still saving tells a start made meanwhile, the same book's again too. */
let playGeneration = 0;
/** Where the playing listening began (`POST /history` when it ends); `sync`: begun on a
 * server taking listening events, whose spans carry it instead. */
let historyStart: { position: number; at: number; sync: boolean } | null = null;
/** Do we intend to be playing right now? Gates the stall watchdog so an idle/paused
 * buffer never surfaces as an error. Set by the play/pause actions and kept in sync
 * with the engine's own play state (a lock-screen play/pause flows through subscribe,
 * not the store actions). */
let wantsPlayback = false;
/** True from a play/retry request until the engine actually reaches `playing` (or the
 * attempt fails/aborts). While starting, the native bridge emits transient `ready`/
 * `paused` states as it rebuilds the queue; we must read those as "still connecting"
 * (spinner + watchdog), NOT as a real pause that would clear intent and strand the UI.
 * A genuine user/lock-screen pause arrives with this already false (we reached
 * `playing` first), so it's still distinguishable. */
let startingPlayback = false;
/** Counts the play requests (`beginPlaybackAttempt`): a paused adoption's reload tells the
 * listener's play made while its load was out from the engine playing by itself. */
let playAttempts = 0;
/** When the play this tab makes (or means to) was asked for (ms): a press here
 * or on the OS media controls. What the tabs of the web player compare: the newest wins. */
let playAskedAt = 0;
/** The current play can claim when it starts, and again if it buffers. A bare engine
 * report can resume sound after an interruption without claiming a new play. */
let playIntent: 'page' | 'remote' | null = null;
/** The play request (`playAttempts`) that gave way to another tab's claim (`giveWayTo`):
 * until a play is asked for again, a start still loading does not play once it has loaded
 * (`startEngine`). */
let yieldedAttempt = -1;
/** The pending stall→error `engineTimeout` (see armStallWatchdog). */
let stallTimer: { cancel(): void } | null = null;
/** Until when a `playing` report may be older than a pause the store fenced: the stall
 * watchdog's (`fireStallWatchdog`), or a tab's give-way pause of a Cast receiver still
 * buffering (`giveWayTo`). Sent before the pause reached the engine, and the pause wins. A
 * time, not the pause's promise: Android's resolves before the engine has paused. */
let pauseFenceUntil = 0;
/** A move the listener asked to play on from (`playOnThroughStall`: a chapter or bookmark
 * row's Play while the book plays): the book and the listener's moves then (`localMoves`),
 * the timer that ends it `SEEK_PLAY_ON_MS` after the ask, and whether a stall of it is held
 * (`holdStalledSeek`). */
let seekPlayOn: {
  np: NowPlaying;
  moves: number;
  timer: ReturnType<typeof setTimeout>;
  holding: boolean;
} | null = null;
/** Counts the pauses (`stopPlayOnThroughStall`) and stops that end a play-on, also one still on
 * its way (`playOnDue`). */
let playOnStops = 0;
/** The play attempt (`playAttempts`) the last of those pauses came in: no play asked since while
 * it is still the latest (`retry`). */
let pausedAttempt = -1;
/** A pause was asked for since the last play: the app's own and the sleep timer's
 * (`stopPlayOnThroughStall`), and the OS controls' where the engine tells of them
 * (`onPauseAsked`: the web, Android). Read as a book ends (`pausedSincePlay`). Unlike
 * `pausedAttempt`, a play the engine begins by itself ends it too. */
let pausedSince = false;
/** How long a move asked to play on keeps its stalled engine waiting (ms, from the ask). */
const SEEK_PLAY_ON_MS = 30_000;
/** A play asked of the engine from outside the app that the store follows
 * (`playAskedFromOutside`) while it is still starting, else null: over once it plays, is
 * given up (`clearPlaybackIntent`) or another play is asked for (`beginPlaybackAttempt`), so
 * a later stall is the store's book's own. The store's book, where it stood and the
 * listener's moves and speed changes (`localMoves`, `localSpeedSets`) when the play was
 * asked. `other`: the engine holds another book, one the service started: its report named
 * that book (`reportedOtherBook`), or its adoption began (`adoptLoadedBook`). */
let outsidePlay: {
  np: NowPlaying;
  snapshot: PlaybackSnapshot;
  moves: number;
  speedSets: number;
  other: boolean;
} | null = null;
/** The store's book's key once an Android report named a book while the store held it, its own
 * or another (the car's, not adopted). Every queue there names its book (the app's loads, the
 * service's own from a play spec), so a report that names none after it is of an engine that
 * holds no queue (`noQueue`), held as another book's (`reportedOtherBook`). */
let namedQueue: string | null = null;
/** What an Android report that names no book is held as: the engine was emptied while the
 * store holds its book (`stop`'s reset as its place saves, the car sync stopping another
 * person's book), so its place, the emptied queue's, is never the store's book's. */
const noQueue = Symbol('Android engine with no queue');
type OtherQueue = string | typeof noQueue;
/**
 * The engine holds another book than the store's, asked to play from outside the app and not
 * adopted yet (`outsidePlay.other`): what the engine reports is that book's. The store acts
 * on none of it for its own book (no place shown, no listening span, no save, no pick-up
 * check, no move of the listener's), and nothing of the store's book is saved, until the
 * adoption lands (the adopted book takes the engine's place and state as they are then) or
 * the play is over: an adoption that gave up leaves it to the stall watchdog, which stops the
 * engine and says playback stopped, the store's book where it stood (`fireStallWatchdog`).
 */
const engineIsAnothers = (): boolean => outsidePlay?.other === true;
/** Whether the store follows a play asked of the engine from outside the app that has not
 * played yet (`outsidePlay`). The car sync then asks whose book the engine holds
 * (`mayBeServiceChange`); a Retry or a play of the store's own asks nothing. */
export const followsOutsidePlay = (): boolean => outsidePlay !== null;
/** The adoptions of the engine's book under way (`adoptLoadedBook`): the book each takes (its
 * content key), and whether a load of the store's own book has taken the engine since it began
 * (`ownLoadTakesEngine`). Once an adoption switched the store to its book, the engine's reports
 * are that book's own. */
const adopting: { key: string; ownLoad: boolean }[] = [];
/** The store's book (its content key) once the adoption of a Cast receiver's other book gave up
 * (`adoptLoadedBook`), else null. The app leaves that session, but until it ended the receiver
 * holds that book all the same, its queue with no name. Over once a report names a book or the
 * phone's engine reports (`createService`), a load of the store's takes the engine
 * (`ownLoadTakesEngine`) or the store holds another book (`switchBook`). */
let receiverKeeps: string | null = null;
/** Whether another book than the store's is being adopted (`adopting`) and still holds the
 * engine, whose last report names no book: a Cast receiver's queue is named only once the route
 * rebuilt it (`RoutedPlaybackService.reportedBook`), after the adoption, and an engine that
 * reported nothing yet has no name to give. A move or speed of it
 * is that book's then, never the store's book's, also once a Pause ended the followed play
 * (`outsidePlay`), and once the adoption of a receiver's book gave up (`receiverKeeps`). Not
 * once a load of the store's took the engine, nor while the store holds
 * no book: there is no place of the store's to keep it from. */
const adoptionHoldsEngine = (): boolean => {
  // Nothing under way: read on every report, so no key is built for it.
  if ((adopting.length === 0 && receiverKeeps === null) || service?.reportedBook?.()) return false;
  const own = selectBookKey(usePlayer.getState());
  if (own === null) return false;
  if (receiverKeeps === own && castRouted()) return true;
  return adopting.some((a) => !a.ownLoad && a.key !== own);
};
/** A load of the store's own book is asked of the engine (`playBook`, `retry`): an adoption under
 * way reads a book the engine no longer holds, and its reports are the store's book's. */
function ownLoadTakesEngine() {
  for (const a of adopting) a.ownLoad = true;
  namedQueue = null;
  receiverKeeps = null;
}

/**
 * The content key of the book the engine's last report named, when that is not the store's
 * book, else null: Android's car or a resumption started another book, not adopted yet, or
 * the book the store's own load replaces reports a moment late. Such a report is never the
 * store's book's place, state, move or speed (`createService`). `noQueue` for an Android report
 * that names none once one named a book: the engine was emptied (`namedQueue`). Any
 * other report that names none (iOS, the web, a Cast receiver) is the store's book's.
 */
function reportedOtherBook(svc: PlaybackService): OtherQueue | null {
  const named = svc.reportedBook?.();
  const state = usePlayer.getState();
  const own = selectBookKey(state);
  if (own === null) return null;
  if (!named) {
    return namedQueue === own && !state.loadingBook && !svc.isCasting?.() ? noQueue : null;
  }
  const key = resolvedKeyOf(named);
  return key === own ? null : key;
}
/** Whether the engine's last report named another book than the store's
 * (`reportedOtherBook`): no listening of the store's book opens then. */
const engineHoldsAnother = (): boolean => service !== null && reportedOtherBook(service) !== null;
/** Whether the engine holds another book than the store's, by its last report's name
 * (`engineHoldsAnother`) or because its adoption is under way (`engineIsAnothers`, and
 * `adoptionHoldsEngine` for a receiver whose queue has no name yet):
 * the engine's reports are that book's (its moves, speed and Smart Speed), and so would any
 * move or speed asked of it be. The place reconcile moves and offers nothing then (`decide`:
 * its seek would land in the other book). */
export const engineHoldsOtherBook = (): boolean =>
  engineIsAnothers() || engineHoldsAnother() || adoptionHoldsEngine();
/**
 * The book the engine plays when it is not the store's (`reportedOtherBook`: Android's car or
 * a resumption started it and it was not adopted; after `otherBookNotAdopted` the store's book
 * shows paused while this one plays on), its connection id resolved; else null. Null too
 * while a load of the store's holds it, when the engine still reports the book that load
 * replaces, and once that book played to its end (a finished book never resumes, as the
 * store's own does not). The car sync names it for a playback resumption (`resumableBook`).
 */
export function engineOtherBook(): BookRef | null {
  if (!service || ownLoadHoldsEngine()) return null;
  const named = service.reportedBook?.();
  if (!named || reportedOtherBook(service) === null) return null;
  if (service.getSnapshot().state === 'ended') return null;
  return { ...bookRefOf(named), connectionId: resolveConnectionId(named.connectionId) };
}
/** The other book's report the car sync was last told of (`otherBookReported`), else null. */
let otherReport: { key: OtherQueue; trackIndex: number; playing: boolean; ended: boolean } | null =
  null;
/**
 * Whether the engine plays the book it holds that is not the store's (`engineOtherBook`, its
 * last report `playing`): the sound plays whatever the store's book shows, paused included
 * (`otherBookNotAdopted`, `pauseOwnBook`). The sleep timer counts down while it does
 * (`selectIsTransportLive` alone would read the store's book's pause) and its `pause` stops it.
 */
export function engineOtherBookPlays(): boolean {
  // A load of the store's holds the engine (`engineOtherBook`).
  if (!service || ownLoadHoldsEngine()) return false;
  // `playing` is false for an `ended` report, and the report must still be of that book.
  if (!otherReport?.playing) return false;
  return reportedOtherBook(service) === otherReport.key;
}
/** Told when `engineOtherBookPlays` turns (`noteOtherBookPlays`): no write of the player store
 * says so, as the store holds that book's reports. */
const otherPlaysListeners = new Set<() => void>();
let otherPlaysWas = false;
function noteOtherBookPlays() {
  const plays = engineOtherBookPlays();
  if (plays === otherPlaysWas) return;
  otherPlaysWas = plays;
  for (const listener of otherPlaysListeners) listener();
}
/** Be told when the engine starts or stops playing a book that is not the store's
 * (`engineOtherBookPlays`): the sleep timer freezes and thaws its countdown on it, as it does
 * on the store's own book's play state. Returns the unsubscribe. */
export function onOtherBookPlays(listener: () => void): () => void {
  otherPlaysListeners.add(listener);
  return () => {
    otherPlaysListeners.delete(listener);
  };
}
/** What the car sync is told of another book the engine holds (`otherBookReported`): it is new
 * or moved to another file (`moved`), it began playing (`playing`: the book a resumption
 * starts from now, `engineOtherBook`), or it played to its end (`ended`). */
export type OtherBookNews = 'moved' | 'playing' | 'ended';
let otherBookListener: ((news: OtherBookNews) => void) | null = null;

/** A report of another book than the store's (`reportedOtherBook`): a play the store follows
 * from outside is that book's (`outsidePlay.other`), and the car sync is told when it is new,
 * moved to another file or began playing (not when it plays again after buffering), as it is
 * of those changes of the store's own book (Android: the service may have started that book,
 * and the car sync adopts it). A start of its play is told as one (`playing`), whatever the
 * store's book shows: the snapshot names it for a resumption from then, adopted or not. It is
 * told too, once, when that book played to its end (`ended`): nothing to adopt, but no longer
 * the book a resumption starts (`engineOtherBook`), so the snapshot that named it is written
 * again. Not while a load of the store's holds it: that is the book the load replaces. */
function otherBookReported(key: OtherQueue, raw: PlaybackSnapshot) {
  if (outsidePlay && key !== noQueue) outsidePlay.other = true;
  if (ownLoadHoldsEngine()) return;
  // A play pressed at that book's end is its engine's, not the store's partial book's.
  holdPlayAtEnd(false);
  // The store's book stopped playing here: its listening ends now, where it was last heard
  // (the store's snapshot, which took none of this book's reports), not when the adoption
  // lands seconds later. None opens again while the engine holds this book
  // (`engineHoldsAnother`).
  endHistory();
  closeListeningSpan();
  // Nor is its place saved again while that book plays, each save dating it now: saved here
  // once, where it was last heard, and its save loop stops (an adopted book starts its own).
  if (saveLoop.running()) haltAndPersist();
  armOtherBookDeadline();
  const was = otherReport?.key === key ? otherReport : null;
  const same = was !== null && was.trackIndex === raw.trackIndex;
  // A book heard playing that buffers stays playing here, in the same file or the next one it
  // moved on to: its return to `playing` is no news (the move to that file was).
  const playing =
    raw.state === 'playing' || (was !== null && was.playing && raw.state === 'loading');
  const ended = raw.state === 'ended';
  otherReport = { key, trackIndex: raw.trackIndex, playing, ended };
  if (playing && !was?.playing) otherBookListener?.('playing');
  else if (!same) otherBookListener?.('moved');
  if (ended && !was?.ended) otherBookListener?.('ended');
}

/** How long the store's book may still show playing once the engine plays another book
 * (`otherBookReported`) and that book was not adopted: the car sync's adoption reads it
 * within a couple of seconds, waiting up to `SERVED_ORDER_WAIT_MS` more for the server's
 * chapters. */
const OTHER_BOOK_ADOPT_MS = 6_000;
/** The store's book shown playing when the engine began playing another book, while the
 * deadline for that book's adoption runs (`otherBookAdoption`), else null. Compared by book,
 * never by object: a `NowPlaying` replaced for the same book meanwhile (a chapters refresh, a
 * hot swap's commit) is still the book shown playing. */
let otherBookShown: NowPlaying | null = null;
/** That deadline: an `engineTicker`, so a held report runs it where Android has paused the
 * JS timers (screen off), and stopped at its first run. */
const otherBookAdoption = engineTicker(otherBookNotAdopted, OTHER_BOOK_ADOPT_MS);

/** The store's book was shown playing as the engine began playing another book: once that
 * book's adoption is overdue, it shows paused (`otherBookNotAdopted`). */
function armOtherBookDeadline() {
  const { nowPlaying, snapshot } = usePlayer.getState();
  if (!nowPlaying || snapshot.state !== 'playing') return;
  if (otherBookShown && sameBook(otherBookShown, nowPlaying)) return;
  cancelOtherBookDeadline();
  otherBookShown = nowPlaying;
  otherBookAdoption.start();
}

function cancelOtherBookDeadline() {
  otherBookAdoption.stop();
  otherBookShown = null;
}

/**
 * The other book the engine plays was never adopted (the car sync gave up, or never read it):
 * the store's book, shown playing at a place frozen since, shows paused there, its last place
 * heard. Its intent to play is over (that book plays on, never paused from here), and nothing
 * is saved: its place was saved once at the switch (`otherBookReported`), and saved again it
 * would be dated now. Not when the store holds another book by now (an adoption landed), a
 * load holds it, it no longer shows playing, or the engine's last report is its own again.
 * The same book under a new `NowPlaying` (a chapters refresh) still shows paused.
 */
function otherBookNotAdopted() {
  const shown = otherBookShown;
  cancelOtherBookDeadline();
  const { nowPlaying, snapshot, loadingBook } = usePlayer.getState();
  if (!shown || !nowPlaying || !sameBook(nowPlaying, shown)) return;
  if (loadingBook || snapshot.state !== 'playing') return;
  if (!engineHoldsAnother()) return;
  // An adoption still under way (a slow server's chapters) lands or gives up first.
  if (adopting.length > 0) {
    otherBookShown = nowPlaying;
    otherBookAdoption.start();
    return;
  }
  showOwnBookPaused();
}

/** The store's book shows paused where it was last heard while the engine plays another
 * book (`otherBookNotAdopted`, `pauseOwnBook`, and the store's `pause`, which then stops that
 * book itself): its intent to play is over, the engine is not asked here (its pause would be
 * that book's) and nothing is saved (its place was saved once as it stopped,
 * `otherBookReported`; saved again it would be dated now). */
function showOwnBookPaused() {
  cancelOtherBookDeadline();
  clearPlaybackIntent();
  stopSaveLoop();
  // Paused from now, so a play after a long pause checks its place first (`pickUpBeforePlay`).
  pausedAt ??= Date.now();
  const { snapshot } = usePlayer.getState();
  usePlayer.setState({ snapshot: { ...snapshot, state: 'paused' } });
}

/** Whether the engine's reports are another book's, so a pause of the engine shows nothing of
 * the store's book: its last report named another (`engineHoldsAnother`), or another is being
 * adopted from a receiver whose queue has no name yet (`adoptionHoldsEngine`). */
const pausesAnother = (): boolean => engineHoldsAnother() || adoptionHoldsEngine();

/** The app's own Pause press (`toggle`). It always reaches the engine: whatever the engine
 * plays stops, the other book too (the car's, not adopted), as a pause pressed in the app
 * while the sound plays on is no pause. While the engine's reports are another book's
 * (`pausesAnother`), the store's book shows paused itself (`showOwnBookPaused`), where it was
 * last heard and nothing saved: the engine's pause is that book's report, which the store
 * holds. Not while a load of the store's holds the engine (`ownLoadHoldsEngine`):
 * the book named then is the one that load replaces (`otherBookReported`), and the store's
 * book takes the engine's pause when its load lands. Nor does the engine report a pause at the
 * end of a partial download, where the play-on being asked for (`playOnNow`) shows its spinner. */
async function pauseOwnBook(svc: PlaybackService) {
  if (pausesAnother() && !ownLoadHoldsEngine()) showOwnBookPaused();
  else if (standsAtPartialEnd()) showStartPaused();
  await svc.pause();
}

/**
 * The sleep timer's shake in its grace, when the timer stopped the book the engine holds that
 * is not the store's (`engineOtherBookPlays` as it fired): that book plays again, as the
 * car's play would, and nothing of the store's book changes (a play press of the store's
 * reloads the store's book over it, `toggle`). False, asking nothing, once the engine no
 * longer holds such a book, or it plays already. No press of the listener's (`latest-press.ts`):
 * a book they asked for meanwhile still plays.
 */
export async function resumeOtherBook(): Promise<boolean> {
  if (!service || engineOtherBookPlays() || engineOtherBook() === null) return false;
  playedOnByItself();
  otherPlayedAt = Date.now();
  await service.play();
  return true;
}
/** When `resumeOtherBook` asked the engine to play, until Android says it was asked to
 * (`playAskedFromOutside`), as it does of any play. */
let otherPlayedAt = 0;
/** How long that word can take to arrive. */
const OTHER_PLAY_TOLD_MS = 1_000;

/** Be told when the engine reports another book than the store's (`otherBookReported`; one
 * listener: the car sync, which reads the engine's book and adopts it, names it for a
 * resumption once it plays, and, told that book `ended`, names it no more). Returns the
 * unsubscribe. */
export function onOtherBookReported(listener: (news: OtherBookNews) => void): () => void {
  otherBookListener = listener;
  return () => {
    if (otherBookListener === listener) otherBookListener = null;
  };
}
/** How long the engine's reports sent before the watchdog's pause can take to arrive. */
const STALL_PAUSE_FENCE_MS = 1_000;
/** The same for a Cast receiver's statuses before a tab's give-way pause (`giveWayTo`): they
 * cross the network, and the fence ends at the receiver's `paused` anyway. */
const CAST_GIVE_WAY_FENCE_MS = 3_000;
/** The whole-book position the current book resumed from, kept as a running high-water
 * mark. `persist` refuses to save a position far below this unless the user deliberately
 * seeked back (which lowers it) - so a slipped-through restart-at-0 can never overwrite
 * real saved progress. Compared in play order (`floorGap`): where files share a start, the
 * file decides, not the seconds. Reset per book in `playBook`. */
let resumeFloor: FilePlaceAt = { position: 0, trackIndex: 0 };
/** The book (`contentKey`) whose session began at a place not checked against its server
 * (`ResumeLookup.unchecked`), or whose server holds a place past its partial download
 * (`guardPlace`): on the legacy PUT path its saves carry the replay guard
 * (`ProgressSave.guard`, fe#198) until one of them is PUT. Set per session in `playBook`,
 * with a new id each time (`guardFor`), so an earlier session's save PUT late never lifts a
 * later one's. */
let placeGuard: { key: string; id: string } | null = null;
/** A guarded session for the book `key`, with an id its saves carry (`guard_session`), so a
 * queued one PUT later lifts it (`guardSettled`, fe#198). */
const guardFor = (key: string) => ({ key, id: newEventId() });
/** The last place `persist` captured in this tab, of the book `key` (`contentKey`),
 * with the stamp it went with, or the place a resume loaded with its record's stamp
 * (`playBook`): a paused book's stop saves that place again under that stamp
 * (`stampOfPausedPlace`). Held here, not read from the mirror: a sign-out's list refetch can
 * write another device's newer row there before the stop's save reads it. */
let lastCapture: { key: string; position: number; updated_at: string; resumed?: true } | null =
  null;
/** Set when `playBook` bailed at the resume-lookup stage (a streaming book whose resume
 * position couldn't be confirmed). `retry()` then re-runs the lookup instead of reloading
 * at a stale 0. */
let resumeLookupFailed = false;
/** The output gain currently applied to the engine, held here like `rate` (the other
 * engine parameter the store owns) so `setOutputVolume` can skip a bridge round-trip
 * when nothing changed. That matters because the sleep timer's fade calls it four times
 * a second, and its idle state calls it with 1 far more often than that.
 *
 * Not store state: nothing renders it, so a `set()` would re-render every player
 * subscriber at 4Hz. Kept in sync by EVERY route to the engine's volume, including
 * `playBook`'s direct `svc.setVolume(1)` backstop - a stale "already 1" would turn a
 * real restore into a no-op and leave the listener with a quiet book. */
let outputVolume = 1;

/**
 * Saves are held while `place-reconcile.ts` asks the server whether another device moved
 * this book's place on (a loaded book picked up again): `persist` writes nothing until
 * the hold is released, so the engine's stale place can't be saved over the other
 * device's newer one (the server is last-write-wins). A hold always ends: released by
 * its owner, or by itself after `SAVE_HOLD_MAX_MS` (a slow check never loses listening).
 */
let saveHold: {
  timer: ReturnType<typeof setTimeout>;
  expiresAt: number;
  /** A cut asked while held (`cutListeningSpanNow`), made once the hold ends with no move. */
  cutOwed?: boolean;
} | null = null;

const savesHeld = (): boolean => saveHold !== null && Date.now() < saveHold.expiresAt;
const SAVE_HOLD_MAX_MS = 5_000;
/**
 * The download hot-swap onto another file order (a download that holds other files than the
 * stream, `switchCurrentBookSource`, whether or not the playing file's index moves): the
 * book, the file's index in the stream's queue, and the download's queue. The engine reports the download's
 * index before its swap or load returns, while the store still holds the stream's queue: the
 * engine's reports are read back through the download's queue onto the stream's
 * (`throughSwap`), so the saves, the sleep timer and jump undo keep reading the playing
 * file's place. Only once the engine is on the download (`live`): a load is from the call,
 * while a gapless swap (`swapTo`) goes on reporting the stream, in the stream's order, until
 * it switches. A place at another index of that book is still refused meanwhile: by
 * `persist`, one the stream moved to while the copy buffered or the mapping put on another
 * file (the download's engine moved on), and by an untagged remote move. A move tagged
 * with the active native load commits its queue before the store takes the move.
 */
let swapHold: {
  nowPlaying: NowPlaying;
  /** The playing file's index in the stream before the swap. */
  trackIndex: number;
  load?: number;
  queue: BookQueue;
  commit: () => NowPlaying | null;
  live: boolean;
  waiting: Set<(ready: boolean) => void>;
} | null = null;
/**
 * The book (its `contentKey`) `adoptLoaded` had to reload in its own file order (fe#134): its
 * engine's place is not new and was never checked against the server, so nothing saves it
 * until it plays (whose pick-up check holds the saves first) or the listener moves it. A
 * paused load reports `ready` and `paused`, and a playing one can stall into an `error`:
 * transitions that would otherwise save that place dated now, over another device's newer
 * one. By its key, so the download hot-swap's new `NowPlaying` keeps it. Cleared by the next
 * `playing` (one reported while the reload's load holds the store only once the reload's own
 * play stands) and by `userMoved` (every book switch is one). Also set for a paused book the
 * removal of its download reloads onto the stream (`switchCurrentBookSource`): nothing was
 * heard there since its pause saved the place. And for one adopted at the end of its partial
 * download (fe#748), and any book playing on past such an end (`playOnNow`): the start that plays
 * on sets it, so one paused or failed before a sound saves nothing either.
 */
let quietAdopted: string | null = null;
/** The quiet place is the end of a partial download the service played out (`adoptNow`), not
 * where the listener left the book: this device's own record can be further on (`ownRecordOf`). */
let quietAtPartialEnd = false;
const heldBySwap = (np: NowPlaying, trackIndex: number) =>
  swapHold !== null && swapHold.nowPlaying === np && trackIndex !== swapHold.trackIndex;
/** The engine and store agree on file indexes again (on a refusal both still stream). */
function releaseSwapHold(np: NowPlaying) {
  const hold = swapHold;
  if (hold?.nowPlaying !== np) return;
  swapHold = null;
  for (const resume of hold.waiting) resume(true);
}

function cancelTabSwapMoves() {
  if (swapHold) for (const resume of swapHold.waiting) resume(false);
}

/** Wait for the queue this book's next seek will use. The web waits up to 8 s for a
 * download to buffer. A service that never completes its swap must still release callers. */
function waitForTabSwap(hold: NonNullable<typeof swapHold>): Promise<boolean> {
  const attempt = playAttempts;
  const waitingToPlay = startingPlayback && playIntent === 'page';
  const stillStarting = () =>
    waitingToPlay && attempt === playAttempts && startingPlayback && wantsPlayback;
  // A press waiting here has not asked the engine to play yet.
  if (waitingToPlay) cancelStallWatchdog();
  return new Promise<boolean>((resolve) => {
    const resume = (ready: boolean) => {
      clearTimeout(timer);
      hold.waiting.delete(resume);
      // Armed again while a start still shows connecting, also one a later play took over
      // (an OS-controls play arms no watchdog of its own): never a spinner left unwatched.
      if (waitingToPlay && startingPlayback && wantsPlayback) armStallWatchdog();
      resolve(ready);
    };
    const timer = setTimeout(() => {
      resume(false);
      if (stillStarting()) fireStallWatchdog();
    }, 10_000);
    hold.waiting.add(resume);
  });
}
/**
 * A snapshot's place in one queue read onto another queue of the same book, by its file
 * (track ids are path-keyed): the same file's index there, or `lost` for a file that queue
 * lacks.
 */
function ontoQueue(
  s: PlaybackSnapshot,
  from: BookQueue,
  to: BookQueue,
  lost: Pick<PlaybackSnapshot, 'trackIndex' | 'position' | 'duration'>,
): PlaybackSnapshot {
  const at = trackIndexById(to, from.tracks[s.trackIndex]?.id);
  if (at === s.trackIndex) return s;
  return at >= 0 ? { ...s, trackIndex: at } : { ...s, ...lost };
}
/**
 * An engine report read onto the queue the store holds while the hot-swap holds another file
 * order (`swapHold`): once it is live, a report is the download's, so it becomes the same
 * file's index in the stream's queue, and one in a file the stream lacks keeps the store's place
 * (`prev`) until the commit moves it. Except one at the playing file's stream index: a progress
 * tick carries no load tag, and the stream's own still come until the native load replaces its
 * queue (read as the download's, they named another file, and a save then stored it). Where
 * the download keeps the playing file at that index, both readings are the same file.
 */
function throughSwap(s: PlaybackSnapshot, prev: PlaybackSnapshot): PlaybackSnapshot {
  const hold = swapHold;
  if (!hold || !hold.live || s.trackIndex === hold.trackIndex) return s;
  const np = usePlayer.getState().nowPlaying;
  if (np !== hold.nowPlaying) return s;
  return ontoQueue(s, hold.queue, np.queue, {
    trackIndex: prev.trackIndex,
    position: prev.position,
    duration: prev.duration,
  });
}
/** When the transport last settled out of `playing` (a pause, from any source), else
 * null. A play after `LONG_PAUSE_MS` of it is a book picked up again, which is when
 * another device may have moved its place on (`onPickedUpAgain`). */
let pausedAt: number | null = null;
export const LONG_PAUSE_MS = 60_000;
/** How long a Play press of a book picked up again waits for the pick-up check before the
 * engine starts (`toggle`, fe#158): a check that answers by then moves the book before a
 * sound of the old place; a slower one goes on while the book plays, as a lock-screen play's
 * does. */
export const PICK_UP_WAIT_MS = 1_500;
let pickedUpAgainListener: (() => unknown) | null = null;
/** A pick-up check due while a load held the store (`loadingBook`, by its content key): the
 * place reconcile skips while that hold is set, so the check waits for its release (the
 * subscription beside the download hot-swap's) instead of being used up by a `playing`
 * reported during the load. */
let pickUpDue: string | null = null;
/** The download hot-swap of the book (its content key) whose download landed while a load
 * held the store (`loadingBook`) or a start was on its way (`startsInFlight`: a start of the
 * book already loaded holds nothing): the snapshot is the previous place until that load
 * lands, and a swap's own load made meanwhile would land after the start's, at that place.
 * Also one that landed before a start made the book the store's (nothing saw it land), and
 * one that landed while the engine held another book (`engineHoldsOtherBook`), run once the
 * engine reports the store's book again. It runs once both are over (`runDueSwap`), and is
 * dropped by a start or a reload that placed nothing (a failed load releases the hold too). */
let swapDue: string | null = null;

/** The pick-up wait out now (`pickUpBeforePlay`): a press in the foreground while it is out
 * waits for it too, never past it. Over once the book plays (`createService`). */
let pickUpWait: Promise<unknown> | null = null;

/**
 * A Play press of a book picked up again (paused `LONG_PAUSE_MS` or more) in the foreground:
 * the pick-up check runs before the engine starts, for up to `PICK_UP_WAIT_MS`, so a newer
 * place another device left is moved to before any of the old place sounds (fe#158). The
 * player shows `loading` meanwhile, as for a book loading, so a second Play is not offered;
 * a press that reaches the store anyway waits for the same check (`pickUpWait`), and the
 * latest press is the one that starts the engine. The play is then no pick-up of its own
 * (`pausedAt` cleared): a check still out goes on while it plays. The stall watchdog's grace
 * starts again once the engine is asked. In the background (a press from the car or a headset
 * reaching the store, where Android may hold the JS timers) nothing waits: the check runs once
 * the engine plays, as before. Resolves true when the press no longer stands (paused, or
 * pressed again, while it waited). A book left paused by that is paused from now (the engine
 * never left `paused`, so no transition marks it), so a play after another long pause is a
 * pick-up again.
 */
async function pickUpBeforePlay(): Promise<boolean> {
  const attempt = playAttempts;
  // Before the wait already out is joined too: away its timer may be held, and a load answers
  // for its own book.
  if (isAway() || usePlayer.getState().loadingBook) return false;
  if (!pickUpWait) {
    const listener = pickedUpAgainListener;
    if (!listener || pausedAt === null || Date.now() - pausedAt < LONG_PAUSE_MS) return false;
    pausedAt = null;
    const wait = withTimeout(Promise.resolve(listener()), PICK_UP_WAIT_MS, 'pick-up check')
      .catch(() => undefined)
      .finally(() => {
        if (pickUpWait === wait) pickUpWait = null;
      });
    pickUpWait = wait;
  }
  const { snapshot } = usePlayer.getState();
  if (snapshot.state !== 'loading')
    usePlayer.setState({ snapshot: { ...snapshot, state: 'loading' } });
  await pickUpWait;
  if (attempt !== playAttempts || !wantsPlayback) {
    if (!wantsPlayback) settlePickUpWaitPaused();
    // Pressed again, or another start (a Retry) took over: until that one plays, the book
    // is paused from now, so a play after another long pause is still a pick-up.
    else if (!isPlayingState(usePlayer.getState().snapshot.state)) pausedAt ??= Date.now();
    return true;
  }
  cancelStallWatchdog();
  armStallWatchdog();
  return false;
}

/** A press paused while the pick-up wait was out: the `loading` it showed (no engine event
 * follows: the engine never left `paused`) is `paused` again, and the book is paused from
 * now, so a play after another long pause is a pick-up again. Not once the book played past
 * that wait (the save loop runs: a press from the background, a play or an adoption of the
 * car's): the engine's own `paused` is to come, and shown paused before it, that report would
 * be no transition, so the place would not be saved and the save loop never end. */
function settlePickUpWaitPaused() {
  if (saveLoop.running()) return;
  const { snapshot } = usePlayer.getState();
  if (snapshot.state === 'loading')
    usePlayer.setState({ snapshot: { ...snapshot, state: 'paused' } });
  if (!isPlayingState(usePlayer.getState().snapshot.state)) pausedAt ??= Date.now();
}

/** Tell the pick-up listener now, or once the load holding the store lands (`pickUpDue`). */
function pickUp() {
  const { loadingBook } = usePlayer.getState();
  if (loadingBook) pickUpDue = loadingBook;
  else void pickedUpAgainListener?.();
}
/** Counts the listener's own moves in the loaded book (seeks, track jumps, a book
 * started): a reconcile that sees it change while its check was out stands back. */
let localMoves = 0;
/** Counts the listener's speed changes (`setRate`): kept apart from `localMoves`, which the
 * place reconcile reads, and read by `persist` while another book is on its way to being
 * adopted. */
let localSpeedSets = 0;
/** Whether the listener neither moved the book nor set its speed since the play followed from
 * outside was asked (`outsidePlay`): the hold of the store's book's saves ends once they did. */
const listenerUntouchedSinceAsked = (): boolean =>
  outsidePlay?.moves === localMoves && outsidePlay.speedSets === localSpeedSets;

/** `playBook`s running now. An adoption that read while one ran stands back: the start
 * switches the book only after its own awaits, so an adoption landing between would take
 * the connection, the retry request and the save loop out from under it. */
let startsInFlight = 0;

/** The book shown in error for a place that can't be read, while the engine is emptied of the one
 * before it (`playBook`). */
let emptiedFor: NowPlaying | null = null;

/** Whether a load of the store's holds the engine (`loadingBook`, `startOnItsWay`), or the store
 * is emptying it for the book shown (`emptiedFor`): a report naming another book then is the book
 * that goes, not one the car plays. Not a start still looking its book up: it has loaded nothing,
 * and the book reported is the engine's. */
function ownLoadHoldsEngine(): boolean {
  const { loadingBook, nowPlaying } = usePlayer.getState();
  return (
    loadingBook !== null ||
    startOnItsWay !== null ||
    (emptiedFor !== null && emptiedFor === nowPlaying)
  );
}

/** A book's start (`playBook`), as `retry()` runs it again. */
type PlayRequest = {
  connectionId: string;
  libraryId: number;
  book: Book;
  chapterData?: ChaptersResponse;
};

/** The start of the loaded book, taken as that book is (`switchBook`), so `retry()` can re-run the
 * resume path after a lookup failure. */
let lastPlayRequest: PlayRequest | null = null;
/** The latest start asked of the store, claimed at once (`claimPlayer`), while its book is still
 * being looked up and the one before it is still loaded. `lastPlayRequest` again once a start came
 * to nothing before its load. */
let claimedStart: PlayRequest | null = null;

/** A start (`playBook`) whose load is on its way, from its play attempt until it plays (`play`:
 * whether it will). The engine still holds the book that load replaces (a Cast receiver plays
 * it until the queue lands), so a press then is this start's (`pressDuringStart`, fe#546).
 * `car`: one its caller can call off (`wanted`), the car's, whose native side waits for the load
 * and presses play itself as it lands. */
type StartOnItsWay = { request: PlayRequest; play: boolean; car: boolean };
let startOnItsWay: StartOnItsWay | null = null;
/** The latest start that reached its play attempt (`startOnItsWay` from then), kept once it
 * ends: an earlier start of the book landing after it never plays over what it decided. */
let attemptedStart: PlayRequest | null = null;

/** `startOnItsWay` while it is still the latest start (`lastPlayRequest`) of the book the store
 * holds: a press is its own. Not once that book is gone (a `stop`, a sign-out) while the start
 * still runs. */
function pressableStart(): StartOnItsWay | null {
  const start = startOnItsWay;
  const np = usePlayer.getState().nowPlaying;
  return start && np && lastPlayRequestFor(np) === start.request ? start : null;
}

/** A start's play turned off while its load is on its way (`pressDuringStart`, the store's
 * `pause`): the book shows paused at once, and is paused from now, as a pause's transition marks
 * it (no transition follows: the engine's reports show paused until the load lands, `onReport`),
 * so a play after a long pause is a pick-up (`pickUpBeforePlay`). */
function showStartPaused() {
  pausedAt ??= Date.now();
  const { snapshot } = usePlayer.getState();
  usePlayer.setState({ snapshot: { ...snapshot, state: 'paused' } });
}

/** The play/pause press (`toggle`) while a start's load is on its way (`startOnItsWay`): it
 * turns that start's play off (the book shows paused at once and loads paused) or on again (its
 * spinner, its stall watchdog; the start plays it once loaded), where the start would otherwise
 * play over it once loaded. On when the start would not play: pressed off, or its attempt over
 * meanwhile with the book shown paused or in error (a Cast hand-back, `onOwnLoad`; another tab's
 * play, `giveWayTo`; the stall watchdog): a Play press there never turns it off. Turned off, the
 * phone's engine is paused (FE-ANDROID-4: whatever plays stops, as the book the load replaces
 * would play on under a failed load's error); a Cast receiver is not, as the pause would reach
 * the media the queue replaces, which the queue (sent paused) stops, and a failed load hands the
 * book back. */
async function pressDuringStart(
  svc: PlaybackService,
  start: StartOnItsWay,
  askedAt: number | undefined,
  /** The listener's press, not yet told of (`toggle`). */
  pressed: boolean,
) {
  start.play = !(start.play && wantsPlayback);
  if (start.play) {
    if (pressed) playPressed();
    beginPlaybackAttempt(askedAt);
    const { snapshot } = usePlayer.getState();
    usePlayer.setState({ snapshot: { ...snapshot, state: 'loading' } });
    return;
  }
  pausePressed();
  stopPlayOnThroughStall();
  clearPlaybackIntent();
  showStartPaused();
  if (!castRouted()) await svc.pause();
}

/** `request` when it is a start of `ref`'s book, else null. */
const requestOf = (request: PlayRequest | null, ref: ContentRef): PlayRequest | null =>
  request &&
  contentKey(request.connectionId, request.libraryId, request.book.rel_path) === contentKeyOf(ref)
    ? request
    : null;
/** `lastPlayRequest` when it was a start of `ref`'s book, else null. */
const lastPlayRequestFor = (ref: ContentRef) => requestOf(lastPlayRequest, ref);
/** `claimedStart` when it is a start of `ref`'s book, else null. */
const claimedStartFor = (ref: ContentRef) => requestOf(claimedStart, ref);

const MIN_HISTORY_MS = 20_000; // ignore listening spans shorter than this
const STALL_GRACE_MS = 3_000; // a 'loading' that outlasts this is treated as a dead stream
/** How long a downloaded book waits for its server's place before it starts from this
 * device's records (`loadInitialProgress`), well inside a car's 10 s wait for a start. A start
 * from the saved place reads it beside its item and chapters (`readPlaceEarly`), so this wait
 * and theirs (`FRESH_SOURCE_WAIT_MS`, 3 s) run together. */
export const DOWNLOADED_PLACE_WAIT_MS = 3_000;

// The periodic save's two paces (`saveIntervalMs`, perf P4). The server derives listening
// sessions from these saves and the spans cut with them (audiosilo-server
// internal/catalog/sessions.go: a session reads as playing for 60 s after one, `livePlaying`,
// and as ended after 10 min without one, though a later one whose position advanced by about
// the elapsed time still continues it). The slower pace sits ON that 60 s window, so a
// session saved at it can read as paused for the moment before its next save lands;
// changing either pace means revisiting those windows (CROSS-REPO.md section 20).
// The faster one is also the pace of this device's own record of the place, which never
// slows (`placeLoop`).
const SAVE_INTERVAL_MS = 15_000;
/** The pace of what the save sends while nobody is looking or nothing is streaming: each
 * save is a request that wakes the radio by itself. */
const QUIET_SAVE_INTERVAL_MS = 60_000;
const SLIP_TOLERANCE = 60; // a save more than this far below the resume floor is suspect

/** How far `place` is behind the resume floor in `np`'s play order, seconds (negative:
 * ahead): whole-book seconds, except across a file of unknown length, where a later file is
 * ahead and an earlier one behind whatever their seconds (`placeBehind`). */
function floorGap(np: NowPlaying, place: FilePlaceAt): number {
  return placeBehind(np.queue.offsets, place, resumeFloor);
}

/** Lower the resume floor after a deliberate user seek/jump, so a legitimate backward
 * move (or a restart) is allowed to save instead of being blocked by the guard. */
function lowerFloorTo(np: NowPlaying, place: FilePlaceAt) {
  if (Number.isFinite(place.position) && floorGap(np, place) >= 0) {
    resumeFloor = { position: Math.max(0, place.position), trackIndex: place.trackIndex };
  }
}

/** A move of the listener's own in the loaded book (a seek, a track jump, a book
 * started): the place chosen (`choosePlaceHere`), any move to another tab's place given up on
 * called off (`lateTabSeek`), and, given where it lands (`position` seconds into file
 * `trackIndex` of `np`), the resume floor lowered to it (`lowerFloorTo`). */
function userMoved(to?: { np: NowPlaying; trackIndex: number; position: number }) {
  clearLateTabSeek();
  choosePlaceHere();
  if (to) {
    lowerFloorTo(to.np, {
      position: toBookPosition(to.np.queue.offsets, to.trackIndex, to.position),
      trackIndex: to.trackIndex,
    });
  }
}

/** The listener chose the loaded book's place in this tab: counted for the place reconcile
 * (`localMoves`), and theirs from here, whatever another tab played meanwhile
 * (`otherTabPlayed`). */
function choosePlaceHere() {
  endSeekPlayOn(true);
  localMoves++;
  cancelTabSwapMoves();
  quietAdopted = null;
  quietAtPartialEnd = false;
  otherTabPlayed = null;
  placeChosen = true;
}

/** Engine tunables derived from the settings store. */
function currentConfig() {
  const s = useSettings.getState();
  return {
    autoRewindMax: s.autoRewindMax,
    jumpForward: s.skipForward,
    jumpBackward: s.skipBackward,
    smartSpeed: s.smartSpeed,
    voiceBoost: s.voiceBoost,
    headphoneKeys: s.headphoneKeys,
  };
}

export type NowPlaying = {
  /** The connection this book is playing through (scopes saves + download lookups). */
  connectionId: string;
  libraryId: number;
  path: string;
  title: string;
  author: string;
  cover: string;
  queue: BookQueue;
  /** A podcast episode (Bridge Phase 2d-1; set only then): no end credits, no cast, no
   * keep-ahead (it downloads only when asked, or started with `autoDownloadEpisodes` on). A
   * view field only. */
  episode?: true;
  /** Set only on a book whose start failed as its place could not be looked up: the place this
   * device last knew of it (null: none), which screens show (`atShownPlace`) while the snapshot
   * is at 0. Never saved, nor what Retry loads (it looks the place up again), nor where a skip
   * counts from (`placeUnread`). Gone once a move of the listener's own shows its place
   * (`placeShown`). */
  unreadPlace?: QueuePlace | null;
};

/** The loaded book as the player shows it, built the same way by every path that loads one
 * (`playBook`, `adoptLoaded`). A downloaded book uses its local cover; with no client and
 * no local cover there's simply no cover (offline, connection gone) and the player falls
 * back to a placeholder. */
function nowPlayingOf(
  ref: BookRef,
  book: Book,
  queue: BookQueue,
  api: ApiClient | null,
  local?: LocalFiles,
): NowPlaying {
  return {
    ...bookRefOf(ref),
    title: book.title,
    author: book.author || book.narrator || '',
    cover: local?.artwork ?? api?.coverUrl(ref.libraryId, ref.path) ?? '',
    queue,
    ...(book.episode ? { episode: true as const } : {}),
  };
}

/** The identity of the book that just finished - enough for a UI-layer end-of-book
 * flow (end credits) to show it and resolve the next book, captured by `finishBook`
 * before playback state is torn down. */
export type FinishedBook = {
  connectionId: string;
  libraryId: number;
  path: string;
  title: string;
  author: string;
  cover: string;
  /** A podcast episode (`NowPlaying.episode`): it never opens the end credits. */
  episode?: true;
};

type PlayerState = {
  nowPlaying: NowPlaying | null;
  snapshot: PlaybackSnapshot;
  rate: number;
  /**
   * The book (its `contentKey`) `playBook` just swapped in whose engine load has not landed
   * yet, else null. Until it lands the snapshot still holds the PREVIOUS book's place (the
   * native engine reports the new queue only once its load resolves, and the old book's
   * ticks can still arrive meanwhile), so mapping it through this book's queue puts the
   * listener somewhere they have never been. The spoiler gates wait it out
   * (`selectPlacedBookKey`, `use-listening-position.ts`). Only set when the book changes, and
   * by `adoptLoaded` while it reloads the engine in the adopted queue's order (a tick until
   * then still counts in the engine's old order: `reloadAdopted`).
   */
  loadingBook: string | null;
  /** Whether the engine can show an OS audio-route / casting picker on this platform
   * (set when the engine is created). Drives whether the player shows the cast button. */
  canRoutePick: boolean;

  /** Start a book. Omit startBookPosition to resume from saved progress; pass
   * startTrack to begin at a specific file (used when file durations are
   * unknown, so a whole-book position can't address a track). `press`: when the start was asked
   * for among the listener's presses (`startPressed`), else now. `connectionId` is the
   * server this book is loaded through - it scopes saves, downloads and invalidations.
   * `startSpeed` plays it at that speed; without it the book plays at its saved speed
   * (else the default), also when it starts at an explicit place. `goesOn`: the start file is no
   * place the listener chose but where the book's own play goes on past a partial download
   * (`playOnNow`): it acknowledges no row of another device's (fe#750), and its place is checked
   * against the server as it plays, as an adoption's is (`quietAdopted`). It names its place and
   * speed itself: nothing this device knows of the book is read for them. */
  playBook: (
    connectionId: string,
    libraryId: number,
    book: Book,
    chapterData?: ChaptersResponse,
    startBookPosition?: number,
    startTrack?: number | FilePlace,
    startSpeed?: number,
    wanted?: () => boolean,
    superseded?: () => boolean,
    askedAt?: number,
    press?: StartPress,
    goesOn?: boolean,
  ) => Promise<void>;
  /** The app's Play/Pause press. Its pause stops whatever the engine plays, another book not
   * adopted included (`pauseOwnBook`). A play counts as the listener's last press
   * (`playPressed`), unless `askedAt` is given: that caller dated the press, and told of it (or
   * it is none). */
  toggle: (askedAt?: number) => Promise<void>;
  /** Stop the sound (the sleep timer): the engine pauses whatever book it plays, the car's not
   * adopted included (also while the store's book shows paused, `engineOtherBookPlays`), and
   * the store's book, shown playing or loading, shows paused. */
  pause: () => Promise<void>;
  /** Re-load the current track at the current position and resume - recovery after
   * the engine reports an `error` (e.g. the stream became unreachable). `askedAt`: as `toggle`'s. */
  retry: (askedAt?: number) => Promise<void>;
  /** Seek to a whole-book place. `file`: the file it is in and the seconds into it, when the
   * caller knows them (a chapter's), else the playing file: among files that share a start
   * (lengths unknown, `locate`) it is that file, not the first. */
  seekBook: (bookPosition: number, file?: FilePlace) => Promise<void>;
  /** Seek within the current track (used when the whole-book timeline is unknown). */
  seekInTrack: (positionInTrack: number) => Promise<void>;
  /** Jump to a track by index (multi-file books without a reliable timeline). */
  goToTrack: (index: number) => Promise<void>;
  /** Move `delta` seconds from the place (`landingPlace`). Nothing on a book whose place is still
   * to be read (`placeUnread`). */
  skipSeconds: (delta: number) => Promise<void>;
  /** Where a move relative to the place begins (a skip, Previous/Next: `stepSegment`): the
   * target of a seek still landing, else the place shown (`atShownPlace`). Two quick presses
   * then move on from the first's target, not twice from where the engine still reports. */
  landingPlace: () => { trackIndex: number; position: number };
  setRate: (rate: number) => Promise<void>;
  /** Apply an output gain to the engine - the sleep timer's fade-out. This is the ONLY
   * way out of the store to the engine's volume, so it is where the [0,1] clamp lives
   * (engines trust it), and where the gain the engine is already at is remembered: a
   * call that would not change it costs nothing, so a 4Hz fade (and the restore-to-full
   * that every timer path makes defensively) is free rather than a bridge round-trip
   * each. A no-op before an engine exists. */
  setOutputVolume: (volume: number) => Promise<void>;
  stop: () => Promise<void>;
  /** Mark the current book finished (from its natural end, or a manual "mark as
   * finished"): persist `finished: true`, tear down playback, optionally delete its
   * downloaded copy, and return the book's identity for a follow-on UI flow. Null when
   * nothing is playing. */
  finishBook: () => FinishedBook | null;
  /** Present the OS audio-route picker (AirPlay on iOS and in Safari, the Android output
   * switcher; Cast has its own button). No-op if the engine doesn't support it. */
  showRoutePicker: () => Promise<void>;
  /** Android: take over the book the playback SERVICE has loaded (the car started
   * it, or it kept playing while the app's JS restarted), without reloading the engine unless
   * it plays another file order than the queue's: the queue is built as `playBook` builds it,
   * the place and speed are the engine's, and the resume floor is that place, so the save loop
   * saves under that book from where it is. `reread` reads the service's book again once the
   * book's source is read, so a pause, a move or a speed change made meanwhile stands.
   * Resolves whether it adopted (false: the book's connection and download are gone, its
   * item could not be read, the service plays another book or order now, or another book
   * started meanwhile). See `adoptLoadedBook`. */
  adoptLoaded: (book: LoadedBook, reread?: () => Promise<LoadedBook | null>) => Promise<boolean>;
};

/** Persist the current whole-book position (offline-safe). Pass `forceFinished` to
 * record the book as finished regardless of position - used by `finishBook` for the
 * natural end AND for a manual "mark as finished" mid-book. A forced finish bypasses the
 * position/slip guards (they exist to protect an in-progress place, not a deliberate
 * completion) and records the whole-book duration so the book reads as 100% done.
 * `local`: only this device's own record of the place, with no request (`placeLoop`).
 * `leaving`: the last save before the book unloads (a stop, a Mark as finished, a switch to
 * another book) or the app is suspended (a Cast checkpoint): a seek still landing saves its
 * target.
 * Resolves the whole-book place saved (this device's record of it, and its server's save
 * when one goes), else undefined: none saved, or the server held it back or refused it. */
async function persist(opts?: {
  forceFinished?: boolean;
  unfinished?: boolean;
  local?: boolean;
  leaving?: boolean;
}): Promise<number | undefined> {
  const { nowPlaying, snapshot, rate, loadingBook } = usePlayer.getState();
  if (!nowPlaying) return;
  // A book whose load has not landed has no place here yet: the snapshot is still the
  // PREVIOUS book's (`loadingBook`), and mapped through this book's queue it is a place
  // this book never had (a switch of person, a sleep timer or a stall mid-start would save
  // it; a forced finish is the listener's own).
  if (loadingBook && !opts?.forceFinished) return;
  // Nor while the hot-swap moves the playing file to another index (`swapHold`).
  if (heldBySwap(nowPlaying, snapshot.trackIndex) && !opts?.forceFinished) return;
  // Nor an adoption's reloaded place, until it plays (`quietAdopted`).
  if (quietAdopted === contentKeyOf(nowPlaying) && !opts?.forceFinished) return;
  // Nor while the engine holds another book on its way to being adopted
  // (`engineIsAnothers`): nothing of this book was heard since it stopped. Unless the
  // listener moved it or set its speed since that play was asked (`listenerMove` shows the
  // place, `setRate` keeps the speed for this book): that is theirs, and an adoption that
  // lands would otherwise drop it unsaved.
  if (engineIsAnothers() && listenerUntouchedSinceAsked() && !opts?.forceFinished) {
    return;
  }
  // Nor a place another tab has played past (`otherTabPlayed`), nor one on its way to that
  // tab's (`catchingUp`): dated now, it would be the newest in the mirror the tabs share.
  if ((behindOtherTab(nowPlaying) || movingToTabPlace(nowPlaying)) && !opts?.forceFinished) return;
  const forceFinished = opts?.forceFinished ?? false;
  // Held while a reconcile check is out (a finish is the listener's own and still saves).
  // Past its deadline the hold is over even when its timer has not fired (Android pauses
  // JS timers in the background): end it here, and this save is the flush it owed.
  if (saveHold && !savesHeld()) {
    clearTimeout(saveHold.timer);
    saveHold = null;
  }
  if (saveHold && !forceFinished) return;
  const { partial } = nowPlaying.queue;
  const duration = bookLengthOf(nowPlaying.queue);
  const seeking = seekOf(nowPlaying);
  // A seek the engine could still refuse is no periodic save. A stop or a Mark as finished
  // saves the listener's chosen place before unloading (where the span closed, and the one
  // an Undo goes back to), and does not raise the floor there.
  if (seeking?.landedAt === null && !forceFinished && !opts?.leaving) return;
  const { end, trackIndex } = placeNow(nowPlaying, snapshot);
  let position = end?.pos ?? Number.NaN;
  // An engine reporting NaN (a stream with no length yet) has no place to save; a finish
  // still saves (at the book's end).
  if (!Number.isFinite(position)) {
    if (!forceFinished) return;
    position = 0;
  }
  if (forceFinished) {
    if (duration > 0) position = duration; // a completed book reads as 100%
  } else {
    if (position <= 0 && !(opts?.leaving && seeking)) return;
    // Guard against a slipped-through restart corrupting real progress: a position far
    // below the resume floor (without a deliberate backward seek, which lowers the floor)
    // is treated as a spurious reset and not saved. The server is last-write-wins, so a
    // small-position save with a newer timestamp would otherwise permanently overwrite the
    // user's place.
    const behind = floorGap(nowPlaying, { position, trackIndex });
    if (behind > SLIP_TOLERANCE) return;
    // Advanced on an engine place only, never a seek's target. Into a later file past one of
    // unknown length, only to that file's start: until its first tick, the report naming the
    // new file can still carry the old one's seconds (Android's item change), and a floor
    // raised to those would refuse every save until playback passed them again.
    if (!seeking && behind <= 0) {
      resumeFloor =
        behind === -Infinity
          ? { position: nowPlaying.queue.offsets[trackIndex] ?? position, trackIndex }
          : { position, trackIndex };
    }
  }
  const key = contentKeyOf(nowPlaying);
  // A queued save of this session PUT since (a replay): the guard is over.
  if (placeGuard && guardSettled(placeGuard.id)) placeGuard = null;
  const guard = placeGuard;
  // A finish is the listener's own: never held back.
  const guarded = guard?.key === key && !forceFinished;
  const save = {
    connectionId: nowPlaying.connectionId,
    libraryId: nowPlaying.libraryId,
    path: nowPlaying.path,
    position,
    duration,
    finished:
      forceFinished ||
      atPlayedEnd(nowPlaying, end) ||
      (!opts?.unfinished && queueEndsBook(nowPlaying.queue, { position, trackIndex })),
    playback_speed: rate,
    device_id: deviceId || cachedDeviceId(),
    updated_at: new Date().toISOString(),
    // The file place (fe#188), the mirror's only (a PUT never sends it), on both paths: an
    // older capture's file place never outlives the place it was taken at.
    ...(forceFinished || !end?.file ? {} : { file: end.file, file_pos: end.filePos }),
    // Its queue ends before the book (D3): a span recovered past this save never reads its
    // end as the book's (`mirrorSpanEnd`).
    ...(!forceFinished && partial ? { partial: true as const } : {}),
    ...(guarded ? { guard: true, guard_session: guard.id } : {}),
  };
  if (save.finished) save.updated_at = stampOfFinish(key, save.updated_at);
  const sync = usesListeningSync(nowPlaying.connectionId);
  // The last legacy save of a paused book before it unloads (a stop, a sign-out's) is no new place:
  // nothing was heard since the capture that took it. It keeps that capture's stamp, held or
  // queued or PUT: dated now, it would win (last write by `updated_at`) over another device's
  // move made since, which a guard read lets through when that move went back. A playing
  // book's stop keeps its fresh stamp, a rebuffering one's too (`isTransportLiveState`): the
  // listener was there until now. So does the first capture after a resume when the book has
  // not played (`resumed`: the engine's first pause or a refused autoplay), whose place is the
  // resumed record's; any later one, a Stay or a speed set while paused, is dated now.
  if (
    !sync &&
    (opts?.leaving || lastCapture?.resumed) &&
    !forceFinished &&
    !isTransportLiveState(snapshot.state)
  ) {
    save.updated_at = stampOfPausedPlace(key, position) ?? save.updated_at;
  }
  lastCapture = { key, position, updated_at: save.updated_at };
  // Sync v2 sends the place in listening events. The capture keeps the device mirror.
  if (sync) {
    const heard = span;
    if (opts?.unfinished) await writeMirror(save, { advanceOnly: true });
    else await writeMirror(save);
    if (heard && heard === span && sameBook(heard, nowPlaying) && !forceFinished && end)
      heard.to = end;
    return position;
  }
  // The book named's own server (during a switch, `nowPlaying` is still the previous book
  // until the next one loads: a save meanwhile goes to the previous book's server). Read
  // again when the save is sent (`liveClient`): a re-pair since this capture changed the
  // token, and the old one is refused (401) and would lose the save.
  // A downloaded book started while its connection wasn't there (a session that could not
  // be read yet: a CarPlay launch with the phone locked) keeps this device's record of its
  // place meanwhile, and sends from when it is back.
  const api = liveClient(nowPlaying.connectionId);
  // The legacy PUT path's own record alone (`placeLoop`): the mirror, and no request. A
  // server known to be away is sent nothing either way (`saveProgress` writes the mirror
  // and queues the save), so that capture goes whole and the queue holds the same place.
  // No client (the connection not there yet): the mirror alone, so the device record does
  // not stand still while the download plays (fe#265).
  if (!api || (opts?.local && isReachable(nowPlaying.connectionId))) {
    await writeMirror(save);
    return position;
  }
  const outcome = await saveProgress(api, save);
  // Once a guarded save is PUT, the server had nothing further on: the session's saves go
  // straight on from here.
  if (guarded && outcome === 'saved' && placeGuard === guard) placeGuard = null;
  return outcome === 'saved' || outcome === 'queued' ? position : undefined;
}

/** Where the engine last played a book (`key`, its `contentKey`) to its end, until the book
 * plays again or is loaded again. `asked`: that place is still the target of a skip past the
 * end, not the engine's own, and these are the listener's moves then (`localMoves`). */
let playedOut: { key: string; to: SpanEnd; asked: number | null } | null = null;

/** The engine ended `np` at `at`: note where it played out (`playedOut`). Not when the
 * listener moved the place back and the engine ended before that reached it (the seek still
 * out, the report from before it, `stale`, or at its very target, which the native services
 * show before the engine plays from there): the book is where they put it. */
function notePlayedOut(np: NowPlaying, at: PlaybackSnapshot, stale: boolean) {
  playedOut = null;
  const to = endAt(np, at.trackIndex, at.position);
  if (!to) return;
  const left = seekLeft?.np === np ? seekLeft : null;
  const asked = left?.to.trackIndex === at.trackIndex && left.to.position === at.position;
  if (left && (asked || stale || seekOf(np))) {
    const before = left.from[left.from.length - 1];
    const from = asked ? endAt(np, before.trackIndex, before.position) : to;
    const target = endAt(np, left.to.trackIndex, left.to.position);
    if (from && target && movesBack(np, from, target)) return;
  }
  playedOut = { key: contentKeyOf(np), to, asked: asked ? localMoves : null };
}

/** A later report in `ended` gives the engine's own place where the end was told at a skip's
 * target: a skip in a file of unknown length goes past its real end, and the native services
 * show the target until the engine's next report. */
function settlePlayedOut(np: NowPlaying, at: PlaybackSnapshot) {
  if (!playedOut || playedOut.asked !== localMoves) return;
  const to = endAt(np, at.trackIndex, at.position);
  if (to && advanceOf(playedOut.to, to) !== 0) playedOut = { ...playedOut, to, asked: null };
}

/** Is `end` where the engine played `np` to its end (`playedOut`), not moved back since? Every
 * save there says finished, not the end's own alone, whatever the place reads (a last file of
 * unknown length has no end to compare it with, `queueEndsBook`) and whatever the engine's
 * state: a download swapped in there makes it `ready`. */
function atPlayedEnd(np: NowPlaying, end: SpanEnd | null): boolean {
  return (
    !!end &&
    playedOut?.key === contentKeyOf(np) &&
    playedOut.to.file === end.file &&
    advanceOf(playedOut.to, end) >= -CAPTURED_PLACE_S
  );
}

/** How close (ms) two saves are to be one burst (`stampOfFinish`). */
const FINISH_BURST_MS = 100;

/** The stamp of a finished save of the book `key` made at `now`: later than that of the save
 * just before it. The web tells the last file's pause and its end in one task, and a server
 * keeps the first of two saves of one stamp, so the pause's (unfinished, in a file of unknown
 * length) would stand. */
function stampOfFinish(key: string, now: string): string {
  if (lastCapture?.key !== key || lastCapture.resumed) return now;
  const after = Date.parse(lastCapture.updated_at) + 1;
  const ahead = after - Date.parse(now);
  // A stamp further ahead is no save just before: another device's, saved again here
  // (`stampOfPausedPlace`), or one from before the clock was set back.
  return ahead > 0 && ahead <= FINISH_BURST_MS ? new Date(after).toISOString() : now;
}

/** How far (s) a place may be from the last capture's and still be its place: `samePlace`'s
 * second in progress-sync (not imported: the tests mock that module whole). */
const CAPTURED_PLACE_S = 1;

/** The stamp of the legacy capture that took the book `key`'s place `position`, when it was
 * the last one (`lastCapture`). */
function stampOfPausedPlace(key: string, position: number): string | undefined {
  const last = lastCapture;
  return last?.key === key && Math.abs(last.position - position) <= CAPTURED_PLACE_S
    ? last.updated_at
    : undefined;
}

/** The stopping book `key`'s place, saved once for the stops of it that overlap: a second
 * stop while the first still saves waits for that save rather than sending its own (a tab
 * told a connection is going stops, and is told it is gone while that stop still saves).
 * Only the save is shared: each stop then goes on to its own teardown (the lists read
 * again, the engine reset), which is safe twice. Not across a start (`switchBook`): the same
 * book started again while the first stop still saves is heard further on, and its stop
 * saves that place. */
function saveForStop(key: string | null): Promise<unknown> {
  if (pendingStopSave?.key === key) return pendingStopSave.saved;
  const entry = { key, saved: persist({ leaving: true }) };
  pendingStopSave = entry;
  const done = () => {
    if (pendingStopSave === entry) pendingStopSave = null;
  };
  entry.saved.then(done, done);
  return entry.saved;
}

/** Save the loaded book's place now: the listener answered Stay to a place its server held
 * a save back for. That is their choice of this device's place, so the session's guard is
 * lifted, not asked again: the other device may have saved since the offer was made (it is
 * still playing), and its new row, not the one answered, would hold this save and every
 * later one with no further offer. */
export function saveLoadedPlace(): void {
  placeGuard = null;
  void persist();
}

/** The loaded book `bookKey`'s place was checked against its server after all: a late answer
 * for a start that could not wait for it (`onLatePlace`) that holds nothing further on, or
 * that the book moved to. Its saves go unguarded from here, as a checked resume's do, with
 * no read of the server's row before the first of them. */
export function placeChecked(bookKey: string): void {
  if (placeGuard?.key === bookKey) placeGuard = null;
}

/** Another device's newer place in the loaded book `bookKey` is past what its partial download
 * holds: its saves are guarded from here, as an unchecked start's are, or the next PUT from
 * inside the download would move that place back (fe#750). */
export function guardPlace(bookKey: string): void {
  placeGuard = guardFor(bookKey);
}

/** Nudge the Home/Browse "continue listening" + "finished" lists to re-read from
 * the server after playback halts. The live in-card position covers the actively-
 * playing book while it plays; this refreshes the other cards (finished state,
 * other-device progress) once it stops, without invalidating on every periodic save. */
function invalidateProgressLists() {
  // The playing book's connection scopes the invalidation (stop() invalidates
  // before it nulls nowPlaying, so the id is still in hand at every call site).
  const np = usePlayer.getState().nowPlaying;
  if (!np) return;
  void queryClient.invalidateQueries({ queryKey: qk.allProgress(np.connectionId) });
  // ...and this book's own progress entry: a book screen mounted alongside the player
  // (tablet/desktop, where the docked player bar plays under the page) reads
  // `useBookProgress` for its position/finished gating, which would otherwise stay stale
  // for as long as the screen stays mounted.
  void queryClient.invalidateQueries({
    queryKey: qk.progress(np.connectionId, np.libraryId, np.path),
  });
}

/** Download the book the user just started listening to, if they've opted in. Because the
 * player hot-swaps to the local copy the moment a download finishes
 * (`switchCurrentBookSource`), downloading on start covers a whole series - the next book
 * downloads as soon as "Play next" starts it. Honours the `autoDownloadNext` preference
 * and the network policy (`canAutoDownload`), a podcast episode only with
 * `autoDownloadEpisodes` on too (fe#166, D4b: off by default; one not on its server yet
 * waits there first, `episode-ready.ts`), and skips a book already downloaded or
 * queued/downloading (only an errored entry may be retried, matching the downloads store's
 * own guard). It asks as `auto`, so the downloads store applies the automatic rules (a
 * book the listener cancelled or removed this session, or one that would eat into the
 * reserve, is skipped); the default `listener` origin would lift that declined mark, as
 * if the listener had asked. Best-effort and fully guarded: any failure is swallowed and
 * it never touches playback. */
async function maybeAutoDownloadCurrent(
  connectionId: string,
  libraryId: number,
  book: Book,
  chapterData?: ChaptersResponse,
): Promise<void> {
  try {
    // An episode only when the listener asked for episodes too (fe#166, D4b).
    if (book.episode && !useSettings.getState().autoDownloadEpisodes) return;
    const mode = useSettings.getState().autoDownloadNext;
    if (mode === 'never') return;
    // Already downloaded/queued/downloading? Nothing to do (only re-attempt an errored one),
    // but a next book still waiting its turn moves up now it is started (`queueBook`).
    const existing =
      useDownloads.getState().entries[downloadKey(connectionId, libraryId, book.rel_path)];
    const waitsAhead = existing?.status === 'queued' && existing.origin === 'keep-ahead';
    if (existing && existing.status !== 'error' && !waitsAhead) return;
    if (!(await canAutoDownload(mode))) return;
    // download() no-ops when the engine can't store offline (web without a controlling
    // service worker, etc.), so no extra support guard is needed here.
    useDownloads.getState().download(connectionId, libraryId, book, chapterData, 'auto');
  } catch (err) {
    console.warn('[auto-download] failed to download the current book', err);
  }
}

/** What this device knows of `path`'s progress without the network (an explicit start
 * must not wait on it): the place the app has cached (the book page reads it: the server's
 * row, or this device's own newer record with that row beside it, `bookPlace`), the
 * server's row of it (`row`; a cache that holds only this device's record, read offline,
 * hands that record, whose version is 0), and the newer of the cached place and the local
 * mirror of the last save. */
async function knownProgress(
  connectionId: string,
  libraryId: number,
  path: string,
): Promise<{
  row: Progress | null;
  newest: Pick<Progress, 'playback_speed' | 'finished'> | null;
}> {
  const cached =
    queryClient.getQueryData<PlacedProgress | null>(qk.progress(connectionId, libraryId, path)) ??
    null;
  const mirror = await readMirror(connectionId, libraryId, path).catch(() => null);
  // By one clock (`mirrorIsNewest`): the cached place may be the server's row, stamped by
  // its server's clock, and the mirror's record a capture of this device's.
  const newest =
    cached && mirror
      ? (await mirrorIsNewest(mirror, cached).catch(() => false))
        ? mirror
        : cached
      : (cached ?? mirror);
  return { row: cached && (cached.server ?? cached), newest };
}

/** The place in `queue` the app last had from the server for a book whose place can't be looked
 * up now: its own cached row, else the progress list's. None for a finished book (it starts
 * again) or one with no row. This device's own record is not asked: with one, the lookup does
 * not fail. */
function lastKnownPlace(
  { connectionId, libraryId, path }: BookRef,
  queue: BookQueue,
): QueuePlace | undefined {
  const row: PlacedProgress | null | undefined =
    queryClient.getQueryData<PlacedProgress | null>(qk.progress(connectionId, libraryId, path)) ??
    queryClient
      .getQueryData<Progress[]>(qk.allProgress(connectionId))
      ?.find((p) => p.library_id === libraryId && p.path === path);
  if (!row || row.finished || !(row.position > 0)) return undefined;
  const { index, positionInTrack } = locateBookPlace(queue, libraryId, row.position, row.file);
  return { trackIndex: index, position: positionInTrack };
}

/**
 * How long after the last periodic save the next is due: 15 s while the app is in front
 * AND the playing file streams from the server (the radio is up for the stream anyway),
 * 60 s otherwise: the app away (`isAway`: a locked phone, another app in front, a hidden
 * tab), or the file one this device holds (a download's, `PlaybackTrack.local`; owner
 * decision D5: in front too), where every save would wake the radio for itself. A Cast
 * receiver streams whatever the phone holds. Read at each check of the loop, so a change
 * mid-play (the hot-swap onto a download, a file of another kind, the app leaving or
 * coming back) sets the pace from the last save on, with none dropped and none doubled.
 *
 * This is the pace of what uses the NETWORK only: Sync v2's span cut and its send, and on
 * a server without `listening_sync` the legacy PUT. This device's own record of the place
 * (the mirror) is written every 15 s whatever this says (`placeLoop`), and the open span is
 * stored every 5 s (`OPEN_SPAN_KEEP_MS`): neither is a request, so slowing them would save
 * no radio and only leave a kill further behind. And only the periodic save slows: a
 * pause, a move, a stop, the end, a give-way and the app leaving the front still save at
 * once. So what waits up to a minute is what OTHER devices and the server see; after a
 * kill this device resumes from its own record, at most 15 s of playing behind (5 s once
 * the span the kill left open is recovered: `recoverOpenSpan` brings the mirror up to it).
 */
function saveIntervalMs(): number {
  if (isAway()) return QUIET_SAVE_INTERVAL_MS;
  const { nowPlaying: np, snapshot } = usePlayer.getState();
  const local = np?.queue.tracks[snapshot.trackIndex]?.local === true;
  return local && !service?.isCasting?.() ? QUIET_SAVE_INTERVAL_MS : SAVE_INTERVAL_MS;
}

/** The periodic save (what of it uses the network), and with it the Sync v2 span cut, at
 * `saveIntervalMs`'s pace. An `engineTicker`, so the engine's events keep it going where
 * Android has paused the interval (screen off, app in the background). `playBook` stops it
 * before a book switch, so a late event of the old book never saves under the new one.
 * A save writes this device's own record too, so `placeLoop`'s next is due 15 s from it. */
const saveLoop = engineTicker(
  () => {
    void persist();
    tickListeningSpan();
    rebase(placeLoop);
  },
  SAVE_INTERVAL_MS,
  saveIntervalMs,
);
/** This device's own record of the place (the mirror, `persist`'s `local`), every 15 s
 * while the book plays, whatever the save's pace: it is a storage write, not a request, and
 * it is what a start with no server to ask resumes from (a downloaded book, offline, after
 * a kill). At the save's 60 s pace that place was up to a minute of playing behind, and at
 * more than 1x a resume from it could end over 60 book seconds behind the span the kill
 * left open: the server's `resume_behind` backstop (CROSS-REPO section 25). While the save
 * itself runs every 15 s this never writes: each save re-bases it, and a save due at the
 * moment this is goes in its place (`check`). This loop's interval starts again at each
 * save and the save's own never does, so once an engine event has run a save this one's
 * comes due a moment before the check that would run the next, and both would write the
 * record for one tick.
 * Not on the 5 s keeper: the mirror is ONE document holding every book's record, read and
 * written whole (synchronously on the web's `localStorage`), where the open span is a few
 * hundred bytes; 15 s is the pace it was always written at. */
const placeLoop = engineTicker(() => {
  if (!saveLoop.check()) void persist({ local: true });
}, SAVE_INTERVAL_MS);
/** How often the open span is written to storage while playing, online or offline: a
 * kill (a force-stop, the OS ending the app) loses at most this much listening, since
 * `recoverOpenSpan` closes what was stored at the next launch. Without it an online span
 * lived only in memory between two cuts (W2 F1), which are now up to a minute apart
 * (`saveIntervalMs`). */
const OPEN_SPAN_KEEP_MS = 5_000;
const spanKeeper = engineTicker(() => keepOpenSpan(), OPEN_SPAN_KEEP_MS);
/** Started as playing starts: the first save comes one period after that. Never re-based
 * while it runs (`start()` leaves a running one alone): `loading` does not stop the loop, so
 * a play back from a buffer, or the web's next file, would otherwise put the save off by a
 * whole period each time, and a book that buffers (or changes file) more often than the
 * period, a minute at the slower pace, would never save. */
function startSaveLoop() {
  // In this order: on an engine event each runs in the order it was started, so a save
  // that is due goes before `placeLoop`, which it re-bases (`placeLoop` gives way to a due
  // save by itself too, where its own interval is the first to come).
  saveLoop.start();
  placeLoop.start();
  spanKeeper.start();
}
function stopSaveLoop() {
  saveLoop.stop();
  placeLoop.stop();
  spanKeeper.stop();
}
/** A running loop's next run is due a whole period from now (its work was just done). */
function rebase(loop: ReturnType<typeof engineTicker>) {
  if (!loop.running()) return;
  loop.stop();
  loop.start();
}

/**
 * The app left the front (`away`) or came back, while a book plays. Leaving, the place is
 * saved now and the loop re-based: the pace is 60 s from here, and the save the 15 s pace
 * owed must not wait for it (Sync v2's span is cut at the same moment, by
 * `listening-sync.ts` and on the web by `flushHistoryOnHide`). Coming back, a save the
 * 15 s pace already owes goes now rather than on the next engine event.
 */
function onAwayChange(away: boolean) {
  if (!saveLoop.running()) return;
  if (!away) {
    saveLoop.check();
    return;
  }
  void persist();
  rebase(saveLoop);
  rebase(placeLoop);
}
onAppStateEdge(isAway, onAwayChange);

/** Capture the current position then stop the periodic save loop - shared by the
 * engine's terminal states (pause/end/error) and the stall watchdog. Refreshes the
 * progress lists on both outcomes so a queued-offline save still re-reads server state. */
function haltAndPersist() {
  void persist().then(invalidateProgressLists, invalidateProgressLists);
  stopSaveLoop();
  void flushTimeSaved(); // Smart Speed's counts are saved when playback halts, too
}

// --- Listening spans (Sync v2, `listening_sync`; see `listening-outbox.ts`) ---------------
//
// On a server with `listening_sync` the place reaches it as listening events: a span of
// playing, from where it began to where it ended (whole-book seconds AND each end's file and
// seconds into it, fe#188), with why it began (`start`) and the version this device had
// acknowledged (`base_version`). A span OPENS when the engine starts playing; it is CUT (closed
// into an event, a new one opening at once with `continue`) on each tick of the save loop
// (`saveIntervalMs`) while the server is reachable, a speed change, the server coming back, the
// app going to the background and the web page hiding; it is CLOSED on a pause (any settling
// out of `playing`), a move (the new place opens the next span with the move's reason), a stop,
// a book switch and the end. Offline, a tick leaves the span open (cut only after an hour,
// `MAX_SPAN_MS`), so a day offline is a handful of events. Online or offline, the open span is
// stored every 5 s (`OPEN_SPAN_KEEP_MS`), so a kill loses at most that, and a move's span as it
// opens, so a kill never loses the move. The persist guards
// above (the load, the hot-swap, an adoption's reload, the resume floor) keep a suspicious
// place out of a span too: a span then ends where it was last seen.

/** The longest a span stays open (wall clock) before it is cut, online or offline: well
 * under the server's 24 h bound on one span. */
const MAX_SPAN_MS = 60 * 60_000;

/** The span being played, else null. */
let span: OpenSpan | null = null;
// After a rewind, the engine can still report the old, higher file position: when the rewind
// was made, the place it went to, its speed and the Smart Speed seconds this book skipped
// since then. Measured from the rewind itself, never from a later end: that end's report can
// come late (a busy JS thread), and counted from its arrival the play since fell short by the
// delay at the speed, refusing real listening. The guard ends at the first keep that takes a
// forward end (`keepOpenSpan`): the engine plays on from the rewind, and a rewind told late
// (its anchor behind the play) would otherwise refuse every end after it; so would a cut or
// a close the next file of one with no known length, which reads as backward (a keep refuses
// any backward end). Else it ends `ASK_SETTLE_MAX_MS` after the rewind (`rewindGuard`), by
// when a report from before it is in. A report from before a move (the store's seek or the
// listener's from outside the app), or a move it quickly followed, is kept off the snapshot
// (`staleSinceSeek`), so no span sees it once the guard has ended.
let rewindSample: { at: number; to: SpanEnd; speed: number; silence: number } | null = null;
/** The base the engine's Smart Speed total is counted from (`silenceDelta`). */
let silenceBase: number | null = null;
let lastPlaceAt = 0;
/** The loaded book whose play a buffer interrupted (its span closed, the store's state
 * `loading` since): the engine tells a remote move before its place (fe#211), so the
 * snapshot still shows where the play was when the move comes (`onRemoteMove`): an iOS
 * lock-screen seek in the file lands only once the stream has it, and the play can buffer
 * first. */
let bufferedPlay: NowPlaying | null = null;
/** Why the next span begins: a book started or resumed (`resume`), a move (`jump`,
 * `moved_back`), starting again (`restart`), a Stay while playing (`stay`). Back to `resume`
 * once a span takes it. */
let nextStart: ListeningStart = 'resume';
/** Where the last span closed ended, and its book (`contentKey`): the next span of that book
 * opens as a `jump` when play went on from there past a file of unknown length
 * (`openListeningSpan`). */
let lastSpanEnd: { key: string; to: SpanEnd } | null = null;
/** A finished book started again owes an `unfinish` before its first span. */
let unfinishDue = false;
/** The book (`contentKey`) whose `finish` was sent: the natural end and the end credits'
 * "mark finished" send one between them. Cleared when the book plays again. */
let finishSent: string | null = null;

type ContentRef = { connectionId: string; libraryId: number; path: string };
const sameBook = (a: ContentRef, b: ContentRef) => contentKeyOf(a) === contentKeyOf(b);
/** `contentKey` of a book the engine names, its connection id resolved (an old id the Android
 * service or a car snapshot still holds, `resolveConnectionId`). */
const resolvedKeyOf = (b: ContentRef) =>
  contentKey(resolveConnectionId(b.connectionId), b.libraryId, b.path);

/** A place in the loaded book as a span end, or null when it is not one: an engine that
 * reports NaN (a stream with no length yet) never puts one in a span or an event. */
function endAt(np: NowPlaying, trackIndex: number, positionInTrack: number): SpanEnd | null {
  const pos = toBookPosition(np.queue.offsets, trackIndex, positionInTrack);
  if (!Number.isFinite(pos)) return null;
  const file = fileOf(np, trackIndex);
  return {
    pos: Math.max(0, pos),
    ...(file ? { file, filePos: Math.max(0, positionInTrack) } : {}),
  };
}

/** Where the engine is in the loaded book, or null while that place can't be trusted (the
 * persist guards: a load, the hot-swap, an adoption's reload, a slip below the floor). */
function engineEnd(): SpanEnd | null {
  const { nowPlaying: np, snapshot, loadingBook } = usePlayer.getState();
  if (!np || loadingBook || heldBySwap(np, snapshot.trackIndex)) return null;
  if (quietAdopted === contentKeyOf(np)) return null;
  const { end, trackIndex } = placeNow(np, snapshot);
  if (!end || floorGap(np, { position: end.pos, trackIndex }) > SLIP_TOLERANCE) return null;
  return end;
}

/** The acknowledged version for a book (0 when none: the server then keeps the further
 * place of the two rather than moving a place this device never saw). */
async function baseVersionOf(ref: ContentRef) {
  const mirror = await readMirror(ref.connectionId, ref.libraryId, ref.path).catch(() => null);
  return mirror?.ack_version ?? 0;
}

/** A span of the loaded book from `at`, begun `now` (ISO) for `start`. */
function spanAt(
  np: NowPlaying,
  at: SpanEnd,
  start: ListeningStart,
  now: string,
  baseVersion = 0,
): OpenSpan {
  return {
    connectionId: np.connectionId,
    libraryId: np.libraryId,
    path: np.path,
    from: at,
    to: at,
    // The audio's length, not the timeline's: the server checks it against the indexed book.
    duration: bookAudioOf(np.queue),
    speed: usePlayer.getState().rate,
    startedAt: now,
    endedAt: now,
    start,
    baseVersion,
    // Its event's id, chosen now: a span closed twice is one event (`OpenSpan.id`).
    id: newEventId(),
  };
}

/** Store the loaded book's open span as it is now (`storeOpenSpan`), with whether the book's
 * end can be told from where it ends (`OpenSpan.endUnknown`): the recovery has no queue to
 * read it from. */
function storeSpan(open: OpenSpan): Promise<OpenSpan | null> {
  const np = usePlayer.getState().nowPlaying;
  const unknown =
    !!np && sameBook(open, np) && !bookEndReachable(np.queue, inPlayOrder(np, open.to).trackIndex);
  return storeOpenSpan({ ...open, ...(unknown ? { endUnknown: true as const } : {}) });
}

/** Open a span at `at` (else where the engine is) when the loaded book's server takes
 * listening events and none is open. `after`: the span of this tab's play it goes on from (a
 * cut, a move, a Stay while playing), whose base it opens on (`seenBase`). */
function openListeningSpan(
  at?: SpanEnd,
  { continuingRewind = false, after }: { continuingRewind?: boolean; after?: OpenSpan | null } = {},
) {
  const np = usePlayer.getState().nowPlaying;
  if (!np || !usesListeningSync(np.connectionId)) return;
  // Not from a place on its way to another tab's (`catchUpPlaying` opens it there), nor while
  // the engine plays another book (`otherBookReported`).
  if (catchingUp || movingToTabPlace(np) || engineHoldsAnother()) return;
  if (span) {
    if (sameBook(span, np)) return;
    closeListeningSpan();
  }
  const here = at ?? engineEnd();
  if (!here) return;
  const now = new Date().toISOString();
  // Play went on from the book's last span past a file of unknown length (`playsOnBehind`):
  // as a `resume` or `continue` the server's backstop (`resume_behind`) refuses it and the
  // spans after it. In play order it is forward: a `jump`.
  const last = lastSpanEnd && lastSpanEnd.key === contentKeyOf(np) ? lastSpanEnd.to : null;
  const start =
    (nextStart === 'resume' || nextStart === 'continue') && last && playsOnBehind(np, last, here)
      ? 'jump'
      : nextStart;
  nextStart = 'resume';
  // Going on from this tab's own span of the book: on its base here, not a read of the
  // mirror, which may hold another tab's acknowledgement (fe#689).
  const carried = after && sameBook(after, np) ? seenBase(after) : undefined;
  const opened = spanAt(np, here, start, now, carried);
  span = opened;
  // A carried 0 is none in memory: its keeps go on it (`readBase`), not on a read.
  if (carried === 0) noteOpeningBase(opened, carried);
  // A rewind's span counts from now and here. One a cut continues counts on from the rewind
  // (`rewindSample`).
  if (!continuingRewind) {
    rewindSample =
      start === 'moved_back' ? { at: Date.now(), to: here, speed: opened.speed, silence: 0 } : null;
  }
  // A move's span (a seek, a Stay, starting again) is stored now, not at the next keep
  // (`OPEN_SPAN_KEEP_MS`): a kill in between would lose the move itself (fe#321). Behind the
  // close of the span before it (`spanOps` keeps the order), so the stored one is this.
  if (spanSaysSomething(opened)) void storeSpan(opened);
  if (finishSent === contentKeyOf(np)) finishSent = null;
  if (carried === undefined) {
    void baseVersionOf(np).then((base) => {
      opened.baseVersion = base;
      // None there: its keeps go on that, not on a later read (`noteOpeningBase`).
      if (span === opened) noteOpeningBase(opened, base);
    });
  }
  // A finished book started again: unfinished first, then the span from 0. In turn
  // (`appendInTurn`), behind a finish still waiting its own (a Mark as finished, then Play at
  // once): overtaking it, the unfinish went first and the book ended finished.
  if (unfinishDue) {
    unfinishDue = false;
    const unfinish = finishEvent('unfinish', np, now);
    void appendInTurn(np.connectionId, [unfinish], () => baseVersionOf(np))
      .catch(() => undefined)
      .then(() => flushOutbox(np.connectionId));
  }
}

/** A stale report from before a seek can still be in flight. Keep file and seconds
 * together: an implausible report leaves the last heard place intact. */
function sampledSpanEnd(open: OpenSpan, here: SpanEnd | null, forwardOnly = false): SpanEnd {
  if (!here) return open.to;
  const guard = rewindGuard();
  if (advanceOf(open.to, here) < 0 && (forwardOnly || guard)) return open.to;
  if (!guard) return here;
  // No further from the rewind's place than the time since it plays, at the faster of its
  // speed and the span's, plus the silence skipped.
  const reach = playReach(lastPlaceAt - guard.at, Math.max(open.speed, guard.speed), guard.silence);
  return advanceOf(guard.to, here) <= reach ? here : open.to;
}

/** How far on play can be `ms` after an anchor: the time at `speed`, plus the Smart Speed
 * seconds skipped and the position tolerance. */
function playReach(ms: number, speed: number, silence: number): number {
  return (Math.max(0, ms) / 1000) * speed + silence + SAME_PLACE_S;
}

/** Seconds from `from` to `here`: in the file when both name the same one (a hot-swap can
 * give the same file a different whole-book offset), else on the whole-book timeline. */
function advanceOf(from: SpanEnd, here: SpanEnd): number {
  return here.file &&
    here.file === from.file &&
    here.filePos !== undefined &&
    from.filePos !== undefined
    ? here.filePos - from.filePos
    : here.pos - from.pos;
}

/** The rewind's guard while a report from before the rewind can still come (`rewindSample`). */
function rewindGuard() {
  return rewindSample && Date.now() - rewindSample.at < ASK_SETTLE_MAX_MS ? rewindSample : null;
}

/**
 * Close the open span at `at` (else where the engine is, else where it was last seen) into
 * the outbox, then send. Returns the closed span (null when none was open).
 */
function closeListeningSpan(opts: { at?: SpanEnd; endedAt?: number } = {}): OpenSpan | null {
  const closing = takeSpan(opts.at, opts.endedAt);
  if (!closing) return null;
  const cid = closing.connectionId;
  // Waiting its turn from here (`closeSpan`): what is appended after it (`appendInTurn`: a
  // finish, a paused move) goes after it.
  void closeSpan(closing)
    .catch(() => undefined)
    // An event behind it (a finish, a paused move) sends both, in one batch, once it is in.
    .finally(() => {
      if (!waitingInTurn(cid)) void flushOutbox(cid);
    });
  return closing;
}

/** Take the open span (none open from here), ended now at `at`, else where the engine is,
 * else where it was last seen. `endedAt` (ms): the time it ends when that is before now
 * (another tab began playing then: `giveWayTo`). */
function takeSpan(at?: SpanEnd, endedAt?: number): OpenSpan | null {
  const closing = span;
  span = null;
  if (!closing) {
    // A Stay still waiting for its span (`standByPlace`, playing with none open) does not
    // outlive the play: one that ends first leaves the next a `jump` (`carriedStart`).
    nextStart = carriedStart(nextStart);
    return null;
  }
  const np = usePlayer.getState().nowPlaying;
  const loaded = np !== null && sameBook(closing, np);
  closing.to = sampledSpanEnd(closing, at ?? (loaded ? engineEnd() : null));
  lastSpanEnd = { key: contentKeyOf(closing), to: closing.to };
  const now = Date.now();
  const ended = endedAt !== undefined && Number.isFinite(endedAt) ? Math.min(now, endedAt) : now;
  // Never before it began (a span cut since the other tab's claim was made).
  closing.endedAt = new Date(Math.max(ended, Date.parse(closing.startedAt) || 0)).toISOString();
  // Like a paused move: the loaded book's next play begins with the same reason.
  if (carriesMove(closing)) nextStart = carriedStart(closing.start);
  return closing;
}

/** Whether a span closing is a bare move of the loaded book (`spanIsBareMove`), whose
 * reason the book's next span takes too. Another book's move is not carried to this one. */
function carriesMove(closing: OpenSpan): boolean {
  const np = usePlayer.getState().nowPlaying;
  return np !== null && sameBook(closing, np) && spanIsBareMove(closing);
}

/** The reason a bare move sent already gives the book's next play: its own, but a Stay's as
 * a `jump`. That play may come hours later, and the server measures a Stay's slack from its
 * span's end (`staysWin`): a second `stay` then would beat what another device chose since
 * the first one (Jump on its offer, then listening on). */
function carriedStart(start: ListeningStart): ListeningStart {
  return start === 'stay' ? 'jump' : start;
}

/** Cut the span (close it, a span opening where it ended, for `start`) while playing. */
function cutListeningSpan(start: ListeningStart = 'continue') {
  // None open: nothing to cut, and a Stay waiting for its span goes on waiting (`takeSpan`).
  if (!span) return;
  const closed = closeListeningSpan();
  if (!closed || !isPlayingState(usePlayer.getState().snapshot.state)) return;
  // A bare move's reason is already there (`takeSpan`); a reason asked for (Stay) still wins.
  if (start !== 'continue' || !carriesMove(closed)) nextStart = start;
  openListeningSpan(closed.to, { continuingRewind: rewindGuard() !== null, after: closed });
}

/** The save loop's tick (`saveIntervalMs`): cut while the server is reachable (live
 * sessions), else keep the span.
 * Playing with none open, one opens here or at the 5 s keep, whichever comes first
 * (`openMissingSpan`): the play's own could not (its place was held by a load, the hot-swap
 * or an adoption's reload), or the server took listening events only since (its `/server`
 * read while the book played; the history the PUT path began goes by `POST /history` up to
 * here). */
function tickListeningSpan() {
  // Cutting now would replace the last trusted keep with a span at the held place.
  if (savesHeld()) return;
  if (seekOf(usePlayer.getState().nowPlaying)?.landedAt === null) return;
  if (!span) {
    openMissingSpan();
    return;
  }
  // Online, every tick cuts (live sessions). Offline, a span is cut once it has run an
  // hour of wall clock, so a day of nonstop playing never becomes one span past the
  // server's 24 h bound (refused `invalid`): a handful of events a day, each a whole hour.
  if (isReachable(span.connectionId) || Date.now() - Date.parse(span.startedAt) >= MAX_SPAN_MS) {
    cutListeningSpan();
  }
  // Offline the span stays open: `spanKeeper` stores it.
}

/** Playing with no span open: open one where the engine is (see `tickListeningSpan`). Not
 * for a play on its way to a pause (the intent dropped, the engine yet to report it): a tab
 * that gave way has ended its span where the other tab's begins, and one opened in that
 * moment would cover the other tab's listening. */
function openMissingSpan() {
  if (!wantsPlayback || engineHoldsAnother()) return;
  const np = usePlayer.getState().nowPlaying;
  if (!np || !usesListeningSync(np.connectionId)) return;
  if (!isPlayingState(usePlayer.getState().snapshot.state)) return;
  if (historyStart && !historyStart.sync) {
    endHistory();
    beginHistory();
  }
  openListeningSpan();
}

/** Bring the open span up to where the engine is now and store it (`OPEN_SPAN_KEEP_MS`), so
 * a kill loses only what played since. With none open while the book plays, one opens here
 * too: what plays before a span opens is in no listening event, and the save loop's tick
 * may be a minute away (`saveIntervalMs`). */
function keepOpenSpan() {
  // Recovery dates the place by the keep. While a reconcile holds saves, keep the
  // last trusted place and time for a launch that resumes before that check answers.
  if (savesHeld()) return;
  const kept = span;
  if (!kept) {
    openMissingSpan();
    return;
  }
  const np = usePlayer.getState().nowPlaying;
  if (!np || !sameBook(kept, np)) return;
  const was = kept.to;
  kept.to = sampledSpanEnd(kept, engineEnd(), true);
  // A forward end taken: the engine plays on from the rewind, whose guard ends here
  // (`rewindSample`).
  if (rewindSample && advanceOf(was, kept.to) > 0) rewindSample = null;
  kept.endedAt = new Date().toISOString();
  void storeSpan(kept).then((stored) => {
    // Another tab took its last copy (and sent it): it plays on under the new id it was
    // stored with, so what played since is an event of its own.
    if (stored && span === kept) {
      Object.assign(kept, {
        id: stored.id,
        from: stored.from,
        startedAt: stored.startedAt,
        start: stored.start,
      });
    }
  });
}

/** A listener's seek or a Retry reload can report its old place (or a transient zero)
 * before the target reaches the snapshot. Its target is this book's place meanwhile. */
let pendingSeek: EngineAsk | null = null;
/** An older seek can still publish its target while a newer one settles. */
const seekCalls = new Set<EngineAsk>();
let seekReported = false;

/** `np`'s seek still on its way, if any. */
const seekOf = (np: NowPlaying | null): EngineAsk | null =>
  pendingSeek?.np === np ? pendingSeek : null;

/** A place a move left: the snapshot's file and seconds when it was made (`at`), and the
 * Smart Speed seconds skipped since. */
type LeftPlace = { trackIndex: number; position: number; at: number; silence: number };

/** The last move, the store's seek (`ask`) or the listener's from outside the app (the lock
 * screen, a headset, the car, the Cast receiver: `onRemoteMove`, no ask), with its target
 * (`to`) and the places the moves made within `ASK_SETTLE_MAX_MS` of it left (`from`, the
 * oldest first, this one's last; a seek still out when one was made left its target too). Once
 * the move settles a report from before it, or from before a move it quickly followed, can
 * still come (a busy JS thread), up to `ASK_SETTLE_MAX_MS` after that move, as `observeSeek`
 * allows for while a seek is out: its place is kept from the snapshot, so no span, keep or save
 * takes it (`staleSinceSeek`). Ends with the seeks (`dropSeeks`; a remote move then records its
 * own, and so does a given-up seek that lands, `landGivenUpSeek`), another ask and a refused
 * call; moves onto the download's queue with the book (`moveAsk`). */
let seekLeft: {
  ask: EngineAsk | null;
  np: NowPlaying;
  to: { trackIndex: number; position: number };
  from: LeftPlace[];
  /** Seconds behind the target a play from a pause can put the engine (its own auto-rewind). */
  rewound: number;
} | null = null;

/** Record a move of `np` to `to` (the store's `ask`, else the listener's), made from `here`
 * (where the snapshot shows the engine) and from the target of a seek of the store's still out
 * (`going`: the engine may have landed there, its report of it not in yet), keeping the places
 * the moves before it left (`prior`) while a report from before them can still come. */
function noteMoveLeft(
  np: NowPlaying,
  to: { trackIndex: number; position: number },
  ask: EngineAsk | null,
  prior = seekLeft,
  here: { trackIndex: number; position: number } = usePlayer.getState().snapshot,
  going: EngineAsk | null = seekOf(np),
) {
  const now = Date.now();
  const before = prior?.np === np ? prior.from.filter((p) => now - p.at < ASK_SETTLE_MAX_MS) : [];
  const leftPlace = (p: { trackIndex: number; position: number }): LeftPlace => ({
    trackIndex: p.trackIndex,
    position: p.position,
    at: now,
    silence: 0,
  });
  seekLeft = {
    ask,
    np,
    to,
    from: [...before, ...(going ? [leftPlace(going)] : []), leftPlace(here)],
    rewound: 0,
  };
}

/** No seek is on its way any more (the engine went elsewhere, or another book is loaded). */
function dropSeeks() {
  pendingSeek = null;
  seekReported = false;
  seekCalls.clear();
  seekLeft = null;
}

/** Is `report` the engine's place from before the last move, or a move it quickly followed,
 * come after the move settled (`seekLeft`)? In a file a move left, no further on from where it
 * left than play since explains, not play on from the place the snapshot shows (`prev`), and
 * not a place that play from the last move's target explains (behind it beyond a play's
 * auto-rewind, or further on than the time since that move plays at the speed, with the
 * silence skipped). */
function staleSinceSeek(
  np: NowPlaying | null,
  report: PlaybackSnapshot,
  prev: PlaybackSnapshot,
): boolean {
  const left = seekLeft;
  if (!np || !left || left.np !== np) return false;
  // A play from a pause: the engine rewinds itself up to `autoRewindMax` (no remote move says
  // so), which can land behind the target at the place a short move forward left. Noted on
  // the play's own report, whatever its place (iOS tells the play at the place it held, the
  // rewound place after it) and while a seek is still out: the first live report of a play
  // asked (`startingPlayback`, whose pick-up check shows `loading` first) or of one from a stop.
  if (
    isTransportLiveState(report.state) &&
    (startingPlayback || !isTransportLiveState(prev.state))
  ) {
    left.rewound = useSettings.getState().autoRewindMax;
  }
  if (seekOf(np)) return false;
  const now = Date.now();
  const last = left.from[left.from.length - 1];
  const ms = now - last.at;
  if (ms >= ASK_SETTLE_MAX_MS) return false;
  const speed = Math.max(report.rate || 1, usePlayer.getState().rate);
  const fromLeft = left.from.some((p) => {
    if (report.trackIndex !== p.trackIndex || now - p.at >= ASK_SETTLE_MAX_MS) return false;
    const on = report.position - p.position;
    return on >= -SAME_PLACE_S && on <= playReach(now - p.at, speed, p.silence);
  });
  if (!fromLeft) return false;
  // The engine playing on from the place the snapshot took: further than play from the target
  // explains when it ran on into this file from one it measured short, or a speed was lowered
  // since. A report from before the move is that far from the place only when play from the
  // target explains it too.
  const on = report.position - prev.position;
  if (
    report.trackIndex === prev.trackIndex &&
    on >= -SAME_PLACE_S &&
    on <= playReach(now - lastPlaceAt, speed, 0)
  ) {
    return false;
  }
  const target = endAt(np, left.to.trackIndex, left.to.position);
  const here = endAt(np, report.trackIndex, report.position);
  if (!target || !here) return false;
  const advance = advanceOf(target, here);
  return advance < -SAME_PLACE_S - left.rewound || advance > playReach(ms, speed, last.silence);
}

function settleSeek() {
  if (seekReported && seekCalls.size === 0) pendingSeek = null;
}

/** The newest seek whose engine call resolved (`EngineAsk.seq`): an older call still out
 * was superseded by it, and is never this book's place again (`engineTakes`). */
let seekLandedSeq = 0;
/** A seek given up on as never taken (`observeSeek`): its call may still land. */
let givenUpSeek: EngineAsk | null = null;

/** `givenUpSeek`'s call landed after all, with no ask since and its book still loaded: the
 * engine goes to the listener's target, so the book does. Its span moves there from where the
 * engine played on, its floor is lowered to it (else every save of a target far behind the
 * place played on to is refused, `SLIP_TOLERANCE`), and it is the pending seek again until
 * a report shows it. */
function landGivenUpSeek(ask: EngineAsk) {
  if (givenUpSeek !== ask) return;
  givenUpSeek = null;
  const np = usePlayer.getState().nowPlaying;
  if (ask.seq !== askSeq || np !== ask.np || pendingSeek) return;
  moveListeningSpan(endAt(np, ask.trackIndex, ask.position), { from: span?.to ?? null });
  userMoved({ np, trackIndex: ask.trackIndex, position: ask.position });
  // From where the engine played on to (`staleSinceSeek`): the seeks it left were dropped.
  noteMoveLeft(np, { trackIndex: ask.trackIndex, position: ask.position }, ask);
  pendingSeek = ask;
  seekReported = false;
}

/** Observe the current target before this report can close its span or save its place. */
function observeSeek(np: NowPlaying | null, snapshot: PlaybackSnapshot, prev: PlaybackSnapshot) {
  if (!pendingSeek || pendingSeek.np !== np) return;
  const ahead = snapshot.position - pendingSeek.position;
  const now = Date.now();
  const played = (Math.max(0, now - pendingSeek.at) / 1000) * snapshot.rate;
  // A playing engine may first report a tick beyond the target. A stationary old
  // place, or a Retry's transient zero, confirms nothing while the call is out.
  const advanced =
    (isPlayingState(snapshot.state) || isPlayingState(prev.state)) &&
    ahead > 0 &&
    ahead <= played + SAME_PLACE_S;
  const there =
    pendingSeek.trackIndex === snapshot.trackIndex && (Math.abs(ahead) < 0.01 || advanced);
  const changed = prev.trackIndex !== snapshot.trackIndex || prev.position !== snapshot.position;
  // A call can hang even though the engine took it. Once the engine's own fault
  // check saw it play on, the new place is authoritative. With overlapping calls a
  // single report may be an older landing: require progress from a report of the target.
  const playedOn = (there && ahead >= PLAYED_ON) || snapshot.trackIndex > pendingSeek.trackIndex;
  const settleOver =
    changed && isPlayingState(snapshot.state) && now - pendingSeek.at >= ASK_SETTLE_MAX_MS;
  // A call still out past `ASK_SETTLE_MAX_MS` while the engine plays on away from its target
  // was never taken (a Cast receiver that never answers): no report from before it is out any
  // more, so the engine's place is the book's again, or no save or cut would ever run.
  const neverTaken = !there && pendingSeek.landedAt === null;
  if (
    settleOver &&
    (neverTaken ||
      ((seekCalls.size === 1 || seekReported) && askedPlace !== pendingSeek && playedOn))
  ) {
    const givenUp = neverTaken ? pendingSeek : null;
    dropSeeks();
    if (givenUp && np) {
      // The span opened at the target never played there: it ends there, and the engine's
      // place goes on from a jump. The call landing after all is the listener's move then
      // (`landGivenUpSeek`).
      givenUpSeek = givenUp;
      moveListeningSpan(endAt(np, snapshot.trackIndex, snapshot.position), {
        from: span?.to ?? null,
      });
    }
    return;
  }
  seekReported = there && (changed || seekReported);
  settleSeek();
  // Landed this long ago: the seek is over, and so is any older call still out.
  if (pendingSeek?.landedAt != null && now - pendingSeek.landedAt >= ASK_SETTLE_MAX_MS) dropSeeks();
}

function pendingSeekEnd(np: NowPlaying): SpanEnd | null {
  const seeking = seekOf(np);
  return seeking ? endAt(np, seeking.trackIndex, seeking.position) : null;
}

/** The place now: a pending seek's target, else the engine's (`snapshot`), with the file it is
 * in (the floor is compared in play order, `floorGap`). */
function placeNow(
  np: NowPlaying,
  snapshot: PlaybackSnapshot,
): { end: SpanEnd | null; trackIndex: number } {
  const seeking = seekOf(np);
  const seekEnd = seeking ? endAt(np, seeking.trackIndex, seeking.position) : null;
  if (seeking && seekEnd) return { end: seekEnd, trackIndex: seeking.trackIndex };
  return {
    end: endAt(np, snapshot.trackIndex, snapshot.position),
    trackIndex: snapshot.trackIndex,
  };
}

/** Where the loaded book is as `np`, the same book's next queue, takes its place; null when another
 * book is loaded. */
function prevPlaceOf(np: NowPlaying): SpanEnd | null {
  const { nowPlaying, snapshot } = usePlayer.getState();
  return nowPlaying && sameBook(nowPlaying, np) ? placeNow(nowPlaying, snapshot).end : null;
}

/** A span end as a place in `np`'s play order: its whole-book seconds and its file's index
 * (-1 for none, or one the queue lacks: whole-book seconds alone then, `placeBehind`). */
function inPlayOrder(np: NowPlaying, end: SpanEnd): FilePlaceAt {
  const trackIndex =
    end.file === undefined ? -1 : trackIndexById(np.queue, trackIdOf(np.libraryId, end.file));
  return { position: end.pos, trackIndex };
}

/** Is `target` more than a second behind `was` in `np`'s play order (`placeBehind`)? Where
 * files share a start, a move into a later file is forward whatever its whole-book seconds;
 * a place naming no file of the queue compares by whole-book seconds. */
function movesBack(np: NowPlaying, was: SpanEnd, target: SpanEnd): boolean {
  return placeBehind(np.queue.offsets, inPlayOrder(np, target), inPlayOrder(np, was)) > 1;
}

/** Has play gone on from `was` into a later file whose whole-book seconds are behind it? Only
 * past a file of unknown length, which plays on beyond the next file's start (and the book's
 * total): `placeBehind` then reads the later file as ahead whatever its seconds. Never with
 * every length known between the two. */
function playsOnBehind(np: NowPlaying, was: SpanEnd, here: SpanEnd): boolean {
  return (
    here.file !== was.file &&
    here.pos < was.pos &&
    placeBehind(np.queue.offsets, inPlayOrder(np, here), inPlayOrder(np, was)) === -Infinity
  );
}

/**
 * A move of the place (a seek, a chapter, a bookmark, Undo, a lock-screen scrub) to
 * `target`: the span ends where it was (`from`, else the engine's place now, else where it
 * was last seen; `from: null`, the engine has moved already and where it was is not known)
 * and the next one begins at the target with the move's reason. Paused, the move is sent at
 * once as a span of its own that moved nowhere (the place syncs as a PUT did), and the next
 * play begins with the same reason. `was`: where the place was before a move with no span
 * to end, for its reason only (a move back is `moved_back`); never a reason to send nothing.
 */
function moveListeningSpan(
  target: SpanEnd | null,
  opts: { from?: SpanEnd | null; was?: SpanEnd | null } = {},
) {
  const np = usePlayer.getState().nowPlaying;
  if (!np || !usesListeningSync(np.connectionId)) return;
  const before =
    opts.from !== undefined ? (pendingSeekEnd(np) ?? opts.from) : (engineEnd() ?? span?.to ?? null);
  // A move to where the place already is (Previous at the book's start) is none: the span
  // goes on and no event says it.
  if (movesNowhere(before, target)) return;
  const closed = closeListeningSpan(before ? { at: before } : {});
  // A place that is not one (NaN) moves nothing: the span just ends where it was.
  if (!target) return;
  // From where the span ended: a late tick a rewind's span refused is not where this began.
  const was = closed && sameBook(closed, np) ? closed.to : (before ?? opts.was ?? null);
  const reason: ListeningStart = was && movesBack(np, was, target) ? 'moved_back' : 'jump';
  if ((closed || movingToTabPlace(np)) && isPlayingState(usePlayer.getState().snapshot.state)) {
    clearLateTabSeek();
    nextStart = reason;
    openListeningSpan(target, { after: closed });
    return;
  }
  sendStill(np, target, reason, closed?.baseVersion);
}

/** A move made while paused, or a Stay (`start`, to `at`): sent at once as a span of its own
 * that moved nowhere (the place syncs as a PUT did), and the next span begins with the same
 * reason (a Stay's as a `jump`: `carriedStart`). `base`: the base of the span just closed
 * (`closeListeningSpan`), for the copy waiting its turn. */
function sendStill(np: NowPlaying, at: SpanEnd, start: ListeningStart, base?: number) {
  const now = new Date().toISOString();
  // After the span a close just ended (still on its way into the outbox, `closeSpan` waits
  // its turn): the outbox's order is the order a sync sends (`appendInTurn`). The copy
  // waiting meanwhile carries the closed span's base, which the web's `pagehide` sends: on
  // base 0 the server read a `moved_back` or a `stay` as made before every write it holds.
  // With no span closed (paused with none open) the outbox gives that copy the base it
  // reads at the call.
  const event = spanToEvent(spanAt(np, at, start, now, base));
  void appendInTurn(np.connectionId, [event], () => baseVersionOf(np))
    .catch(() => undefined)
    .then(() => flushOutbox(np.connectionId));
  nextStart = carriedStart(start);
}

/**
 * Close `closing` (when any) into the outbox, then put the book's `finish` (at `at`) after
 * it and after any close of its book already on its way (the web reports `paused` before
 * `ended`), then send: the outbox's order is the order a sync sends, so a book's last span
 * always goes before its finish (server#359, `appendInTurn`). Both wait their turn from this
 * call, in the outbox's memory, so the web's `pagehide` carries them, and nothing holds the
 * finish here meanwhile. Resolves once the finish waits in the outbox.
 */
async function finishAfter(closing: OpenSpan | null, ref: ContentRef, at: string): Promise<void> {
  // Its event could not be stored: the finish still goes.
  if (closing) void closeSpan(closing).catch(() => undefined);
  const finish = finishEvent('finish', ref, at, closing?.baseVersion);
  try {
    await appendInTurn(ref.connectionId, [finish], () => baseVersionOf(ref));
  } finally {
    if (closing && closing.connectionId !== ref.connectionId) {
      void flushOutbox(closing.connectionId);
    }
    void flushOutbox(ref.connectionId);
  }
}

/** The book's last span closed, then its `finish` (the natural end, "Mark finished"):
 * once between them, and in that order (`finishAfter`). */
function sendFinish(np: NowPlaying) {
  const key = contentKeyOf(np);
  if (!usesListeningSync(np.connectionId) || finishSent === key) {
    closeListeningSpan();
    return;
  }
  finishSent = key;
  const closing = takeSpan();
  nextStart = 'resume';
  void finishAfter(closing, np, new Date().toISOString()).catch(() => undefined);
}

/**
 * "Mark as finished" outside the player (the book page; `finish-route.ts`, fe#208), on a
 * server that takes listening events: a `finish` event, queued offline like any other.
 * The caller has stopped and unloaded the loaded book first (`leaveFinishedBook`), its span
 * closed ahead of the finish; one loaded again since has its open span closed first all the
 * same, and the player's own end does not send a second finish until the book plays again.
 * The finish waits its turn behind that close from the start (`finishAfter`), before this
 * reads or writes anything. This device's mirror records the book finished at its end, so
 * offline it reads finished and Play starts it again; not once its connection was signed out
 * meanwhile (the record would outlive the purge and stand for the next sign-in).
 */
async function recordFinish(ref: FinishRef): Promise<ProgressSave | undefined> {
  const since = connectionGeneration(ref.connectionId);
  const np = usePlayer.getState().nowPlaying;
  const loaded = !!np && sameBook(np, ref);
  const closing = span && sameBook(span, ref) ? takeSpan() : null;
  // Dated after the span's end (`takeSpan` stamps it), as `sendFinish` does: the server
  // applies a batch in time order, and a finish dated before its book's last span went first.
  const at = new Date().toISOString();
  const queued = finishAfter(closing, ref, at);
  if (loaded) {
    // A play started again while the Mark was on its way. Its span after the finish
    // resumes where the close ended, including a seek's target, before the next tick.
    nextStart = 'resume';
    if (closing && !savesHeld() && !behindOtherTab(np)) openMissingSpan();
    finishSent = contentKeyOf(ref);
  }
  // Awaited below, after the mirror: one that failed meanwhile is not an unhandled rejection.
  void queued.catch(() => undefined);
  // The book page gives no speed: the book's own stays in the mirror (an offline Listen
  // again reads it), never 1x.
  const prior = await readMirror(ref.connectionId, ref.libraryId, ref.path).catch(() => null);
  const speed = ref.playback_speed ?? prior?.playback_speed;
  const id = deviceId || (await getDeviceId());
  if (connectionGeneration(ref.connectionId) === since) {
    await writeFinishedMirror(finishedSave({ ...ref, playback_speed: speed }, id, at)).catch(
      () => undefined,
    );
  }
  try {
    await queued;
  } catch (e) {
    // Never queued, so never sent: this device's record goes back to the one before the
    // finish, as on an Undo of a finish that never left, and the player's end may send one.
    // Left finished, the book loaded again after the failure (`reloadLeftBook`) started
    // over at 0, and its next play sent that restart over the place the server holds.
    if (prior && !prior.finished) await restorePlaceBefore(ref, since);
    // No record before it: the finish's own record goes (only it: one written since stands).
    else if (!prior && connectionGeneration(ref.connectionId) === since) {
      await updateMirror(ref.connectionId, ref.libraryId, ref.path, (now) =>
        now.finished && now.device_id === id && now.updated_at === at ? null : now,
      ).catch(() => undefined);
      invalidateFinishedProgress(queryClient, ref.connectionId, ref.libraryId, ref.path);
    }
    if (finishSent === contentKeyOf(ref)) finishSent = null;
    throw e;
  }
  if (!prior || prior.finished || connectionGeneration(ref.connectionId) !== since) return;
  const { before: _before, ...place } = prior;
  return place;
}

/** The start of the book a Mark as finished stopped and unloaded (`leaveFinishedBook`), once
 * its place is saved: for a finish that then failed (`reloadLeftBook`). */
let leftForFinish: PlayRequest | null = null;

/** A start of a book the listener marked finished while it was on its way
 * (`leaveFinishedBook`): it loads nothing (`playBook`). */
let finishedStart: PlayRequest | null = null;

/**
 * "Mark as finished" outside the player of the loaded book (the book page, fe#258): it stops
 * and unloads, as the book's own end does (`finishBook`). Left loaded, the playing book went
 * on recording listening past its finish (the server ended finished at a later place), any
 * later save of the engine's place stamped after the finish put the book back in progress
 * (the device record after an offline finish was delivered, a PUT over the finish), and its
 * page went on reading "Resume". Its place is saved first, as a stop saves it (resolves once
 * that save is over, so the finish the caller records next comes after it, a PUT included,
 * with the place saved: the one an Undo goes back to, which the page's progress, read before
 * that listening, can be behind), and its span closes there (a finish waits for that close:
 * `finishAfter`). A start of the book still on its way (its place being looked up, its
 * files loading) is called off: it loads nothing, or what it loaded is reset (`playBook`).
 * Nothing for another book.
 */
function leaveFinishedBook(ref: ContentRef & { held?: number }): Promise<number | undefined> {
  const { nowPlaying: np, rate, snapshot, loadingBook } = usePlayer.getState();
  leftForFinish = null;
  const starting = startsInFlight > 0 ? claimedStartFor(ref) : null;
  if (starting) finishedStart = starting;
  if (!np || !sameBook(np, ref)) return Promise.resolve(undefined);
  const request = lastPlayRequestFor(np);
  // The place shown as the book is left, read before anything below changes it: where an
  // Undo goes back to when the save is skipped (`placeLeftUnsaved`). A move to another tab's
  // place still out shows the place it moves to. A load still on its way holds the previous
  // book's snapshot (`loadingBook`): its place is the one the load resumes at (`resumeFloor`),
  // never that snapshot read through this book's queue.
  const late = movingToTabPlace(np) ? lateTabSeek : null;
  const shown = late
    ? late.place.pos
    : (pendingSeekEnd(np)?.pos ??
      (loadingBook
        ? resumeFloor.position
        : endAt(np, snapshot.trackIndex, snapshot.position)?.pos));
  clearPlaybackIntent();
  stopSaveLoop();
  closeListeningSpan();
  endHistory();
  // Reads the book synchronously, before it is unloaded below.
  const saved = persist({ leaving: true }).catch(() => undefined);
  usePlayer.setState({ nowPlaying: null, snapshot: { ...INITIAL_SNAPSHOT, rate } });
  void service?.reset();
  return saved.then(async (position) => {
    leftForFinish = request;
    return position ?? placeLeftUnsaved(np, shown, ref.held);
  });
}

/**
 * Where a Mark as finished left the book `np` when its place was not saved (another tab played
 * since, a move to that tab's place still out, a held or guarded save): the place the finish
 * replaces, the one its Undo goes back to. The further of the place shown as the book was left
 * (`shown`), this device's record of it (the mirror the tabs share, unfinished: the other
 * tab's latest save, which the server has too) and the place the caller read from the server
 * (`held`): an unsaved place is never sent over one the server held, nor is the page's
 * progress, read before that listening, the place when the store knew a further one.
 * Undefined when none is known.
 */
async function placeLeftUnsaved(
  np: NowPlaying,
  shown: number | undefined,
  held: number | undefined,
): Promise<number | undefined> {
  const record = await readMirror(np.connectionId, np.libraryId, np.path).catch(() => null);
  const kept = record && !record.finished ? record.position : undefined;
  const places = [shown, kept, held].filter(
    (p): p is number => p !== undefined && Number.isFinite(p),
  );
  return places.length > 0 ? Math.max(...places) : undefined;
}

/** A start called off as its book was marked finished (`finishedStart`), before it loaded
 * anything: no intent to play, the engine reset (it may still hold the book played before),
 * and nothing loaded. Nothing at all once another start has taken the player since: the
 * engine and the intent to play are that start's (reset, a book it loaded went silent). */
async function callOff(svc: PlaybackService, request: PlayRequest): Promise<void> {
  finishedStart = null;
  if (claimedStart !== request) return;
  leaveLoaded(request);
  clearPlaybackIntent();
  const { rate } = usePlayer.getState();
  usePlayer.setState({ nowPlaying: null, snapshot: { ...INITIAL_SNAPSHOT, rate } });
  await svc.reset();
}

/**
 * The finish a book was left for (`leaveFinishedBook`) failed (a progress edit or a PUT
 * refused, the server away): the book is loaded again, paused at the place it was left at
 * (saved as it was left, so its resume finds it), as it was before the Mark. Resumed, not
 * started at that place: an explicit place is a `jump`, which the next play here sent over
 * a place another device reached meanwhile. Not when anything was loaded since (the
 * listener moved on).
 */
async function reloadLeftBook(ref: ContentRef): Promise<void> {
  const left = leftForFinish;
  leftForFinish = null;
  // A start on its way counts too: loaded beside it, the slower of the two took the player.
  if (!left || usePlayer.getState().nowPlaying || startsInFlight > 0) return;
  const { connectionId, libraryId, book, chapterData } = left;
  if (contentKey(connectionId, libraryId, book.rel_path) !== contentKeyOf(ref)) return;
  await usePlayer
    .getState()
    .playBook(
      connectionId,
      libraryId,
      book,
      chapterData,
      undefined,
      undefined,
      undefined,
      () => false,
      undefined,
      undefined,
      noPress(),
    );
}

/**
 * A Mark as finished that never reached the server was undone (`undoFinish`: taken back from
 * the outbox unsent; or never queued, `recordFinish`): the mirror goes back to the record
 * the finish replaced (`ProgressSave.before`, `writeFinishedMirror`), the place the server
 * still holds, with its own stamp: a place another device saved after it, read from the
 * server next, is newer and wins. Resolves whether it did: only while the mirror holds a
 * finished record carrying that place, decided under the mirror's lock (`updateMirror`), so
 * another tab's finish or a place saved since is never undone from a look taken before it.
 * Nothing once the connection was signed out since the Undo began (`since`).
 */
async function restorePlaceBefore(ref: ContentRef, since: number): Promise<boolean> {
  if (connectionGeneration(ref.connectionId) !== since) return false;
  let restored = false;
  // Its lock refused (Web Locks): held off in this tab alone, and the record still goes back.
  await noteUndoneFinish(ref.connectionId, ref.libraryId, ref.path).catch(() => undefined);
  await updateMirror(ref.connectionId, ref.libraryId, ref.path, (now) => {
    if (!now.finished || !now.before || now.before.finished) return now;
    restored = true;
    // Its Sync v2 fields stay the mirror's own: an ack since is newer.
    return {
      ...now.before,
      ack_version: now.ack_version,
      answered: now.answered,
      ignored: now.ignored,
    };
  }).catch(() => undefined);
  if (!restored) return false;
  if (finishSent === contentKeyOf(ref)) finishSent = null;
  invalidateFinishedProgress(queryClient, ref.connectionId, ref.libraryId, ref.path);
  tellFinishChangedElsewhere(ref);
  return true;
}

/**
 * A Mark as finished was undone by the progress edit that unfinished it on the server
 * (`undoFinish`), or one never sent had no place before it to go back to: the mirror goes
 * back to the record before the finish (`ProgressSave.before`; not for Mark as not
 * finished, `atPosition`), else to this device's at `ref.position`, unfinished, and the
 * player's end may send a finish again. Under the mirror's lock (`updateMirror`), so a read
 * of the server's row landing meanwhile never writes between the look and the change; one
 * still on its way lands after, and the mirror holds off a finished record stamped before
 * the Undo for a while (`noteUndoneFinish`). Nothing once the connection was signed out
 * since the Undo began (`since`).
 */
async function unrecordFinish(ref: UndoRef, since: number): Promise<void> {
  const key = contentKeyOf(ref);
  if (finishSent === key) finishSent = null;
  if (connectionGeneration(ref.connectionId) !== since) return;
  // Its lock refused (Web Locks): held off in this tab alone, and the record still goes back.
  await noteUndoneFinish(ref.connectionId, ref.libraryId, ref.path).catch(() => undefined);
  await updateMirror(ref.connectionId, ref.libraryId, ref.path, (now) => {
    // Only the finish's record: a place saved since it (newer, unfinished) is not undone.
    if (!now.finished) return now;
    // Stamped as the record it replaces: the mirror keeps the newest, so the record from
    // before the finish (older) would be refused. That record's time, not the finish's: once
    // the server answered, a downloaded book's record is the server's row for the finish,
    // stamped by its clock after the request's delay, and a record stamped with the finish's
    // own time is refused too. One millisecond later (fe#258): a read of the finished row
    // still on its way (the finish's own refresh) lands after this with that same stamp, and
    // a tie goes to the later write, so the mirror was finished again, and with the device's
    // clock ahead of the server's the unfinished row read next was older and lost to it. Its
    // Sync v2 fields stay the mirror's own: an ack since is newer.
    const stamp = Date.parse(now.updated_at);
    const at = Number.isFinite(stamp) ? new Date(stamp + 1).toISOString() : now.updated_at;
    const sync = { ack_version: now.ack_version, answered: now.answered, ignored: now.ignored };
    // A server refresh can replace the mirror's finish. Its Undo still carries the place.
    const prior = ref.atPosition ? undefined : (now.before ?? ref.before);
    // By the clock of the stamp it took (`localTimeOf`): `now`'s `server_clock`. The same
    // place within a second: the page's seconds are read on the chapters' timeline
    // (`positionOn`), which can differ from the record's in the last digits.
    if (prior && !prior.finished && Math.abs(prior.position - ref.position) <= CAPTURED_PLACE_S) {
      return { ...prior, ...sync, server_clock: now.server_clock, updated_at: at };
    }
    // The finished record at the place before it: its file place was the book's end.
    const { file: _file, file_pos: _filePos, before: _before, ...rest } = now;
    return { ...rest, finished: false, position: ref.position, updated_at: at };
  }).catch(() => undefined);
  invalidateFinishedProgress(queryClient, ref.connectionId, ref.libraryId, ref.path);
  tellFinishChangedElsewhere(ref);
}

setFinishRecorder({
  takesEvent: usesListeningSync,
  generation: connectionGeneration,
  leave: leaveFinishedBook,
  reload: reloadLeftBook,
  record: recordFinish,
  withdraw: withdrawFinish,
  unrecord: unrecordFinish,
  restoreBefore: restorePlaceBefore,
  capturePlayingUndo: async (ref, since) => {
    const { nowPlaying, snapshot } = usePlayer.getState();
    if (
      connectionGeneration(ref.connectionId) === since &&
      nowPlaying &&
      sameBook(nowPlaying, ref) &&
      usesListeningSync(ref.connectionId) &&
      wantsPlayback &&
      isPlayingState(snapshot.state)
    ) {
      await persist({ unfinished: true });
    }
  },
});

/**
 * After the listener answered an offer of another device's place with Stay: this device's
 * place stands, sent at once as a span that moved nowhere (a paused move's, `sendStill`, on
 * the version the answer acknowledged): a `stay` on a `listening_stay` server
 * (`usesListeningStay`), which the server applies over the other device's writes since the
 * offer, else a `jump`, which it applies over the other place under its usual rule. Sent at
 * once while playing too: a Stay that waited for the next cut would let the other device's
 * sync answers offer this device's place from before it meanwhile. Playing, the span ends
 * here and the next one begins here as a `jump` (`carriedStart`), so nothing is heard twice;
 * paused, the next play begins as a `jump`: a `stay` sent at a play that may come much later
 * would beat what another device chose since. With no place to send now (a load holds it),
 * the next span is the Stay: the one cut now while playing, else the one that opens
 * (`openMissingSpan`) while this play goes on (`takeSpan`); paused, the next play is a `jump`.
 */
export function standByPlace(): void {
  const np = usePlayer.getState().nowPlaying;
  const start: ListeningStart = np && usesListeningStay(np.connectionId) ? 'stay' : 'jump';
  const playing = isPlayingState(usePlayer.getState().snapshot.state);
  const here = np && usesListeningSync(np.connectionId) ? engineEnd() : null;
  if (np && here) {
    // The open span (a playing one, or one a stall left open) ends where the Stay is.
    const closed = closeListeningSpan({ at: here });
    sendStill(np, here, start, closed?.baseVersion);
    if (playing && closed) openListeningSpan(here, { after: closed });
    return;
  }
  if (playing) {
    if (span) cutListeningSpan(start);
    else nextStart = start;
    return;
  }
  closeListeningSpan();
  nextStart = carriedStart(start);
}

/**
 * An offer answered by moving to its place (the player's Jump, the book page's Play from
 * there), and a move to another device's newer row (`decide` in place-reconcile.ts): the
 * span of that book still open is cut first, and `answer` (the row
 * acknowledged) is made in the outbox's turn once that close is in (`afterInTurn`). What was
 * heard before the answer then goes on the version this tab knew while it heard it
 * (`seenBase`), never the offered row's: on that one the place left behind would replace
 * the other device's newer place on the server, sent alone when the app is killed before
 * the move's own span is kept (fe#285). The move made once this resolves goes on the row's.
 * In turn with no span of the book open too (a server taking listening events): a close
 * already on its way (a pause just before the answer) reads its base before the answer
 * lands. The span the cut opens while playing begins again where the engine is once the
 * answer is in: what it heard while the answer waited its turn would close on the row's
 * version, at the place left behind. `move` (the Jump's seek) is made right after, before
 * that span is stored, and resolves this with its result: a copy stored at the place left,
 * stamped after the answer, is what a kill before the move's own span was stored recovered,
 * and it moved this device's record there over the row just answered.
 */
export async function answerAfterSpan<T = void>(
  ref: ContentRef,
  answer: () => Promise<void>,
  move?: () => T | Promise<T>,
): Promise<T | undefined> {
  let reopened: OpenSpan | null = null;
  if (span && sameBook(span, ref)) {
    cutListeningSpan();
    reopened = span;
  } else if (!usesListeningSync(ref.connectionId)) {
    // No spans there (the PUT path): nothing to wait for.
    await answer();
    return move?.();
  }
  await afterInTurn(ref.connectionId, answer);
  if (reopened && span === reopened) {
    const here = engineEnd() ?? reopened.to;
    const now = new Date().toISOString();
    Object.assign(reopened, {
      from: here,
      to: here,
      startedAt: now,
      endedAt: now,
      start: 'continue',
    });
  }
  let moving: T | Promise<T> | undefined;
  try {
    // A seek moves the span at its call (`moveListeningSpan`): that close clears the keep made
    // while the answer waited, and the move's own span is stored at the target.
    moving = move?.();
  } finally {
    // No move took it (none asked, or none made): stored as it begins again (behind a keep
    // made while the answer waited, at the place left), so a kill before the next keep
    // recovers this copy, not that one on the row's version.
    if (reopened && span === reopened) void storeSpan(reopened);
  }
  return moving;
}

/** Cut the playing span now (the server came back, the app went to the background, the web
 * page hid); a no-op with no span open, or for another connection than `connectionId` when
 * given. Not while a reconcile holds saves: as the save loop's cut (`tickListeningSpan`), it
 * would replace the last trusted keep a kill recovers with a span at the held place. That
 * cut is made once the hold ends with no move (`holdSaves`): a move cuts the span itself. */
export function cutListeningSpanNow(connectionId?: string): void {
  if (!span || (connectionId !== undefined && span.connectionId !== connectionId)) return;
  const hold = savesHeld() ? saveHold : null;
  if (hold) hold.cutOwed = true;
  else cutListeningSpan();
}

function cutSpanOf(connectionId?: string): void {
  if (!span || (connectionId !== undefined && span.connectionId !== connectionId)) return;
  cutListeningSpan();
}
// A sign-out's or a removal's last send carries the playing span (`unsentListens`), held or not.
provideSpanCut(cutSpanOf);

/** Web `pagehide`: close the span and send what waits in a keepalive request. */
function closeSpanOnPageHide() {
  const closing = takeSpan();
  const extra: OutboxEntry[] = [];
  if (closing) {
    const event = seenEvent(closing);
    void closeSpan(closing, event);
    extra.push({ connectionId: closing.connectionId, event });
  }
  sendOnPageHide(extra, deviceId || cachedDeviceId());
}

// --- One tab plays at a time (web; `playing-claim.ts`, fe#123) ----------------------------

/** Tell the other tabs of the web player this one plays the loaded book's connection. */
function claimPlaying() {
  // This tab plays now: the others follow its place from here.
  otherTabPlayed = null;
  const { nowPlaying: np, snapshot } = usePlayer.getState();
  if (!np) {
    ownPlay = null;
    return;
  }
  const { sentAt } = tabClaims().announce(np.connectionId, playAskedAt);
  // The play already claimed, going on (a buffer moments after it began, the next file):
  // it is kept as it was first claimed, so the answer to that claim still finds it.
  if (ownPlay?.connectionId === np.connectionId && ownPlay.askedAt === playAskedAt) return;
  // Kept, with where this play began: the tab that gives way answers it with where it
  // stopped (`onGaveWayAnswer`).
  ownPlay = {
    connectionId: np.connectionId,
    askedAt: playAskedAt,
    since: sentAt,
    pos: toBookPosition(np.queue.offsets, snapshot.trackIndex, snapshot.position),
  };
}

/**
 * Another tab began playing (its `claim`). When this tab plays on the same connection, or
 * means to, and that play is the newer one (`givesWayTo`), this one gives way: its span
 * ends where the engine is, dated no later than the other tab's began, then it pauses (the
 * intent dropped; the place was saved before the note below, so the save the pause makes
 * writes nothing, and the pause finds no span left to close, so the span is one event) and
 * the listener is told (`onGaveWayToTab`). The book
 * stays loaded: a play here claims the connection back, from where the other tab left the
 * book when it played the same one (`otherTabsPlace`).
 *
 * A tab whose stream died is not playing, so it has nothing to give way with; its engine is
 * stopped all the same, so the stream cannot come back by itself and play over the other tab.
 *
 * Either way, and paused too, a tab with a book of that connection loaded notes that
 * another tab plays (`otherTabPlayed`): its own place may be behind from here. Once per
 * play: a tab claims on every move into `playing`, so the play it noted claims again as it
 * goes on (the next file, a stall it came back from, a transcoded stream requested again),
 * and that is no new play (`notedPlay`). The note is left as it stands, so a seek the
 * listener made here since is still the place this tab plays from. That holds for a tab
 * still pausing for the play too (it gave way a moment ago and its engine has not reported
 * the pause, so it still reads as playing): the play's next claim is not a second give-way.
 *
 * A tab that gives way answers the play with the place it stopped at (`GaveWay`), which is
 * where its span ended: the other tab began from this tab's last save in the mirror they
 * share, up to 15 s behind (`placeLoop`, whatever the save's own pace), and plays
 * on from here instead (`onGaveWayAnswer`). Not a tab that was itself behind another's play
 * (a press still reading the shared place, a play that began by itself still moving there:
 * `catchingUp`): its place is not the latest. And once per play: a claim of
 * a play this tab noted before (it gave way to it already, or was not playing then) is
 * never answered, so the other tab is told one place, the one its first claim stopped.
 */
function giveWayTo(claim: PlayingClaim) {
  const { nowPlaying: np, snapshot } = usePlayer.getState();
  const mine = {
    tab: tabClaims().tab,
    connectionId: np?.connectionId ?? null,
    live: isPlayingState(snapshot.state) || wantsPlayback || playIntent === 'remote',
    askedAt: playAskedAt,
  };
  const gives = givesWayTo(claim, mine);
  // Of its connection under either id the identity migration gave it (`sameConnection`), as
  // `givesWayTo` reads it.
  const ofClaim = (play: { connectionId: string } | null) =>
    play !== null && sameConnection(play.connectionId, claim.connectionId);
  const wasBehind = catchingUp !== null || movingToTabPlace(np) || ofClaim(otherTabPlayed);
  // The play already noted, going on: by its tab and when it was asked for, which only a new
  // play changes (a press, the OS media controls).
  const noted =
    ofClaim(notedPlay) && notedPlay?.tab === claim.tab && notedPlay.askedAt === claim.askedAt;
  // It gave way to that play already and no play was asked for here since (`own`): its
  // engine has not reported the pause yet, so the snapshot still reads `playing`. Nothing
  // is new: no second note (a seek the listener made here meanwhile stands), pause or
  // notice.
  if (gives && noted && notedPlay?.own === playAskedAt) return;
  const goesOn = !gives && noted;
  // Not when it plays on (the newer play is this tab's: the other tab follows it).
  if (ofClaim(np) && (gives || !mine.live) && !goesOn) {
    notedPlay = {
      connectionId: claim.connectionId,
      tab: claim.tab,
      askedAt: claim.askedAt,
      own: playAskedAt,
    };
    // The place it gives way at is saved first: nothing of its own is saved after the note.
    if (gives) void persist();
    clearLateTabSeek();
    // Whatever place the listener chose here, the other tab's listening is the latest.
    placeChosen = false;
    // The earliest claim not caught up with yet: every save since may be past this place.
    if (!ofClaim(otherTabPlayed)) {
      otherTabPlayed = {
        connectionId: claim.connectionId,
        since: Math.min(claim.sentAt, Date.now()),
      };
    }
  }
  if (!gives) {
    // Stop a failed stream too, so it cannot become audible again after the takeover.
    const died = !mine.live && snapshot.state === 'error';
    if (died && ofClaim(np)) {
      void service?.pause().catch(() => undefined);
    }
    return;
  }
  yieldedAttempt = playAttempts;
  const closed = closeListeningSpan({ endedAt: claim.sentAt });
  // A start still loading has no place of its own yet; a play buffering mid-stream does.
  const heard = isPlayingState(snapshot.state) || (snapshot.state === 'loading' && wantsPlayback);
  if (np && heard && !startingPlayback && !wasBehind && !noted) {
    // Where its span ended, so the other tab's begins there: one chain, no gap.
    const at = closed && sameBook(closed, np) ? closed.to : engineEnd();
    if (at) {
      tabClaims().answer(claim, {
        connectionId: np.connectionId,
        libraryId: np.libraryId,
        path: np.path,
        position: at.pos,
        ...(at.file !== undefined ? { file: at.file, filePos: at.filePos } : {}),
        finished: queueEndsBook(np.queue, inPlayOrder(np, at)),
      });
    }
  }
  // Pause even when the engine has yet to report the play it was asked for.
  clearPlaybackIntent();
  // Not read as the receiver's own play (`castPlay`): see `pauseFenceUntil`.
  const casting = castRouted();
  if (casting) pauseFenceUntil = Date.now() + CAST_GIVE_WAY_FENCE_MS;
  const yielded = notedPlay;
  const attempt = playAttempts;
  void service?.pause().catch((e: unknown) => {
    console.warn('[player] could not pause for another tab', e);
    if (
      casting &&
      castRouted() &&
      pauseFenceUntil > 0 &&
      notedPlay === yielded &&
      playAttempts === attempt &&
      !wantsPlayback
    ) {
      // Until a pause lands or a new play is asked here, this receiver's old playing
      // reports must keep asking it to pause, even past the usual give-way fence.
      pauseFenceUntil = Infinity;
      gaveWayNotice.tell('cast-pause-failed');
    }
  });
  gaveWayNotice.tell('gave-way');
}

/**
 * One listener for something the store has to say, told of it as it registers when it
 * happened with nobody to tell yet (the root's services, which show the notices, start
 * after the store can: after the first paint on the web, with the root layout on a car
 * start with no activity).
 */
function lateListener<T = void>() {
  let listener: ((value: T) => void) | null = null;
  let untold: { value: T } | null = null;
  return {
    tell(value: T) {
      if (listener) listener(value);
      else untold = { value };
    },
    /** Register the listener (one at a time); returns the unsubscribe. */
    on(next: (value: T) => void): () => void {
      listener = next;
      if (untold) {
        const { value } = untold;
        untold = null;
        next(value);
      }
      return () => {
        if (listener === next) listener = null;
      };
    },
  };
}

/** This tab gave way to another tab's play. */
const gaveWayNotice = lateListener<'gave-way' | 'cast-pause-failed'>();

/** Whether the queue ends before the book's last file. */
const endsPartial = (np: NowPlaying | null): boolean => !!np?.queue.partial;

/** The book's audio length a span of `queue` reports (Sync v2's `duration`): the queue's own,
 * but for a partial queue the book's on its server, 0 when unknown (the server then checks
 * nothing). The downloaded part's length is more than 10 s off the indexed book's whenever a
 * whole file is missing, and every such listen was refused `duration_mismatch`. */
const bookAudioOf = (queue: BookQueue): number => queue.partial?.bookDuration ?? queue.audio;

/** The book's length on its server for a partial queue over `manifest`: what the download
 * kept from the answer that said where the book ends, else a server chapters answer the start
 * was given that names that end (a cold start's cached one), else 0 (unknown). */
function serverLengthOf(
  manifest: DownloadManifest | undefined,
  chapters?: ChaptersResponse,
): number {
  const kept = manifest?.bookDuration ?? 0;
  if (kept > 0) return kept;
  const end = manifest?.endsBefore;
  if (!end || !chapters || !(chapters.duration > 0)) return 0;
  const names = bookFileSpecs(manifest.book, chapters).some((f) => f.path === end);
  return names ? chapters.duration : 0;
}

/** `queue` ends where the download over `manifest` does, short of its book (`endsBefore`): its end
 * is a pause and no finish from here. `chapters` as in `serverLengthOf`. */
function markPartial(
  queue: BookQueue,
  libraryId: number,
  manifest: DownloadManifest | undefined,
  chapters?: ChaptersResponse,
) {
  if (!endsBeforeBook(queue, libraryId, manifest?.endsBefore)) return;
  queue.partial = { bookDuration: serverLengthOf(manifest, chapters) };
}

/** The engine last reported the end of such a queue (the store reads it as `paused`): a
 * play there has nothing to play. It stands for as long as the engine's own word is `ended`, and
 * ends with its next other state (a move back, another book). So the bridge's state has to be the
 * engine's own in every report, one the engine did not send included (a speed set, a load's first
 * place): `adoptNow` gives it the end it adopts, and a load takes the end of the queue it replaces
 * from it (`NativePlaybackService.load`). While a fault holds the reports off, it stays
 * until a move shows its place (`showPlace`). */
let atPartialEnd = false;

/** Whether the book stands at that end (`atPartialEnd`), and with it whether a play pressed there
 * outside the app is the store's to make (`holdPlayAtEnd`). */
function standAtPartialEnd(stands: boolean): void {
  atPartialEnd = stands;
  holdPlayAtEnd(stands);
}

/** Where the store last asked the engine to be (a load, a seek, a track jump), in file
 * coordinates, until the engine has played on from there (`PLAYED_ON` seconds into that file)
 * or another move: a later ask, the listener's own from the lock screen or the car
 * (`onRemoteMove`). While the ask stands the engine has not played: a later file reported
 * from a place clearly inside the asked one (`shortOfFileEnd`), or an end short of the book's
 * (`endsShortOfBook`), is the engine running off the end of a file it measured short (a resume
 * or a Retry past Media3's first-frame guess at a header-less VBR MP3), a fault of the
 * engine's (`engineFault`), never the listener's place. Once it has played on, its moves and
 * its end are the book's: a server length that overestimates the audio ends it early.
 *
 * Each ask is its own record, and the engine call that makes its move tells when the engine
 * took it (`engineTakes`). `landedAt`: when that call resolved, so every report from then on is from
 * after the move (the services resolve once the engine took it and report the asked place as
 * they do, a report sent before it out by then; the native module ships with this bundle, no
 * over-the-air update ever pairing it with a binary that resolves sooner). Only a landed
 * ask's file can show that the engine played on from it: a progress tick sent before a seek
 * back of `PLAYED_ON` or more took is still in that file, past the asked place. And only
 * before the ask lands can a report from another file be one from before the move
 * (`engineFault`). A call that never settles (a Cast receiver that never answers) leaves its
 * ask unlanded: `ASK_SETTLE_MAX_MS` after the ask (`at`) no such tick is out any more, so its
 * file shows the engine played on as a landed one's does.
 *
 * `seq`: the ask's number, counting every ask the store made, for the fault it may have called
 * off (`calledOff`).
 *
 * `faultShown`: the engine went where the book is not on this very ask, and its fault shows the
 * asked place already (`engineFault`), before the move's call settled (a seek Media3 took
 * clamped at its short measure, reported inside the call): the move has no place left to show
 * (`listenerMove`).
 *
 * `playing`: the engine reported the asked file `PLAYING_PAST` beyond the asked place, so it
 * holds that place in its measure (one run off a short measure reports at most its own end,
 * short of the place) and a later file from then on is a move, not a run off its end: the
 * listener's own next from the lock screen, a headset or the car, whose file change Android
 * reports before `onRemoteMove`.
 *
 * `held`: before that, the engine reported a later file. That is the listener's
 * own next as often (a headset press soon after a paused scrub or while it buffered), which
 * Android tells up to 300 ms after the file change, so the fault waits `FAULT_HOLD_MS` for that
 * `onRemoteMove`, the engine's reports held back meanwhile. `report`: the latest as the engine
 * sent it, which decides it when no other comes in time (`timer`, at `until`; `due` once it
 * fired).
 *
 * `before`: the file of the ask this one took the place of while that still stood (else -1),
 * whose move the engine may report yet. `elsewhere`: the engine's first report from another
 * file since the ask, which bounds how long such a report reads as one from before the move
 * landed (`engineFault`). */
type EngineAsk = {
  np: NowPlaying;
  trackIndex: number;
  position: number;
  at: number;
  landedAt: number | null;
  seq: number;
  faultShown: boolean;
  playing: boolean;
  held: {
    report: PlaybackSnapshot;
    timer: ReturnType<typeof setTimeout> | null;
    due: boolean;
    until: number;
  } | null;
  before: number;
  elsewhere: { trackIndex: number; position: number } | null;
};
let askedPlace: EngineAsk | null = null;
const PLAYED_ON = 3;
const PLAYING_PAST = 0.5;
/** Longer than an engine move takes to settle when it does (`EngineAsk.at`). */
export const ASK_SETTLE_MAX_MS = 10_000;
/** How long a run into a later file waits for its `onRemoteMove` before it is a fault
 * (`EngineAsk.held`): Android's module sends the move at most 300 ms after the file change, the
 * same wait as the native service's for a jumped tick (`LANDING_HOLD_MS`). iOS tells the move
 * first (fe#211), which ends the ask before its file comes. Not on the web (`faultHoldMs`). */
export const FAULT_HOLD_MS = 600;
/** The wait this platform needs. None on the web: nothing there moves the engine into another
 * file but the store's own asks (Media Session has no track handlers and its scrubber stays in
 * the file; a Cast receiver's move is told before its place, `cast-service.ts`), so a later
 * file under a standing ask is a run off it, paused at once, not 600 ms into the wrong file. */
const faultHoldMs = () => (Platform.OS === 'web' ? 0 : FAULT_HOLD_MS);
/** The book whose engine faulted (`engineFault`): its reports are dropped, and a play the
 * engine makes by itself is paused again, until the store asks it for a place again.
 * `faultPause`: the fault's pause, one record per fault. It has landed once its call resolved
 * (`resolved`) and the engine told `paused` or `ended` since it was asked, or faulted so
 * (`stopped`). The call alone does not say so: a native one resolves before its engine has
 * paused, and the web's pause tells the place once more before its `paused`, each report
 * still a `playing` one. A `playing` from then on is the listener's own (the lock screen, a
 * headset, the car), never the engine still playing on, or done buffering, before the pause
 * lands. */
let faultedBook: NowPlaying | null = null;
let faultPause = { resolved: false, stopped: false };
/** The book kept at its end, or its partial download's, on the stream when that download went
 * (`switchCurrentBookSource`): faulted, its engine still holds the removed files, until it takes a
 * move or a load of the store's (`engineTakes`). */
let filesGone: NowPlaying | null = null;
/** Does `state` say the engine stopped: neither playing nor about to (a load's `ready` with
 * its play on the way, a buffer)? */
const stoppedState = (state: PlaybackState) => state === 'paused' || state === 'ended';
/** Has the loaded book's engine faulted (`faultedBook`)? */
const loadedFaulted = () => faultedBook !== null && faultedBook === usePlayer.getState().nowPlaying;

/** Is the loaded book's snapshot a place its fault shows (`faultedBook`): the place asked for
 * when the engine went where the book is not, or a move made on the book in error
 * (`showPlace`), never the engine's own (it may sit clamped at a short measure)? Jump undo
 * takes such an `error` as a settled place. */
export const showsFaultPlace = loadedFaulted;

/** Is the snapshot an error only a play replaces: no play wanted, so `onReport` holds it
 * against every report but a `playing` one? */
const errorHeld = () => usePlayer.getState().snapshot.state === 'error' && !wantsPlayback;

/** Do the engine's reports stay off the loaded book's snapshot: its engine faulted
 * (`faultedBook`), or its error is held (`errorHeld`)? A move made then shows its place itself
 * (`showPlace`: `listenerMove`, `onRemoteMove`): the place saved, the screen and a Retry's
 * reload all follow it, never the place the error was at. */
const reportsUnheard = () => loadedFaulted() || errorHeld();

/** The engine's own length of each file of `np`'s queue, as it last reported it (the snapshot's
 * `duration` before the store reads the server's over a short measure, `fileDurationOf`), by
 * file index. Only the engine that plays `np` now measured them: a new book, or the download
 * hot-swap's new `NowPlaying`, starts with none, and so does the other route (`casting`: a
 * Cast receiver measures a file its own way, and the phone's engine the route switch loads the
 * book back into never took the receiver's measure). */
let engineLengths: { np: NowPlaying; casting: boolean; byFile: Map<number, number> } | null = null;

/** Is the store's engine a Cast receiver, or on its way to one (`engineLengths`)? */
const castRouted = () => service?.isCasting?.() ?? false;

/** Note the engine's length of file `trackIndex` of `np`'s queue. */
function noteEngineLength(np: NowPlaying, trackIndex: number, duration: number) {
  if (!(duration > 0)) return;
  const casting = castRouted();
  if (engineLengths?.np !== np || engineLengths.casting !== casting) {
    engineLengths = { np, casting, byFile: new Map() };
  }
  engineLengths.byFile.set(trackIndex, duration);
}

/** The engine's length of file `trackIndex` of `np`'s queue as it last reported it
 * (`engineLengths`), 0 when unknown. */
const engineLength = (np: NowPlaying, trackIndex: number): number =>
  engineLengths?.np === np && engineLengths.casting === castRouted()
    ? (engineLengths.byFile.get(trackIndex) ?? 0)
    : 0;

/** Is `position` in file `trackIndex` of `np`'s queue past `measure`, the engine's own length of
 * that file, while the server's length goes on past the place (`shortOfFileEnd`)? An engine put
 * there clamps at its measure and runs on into the next file: it can't play the place. False
 * with no measure known. */
function pastMeasure(
  np: NowPlaying,
  trackIndex: number,
  position: number,
  measure: number,
): boolean {
  return (
    measure > 0 &&
    position >= measure - PLAYING_PAST &&
    shortOfFileEnd(np.queue, trackIndex, position)
  );
}

/** The snapshot shows `(trackIndex, position)` of `np`'s queue, its state kept, at the file's
 * server length (the engine's may be a short measure). A file the server has no length for
 * keeps the engine's when it is the snapshot's own (`fileDurationOf`).
 *
 * The engine may not be where the book now shows (it took the move clamped at its short
 * measure), so the book is faulted from here (`faultedBook`): a play the engine makes is a
 * reload at this place, as a press is, never a run from the clamped one, and a move puts the
 * engine in its file by index. `faulted`: the move called off a fault, whose pause
 * (`faultPause`) may not have landed yet, so a late `playing` of the engine's is still paused
 * again; else none is out, and a `playing` from now on is the listener's. */
function showPlace(np: NowPlaying, trackIndex: number, position: number, faulted: boolean) {
  // Faulted before the snapshot is told: its subscribers read the place as the fault's
  // (`showsFaultPlace`).
  markFaulted(np, faulted);
  // Off a partial download's end: a Play reloads the book here. One outside the app still comes to
  // the store (`holdPlayAtEnd`), as the engine stays at that end until it does.
  atPartialEnd = false;
  placeShown(np, trackIndex, position);
}

/** The snapshot shows `(trackIndex, position)` of `np`'s queue, its state kept, at the file's
 * server length (`showPlace`, without the fault). */
function placeShown(np: NowPlaying, trackIndex: number, position: number) {
  // The listener's own place from here, 0:00 included, no longer the last one known. In place:
  // the fault, the asks and the engine's lengths are kept by this very `np`.
  delete np.unreadPlace;
  const { snapshot } = usePlayer.getState();
  usePlayer.setState({ snapshot: { ...snapshot, ...shownAt(np, trackIndex, position, snapshot) } });
}

/** `(trackIndex, position)` of `np`'s queue at the file's server length, the engine's own
 * measure when `from` (a snapshot) is on that file. */
function shownAt(
  np: NowPlaying,
  trackIndex: number,
  position: number,
  from: Pick<PlaybackSnapshot, 'trackIndex' | 'duration'>,
) {
  const engine = trackIndex === from.trackIndex ? from.duration : 0;
  return { trackIndex, position, duration: fileDurationOf(np.queue, trackIndex, engine) };
}

/** `np`'s engine faulted from here (`faultedBook`). `pauseOut`: a fault's pause (`faultPause`)
 * may not have landed yet, so a late `playing` of the engine's is still paused again; else none
 * is out, and a `playing` from now on is the listener's. */
function markFaulted(np: NowPlaying, pauseOut: boolean) {
  if (!pauseOut) faultPause = { resolved: true, stopped: true };
  faultedBook = np;
}

function pauseFaultedEngine(svc: PlaybackService, np: NowPlaying, state: PlaybackState) {
  faultedBook = np;
  const pause = { resolved: false, stopped: stoppedState(state) };
  faultPause = pause;
  void svc.pause().then(
    () => {
      pause.resolved = true;
    },
    () => undefined,
  );
}

/** Where a reload of the loaded book `np` puts the engine (`retry`, and a press on a book in
 * error): the place of an ask the engine has not taken yet (`askedPlace`, unlanded: a skip on a
 * book in error, which Android takes up to a second to rebuild), the move the listener made
 * last; else the place the book shows, never below the resume floor, in the playing file when
 * files share its start (`locate`). */
function reloadPlace(np: NowPlaying, keepFile = false): { index: number; positionInTrack: number } {
  const ask = askedPlace;
  if (ask?.np === np && ask.landedAt === null)
    return { index: ask.trackIndex, positionInTrack: ask.position };
  const player = usePlayer.getState();
  // A source change reloads a playing book: a seek the engine took whose target has not
  // reached the snapshot yet is the place (`pendingSeek`), not the one it left.
  const seeking = keepFile && !seekReported ? seekOf(np) : null;
  if (seeking) return { index: seeking.trackIndex, positionInTrack: seeking.position };
  const live = { position: selectBookPosition(player), trackIndex: player.snapshot.trackIndex };
  // At or past the floor in play order (`floorGap`). An engine with no place yet (NaN)
  // reloads at the floor, not at NaN.
  const gap = floorGap(np, live);
  const atFloor = Number.isFinite(live.position) && gap <= 0;
  // A source change keeps the current file even at its exact end, where a lookup by
  // whole-book seconds would choose the next file.
  if (keepFile && atFloor)
    return { index: player.snapshot.trackIndex, positionInTrack: player.snapshot.position };
  const { offsets } = np.queue;
  // With no place yet in a file the engine played on into past one of unknown length (the
  // floor still in the earlier file until the next save raises it): that file's start, never
  // the earlier file's seconds.
  if (!Number.isFinite(live.position) && gap === -Infinity && live.trackIndex < offsets.length)
    return { index: live.trackIndex, positionInTrack: 0 };
  const { position, trackIndex: index } = atFloor ? live : resumeFloor;
  const start = offsets[index];
  if (start !== undefined && (start === offsets[index - 1] || start === offsets[index + 1])) {
    // An unknown-length file can play beyond the next distinct book offset.
    return { index, positionInTrack: Math.max(0, position - start) };
  }
  return locate(offsets, position, index);
}

/** Would a reload of `np` put its engine past its own measure of the file (`pastMeasure`), where
 * it clamps and runs on into the next file, heard before the fault stops it? Not when the reload
 * would be of a download that landed meanwhile (another engine's measure, `retry`), nor at the
 * place another tab played the book on to (read as the reload starts). */
function stuckPastMeasure(np: NowPlaying): boolean {
  const played = otherTabPlayed;
  if ((played && sameConnection(played.connectionId, np.connectionId)) || streamsDownloadedFile(np))
    return false;
  const at = reloadPlace(np);
  return pastMeasure(np, at.index, at.positionInTrack, engineLength(np, at.index));
}

/** The fault of `np` an ask called off (`askEngineTo` on a faulted book), while the engine may
 * still be where it faulted: no ask of the book made since (`from` on) has been taken, and every
 * ask since was of the book, so the store's last (`askSeq`) is one of them, standing or given up
 * on (`withdrawAsk`: a move to another tab's place past `TAB_MOVE_MAX_MS`, whose call may still
 * settle). The engine refusing that ask's move (`engineTakes`) is the engine still where it
 * faulted, so the fault stands again; one of them taken clears it, and so does the ask's end any
 * other way (`setAsk(null)`: the engine played on from it or ran off it, the listener moved), or
 * an ask made after one given up on (none standing: the engine may have gone anywhere since).
 * One record for the book, re-pointed with the asks at the download hot-swap's commit
 * (`moveAsk`). */
let calledOff: { np: NowPlaying; from: number } | null = null;
/** The number of the store's last ask (`EngineAsk.seq`). */
let askSeq = 0;

/** `askedPlace` is `next` from here; a fault the one before it held back is called off. With
 * none, the asks are over, and so is any fault they called off (`calledOff`). */
function setAsk(next: EngineAsk | null) {
  if (askedPlace) dropHeld(askedPlace);
  askedPlace = next;
  if (next === null) calledOff = null;
}

/** The engine is back where `ask` put it, or the ask is over: no fault is held for it. */
function dropHeld(ask: EngineAsk) {
  if (ask.held?.timer) clearTimeout(ask.held.timer);
  ask.held = null;
}

/** The store asks the engine for `(trackIndex, position)` of `np`'s queue (`askedPlace`).
 * Returns the ask, for the engine call that makes the move (`engineTakes`), and for a caller
 * that may give up on it (`withdrawAsk`). */
function askEngineTo(
  np: NowPlaying,
  trackIndex: number,
  position: number,
  seek = false,
): EngineAsk {
  clearLateTabSeek();
  const before = askedPlace?.np === np ? askedPlace.trackIndex : -1;
  const seq = ++askSeq;
  const ask: EngineAsk = {
    np,
    trackIndex,
    position,
    at: Date.now(),
    landedAt: null,
    seq,
    faultShown: false,
    playing: false,
    held: null,
    before,
    elsewhere: null,
  };
  // The ask calls the book's fault off, or is the latest of the asks since one did while one of
  // them still stands: the engine may still be where it faulted, so the fault stands again if
  // this one is refused. After one given up on (`withdrawAsk`), none stands: a later move is
  // the listener's from wherever the engine went meanwhile.
  if (faultedBook === np) calledOff = { np, from: seq };
  else if (askedPlace?.np !== np) calledOff = null;
  setAsk(ask);
  if (seek) noteMoveLeft(np, { trackIndex, position }, ask);
  else seekLeft = null;
  pendingSeek = seek ? ask : null;
  seekReported = false;
  if (seek) seekCalls.add(ask);
  else seekCalls.clear();
  faultedBook = null;
  return ask;
}

/** Does `ask` hold off a fault it may have to bring back (`calledOff`): the store's last ask
 * (`askSeq`), so the latest since? By its number only: the record follows the book onto the
 * download's queue (`moveAsk`), and a given-up ask's `np` does not. */
const holdsFault = (ask: EngineAsk) => calledOff !== null && ask.seq === askSeq;

/** `move` is the engine call that makes `ask`'s move: once it resolves the engine took it
 * (`EngineAsk.landedAt`); one that rejects was refused, and its ask stands no longer, while a
 * fault it called off stands again (`calledOff`): the engine is still where it faulted. */
async function engineTakes<T>(ask: EngineAsk, move: Promise<T>): Promise<T> {
  try {
    const taken = await move;
    ask.landedAt = Date.now();
    if (seekCalls.has(ask)) seekLandedSeq = Math.max(seekLandedSeq, ask.seq);
    landGivenUpSeek(ask);
    // Taken, replaced or not: the engine left the place it faulted at, so no later ask of the
    // book brings the fault back when refused. Not an ask from before the fault was called
    // off (its move landed before the place the engine faulted at).
    if (calledOff && ask.seq >= calledOff.from) calledOff = null;
    if (filesGone === ask.np) filesGone = null;
    return taken;
  } catch (err) {
    if (pendingSeek === ask) {
      pendingSeek = null;
      seekReported = false;
      // The newest earlier seek still out is the place again, unless a later one has landed
      // since: the engine is at that one's target, and the older call was superseded.
      for (const prior of seekCalls) {
        if (prior !== ask && prior.np === ask.np && prior.seq > seekLandedSeq) pendingSeek = prior;
      }
    }
    // Refused while no ask came since (standing, or given up on): the engine is where it
    // faulted. Not for a book no longer loaded (the player closed, another book started): its
    // fault went with it.
    const off = holdsFault(ask) ? calledOff : null;
    if (off && faultedBook === null && usePlayer.getState().nowPlaying === off.np) {
      faultedBook = off.np;
    }
    if (off) calledOff = null;
    if (askedPlace === ask) setAsk(null);
    // Refused: the engine is still where the seek left, and its reports from there are its own.
    if (seekLeft?.ask === ask) seekLeft = null;
    throw err;
  } finally {
    if (seekCalls.delete(ask)) settleSeek();
  }
}

/** The store asks the engine for `(trackIndex, position)` of `np`'s queue, and `move` is the
 * engine call that makes it (`engineTakes`); `seek` as `askEngineTo`'s. With no book loaded
 * there is nothing to ask. */
function engineMove<T>(
  np: NowPlaying | null,
  trackIndex: number,
  position: number,
  move: () => Promise<T>,
  seek = false,
): Promise<T> {
  if (!np) return move();
  const ask = askEngineTo(np, trackIndex, position, seek);
  return engineTakes(ask, move());
}

/** `engineMove` for the listener's own move in the app (a seek, a skip, a track jump). On a
 * book whose engine reports don't reach its snapshot (`reportsUnheard`) once the engine took
 * the move, the move shows its place itself (`showPlace`), so the screen, the place saved and
 * a Retry's reload follow it: not when the engine refused it (it is still where the book
 * shows), nor once the listener moved again meanwhile, another book loaded or a play began.
 * Read once the move landed, not as it was made: an error surfacing meanwhile (the stall
 * watchdog, while a seek waits on a stalled stream) holds off the engine's report of it.
 *
 * While the engine holds another book (`engineHoldsOtherBook`: the car's, not adopted, the
 * store's book shown where it was last heard) the engine is not asked at all: its move would
 * be that book's. The store's book shows the place, which is saved: a play press while the
 * engine's reports name the other book reloads it from there (`toggle`, `retry`), and an
 * adoption under way replaces it, the moved place kept (`persist`). */
async function listenerMove(
  np: NowPlaying | null,
  trackIndex: number,
  position: number,
  move: (file: number, seconds: number) => Promise<unknown>,
): Promise<void> {
  if (!np) {
    await move(trackIndex, position);
    return;
  }
  if (engineHoldsOtherBook()) {
    dropSeeks();
    // Not once another book is the store's (a start or an adoption landed meanwhile).
    if (usePlayer.getState().nowPlaying === np) placeShown(np, trackIndex, position);
    return;
  }
  // A book kept at its end on the stream when its download went (`switchCurrentBookSource`):
  // the engine still holds the download's items, in their order, and the fault that has the
  // next press reload the stream is held by no error (`reportsUnheard`), so an ask would end
  // it. The engine is not asked: the move shows its place, the fault kept. So at the end of a
  // partial download that went, for every move until a press (`filesGone`).
  if (loadedFaulted() && (usePlayer.getState().snapshot.state === 'ended' || filesGone === np)) {
    dropSeeks();
    if (usePlayer.getState().nowPlaying === np) showPlace(np, trackIndex, position, false);
    return;
  }
  const moves = localMoves;
  const ask = askEngineTo(np, trackIndex, position, true);
  // Did the move call off a fault (whose pause may not have landed yet)?
  const faulted = holdsFault(ask);
  // The scrubber still shows the stream's file while the engine plays the download.
  const live = swapHold?.nowPlaying === np && swapHold.live ? swapHold : null;
  const path = fileOf(np, trackIndex);
  const at = live
    ? locateBookPlace(
        live.queue,
        np.libraryId,
        toBookPosition(np.queue.offsets, trackIndex, position),
        path === undefined ? undefined : { path, pos: position },
      )
    : { index: trackIndex, positionInTrack: position };
  await engineTakes(ask, move(at.index, at.positionInTrack));
  // Not a move whose own fault shows its place already (`EngineAsk.faultShown`).
  const still = usePlayer.getState().nowPlaying === np && localMoves === moves && !ask.faultShown;
  if (still && reportsUnheard()) showPlace(np, trackIndex, position, faulted);
}

/** The store gave up on `ask`'s move (`moveToTabPlace`): it no longer stands. Left standing,
 * the engine's next file from where it stayed would read as a run off the asked one. A fault it
 * called off is kept (`calledOff`), for a refusal that comes later. A later ask is left alone. */
function withdrawAsk(ask: EngineAsk) {
  if (askedPlace !== ask) return;
  dropHeld(ask);
  askedPlace = null;
}

/** A move to another tab's place still out (`lateTabSeek`) is `to`'s from here (the download
 * hot-swap's commit, `moveAsk`), at the same file and place in it, by its whole-book seconds
 * for a file `to` lacks. Left on `from`, the saves of the committed book went on from the
 * engine's old place over the shared one, and the deadline no longer held the book at the
 * shared place for Retry. */
function moveLateTabSeek(from: NowPlaying, to: NowPlaying) {
  const late = lateTabSeek;
  if (late?.np !== from) return;
  late.np = to;
  late.place = tabPlaceOnto(from, to, late.place);
}

/** `place` in `from`'s queue read onto `to`'s, the same book on another queue (a source
 * swap's commit): the same file and place in it, by its whole-book seconds for a file `to`
 * lacks. */
function tabPlaceOnto(from: NowPlaying, to: NowPlaying, place: TabPlace): TabPlace {
  const file = place.finished ? 0 : trackIndexById(to.queue, from.queue.tracks[place.index]?.id);
  const at =
    file >= 0
      ? { index: file, positionInTrack: place.finished ? 0 : place.positionInTrack }
      : locate(to.queue.offsets, place.pos);
  return { ...place, ...at, pos: toBookPosition(to.queue.offsets, at.index, at.positionInTrack) };
}

/** A resume floor of `from` read onto `to`'s queue (`tabPlaceOnto`). */
function floorOnto(from: NowPlaying, to: NowPlaying, floor: FilePlaceAt): FilePlaceAt {
  const inFile = floor.position - (from.queue.offsets[floor.trackIndex] ?? 0);
  const place = { index: floor.trackIndex, positionInTrack: inFile, pos: floor.position };
  const at = tabPlaceOnto(from, to, { ...place, finished: false });
  return { position: at.pos, trackIndex: at.index };
}

/** The engine's record of `from` is `to`'s from here, the same book on another queue (the
 * commit of a source swap, `commitSourceSwap`: the download hot-swap, or a removal back onto the stream): its fault (`faultedBook`), a fault an ask
 * called off (`calledOff`: a late refusal brings it back there), and the ask standing, in the
 * same file, as the store's place moves (`ontoQueue`), and at `lost` for a file that queue
 * lacks. Left on `from` they would stand for nothing: a press would resume a faulted engine,
 * and a run off the asked file, one held for the listener's move included (`EngineAsk.held`),
 * would be taken as the book's place. */
function moveAsk(from: NowPlaying, to: NowPlaying, lost: { trackIndex: number; position: number }) {
  if (faultedBook === from) faultedBook = to;
  if (calledOff?.np === from) calledOff = { ...calledOff, np: to };
  moveLateTabSeek(from, to);
  const onto = (i: number) => trackIndexById(to.queue, from.queue.tracks[i]?.id);
  // The places the moves left go with the book (`staleSinceSeek` reads reports in `to`'s
  // order), by their files: none that queue lacks, and none at all for a target it lacks.
  if (seekLeft?.np === from) {
    const target = onto(seekLeft.to.trackIndex);
    const places = seekLeft.from
      .map((p) => ({ ...p, trackIndex: onto(p.trackIndex) }))
      .filter((p) => p.trackIndex >= 0);
    seekLeft =
      target >= 0 && places.length > 0
        ? { ...seekLeft, np: to, to: { ...seekLeft.to, trackIndex: target }, from: places }
        : null;
  }
  const ask = askedPlace;
  if (ask?.np !== from) return;
  const at = onto(ask.trackIndex);
  ask.np = to;
  ask.trackIndex = at >= 0 ? at : lost.trackIndex;
  if (at < 0) ask.position = lost.position;
  ask.before = ask.before >= 0 ? onto(ask.before) : -1;
  const seen = ask.elsewhere ? onto(ask.elsewhere.trackIndex) : -1;
  ask.elsewhere = ask.elsewhere && seen >= 0 ? { ...ask.elsewhere, trackIndex: seen } : null;
}

/**
 * The engine report `s` as an `error` at the asked place, when the engine went where the book
 * is not before it played on from the store's last ask (`askedPlace`): on to a later file from
 * an asked place inside its file, or to the end of the media short of the book's end
 * (`endsShortOfBook`), which would otherwise read as the book finished (the credits,
 * `finishBook`'s `finished: true` and Sync v2's `finish`). `'hold'` while a later file waits
 * for the listener's own move (`EngineAsk.held`): the report is not taken. Else null.
 *
 * `ended`: the engine reported the end of its media (`s` may read `loading`: an end while a
 * start shows its spinner). Such an end is a fault only from an ask inside its file: an ask at
 * a file's end, or at its start, can't land past a short measure.
 *
 * `prev` is the store's snapshot before `s`. Before the ask landed, a report still in the file
 * the store shows, when that is not the asked one, is from before the move (a native progress
 * tick or a Cast status sent before the seek or the track jump took): the ask stands, and
 * nothing ran off its file. So is one in the file of an ask this one replaced before the engine
 * reported it (a jump on, then a seek back, inside the engine's latency). Only until the engine
 * has moved `PLAYED_ON` seconds in that other file: it never took the move then (a seek it
 * refused, or a run off the asked file straight back into the one it came from), and the ask
 * stands no longer, or the engine's next file, minutes on, would read as a run off the asked
 * one. Once the ask landed, a later file is the engine's own, the one the store showed
 * included (a move back past a short measure runs on into it).
 * And an `ended` the engine already showed is no new end: the native and web services keep
 * their last state, so a seek or a track jump on a book that ended re-reports `ended` with the
 * place it asked for.
 */
function engineFault(
  np: NowPlaying,
  s: PlaybackSnapshot,
  prev: PlaybackSnapshot,
  ended: boolean,
): PlaybackSnapshot | 'hold' | null {
  const asked = askedPlace;
  if (asked?.np !== np) return null;
  if (s.trackIndex === asked.trackIndex) {
    // In the asked file: nothing ran off it (a report of a later file was from before).
    dropHeld(asked);
    const after = asked.landedAt !== null || Date.now() - asked.at >= ASK_SETTLE_MAX_MS;
    if (after && s.position >= asked.position + PLAYED_ON) {
      setAsk(null);
      return null;
    }
    if (after && s.position > asked.position + PLAYING_PAST) asked.playing = true;
  } else if (
    asked.landedAt === null &&
    (s.trackIndex === prev.trackIndex || s.trackIndex === asked.before)
  ) {
    const first = asked.elsewhere;
    if (first?.trackIndex !== s.trackIndex) {
      asked.elsewhere = { trackIndex: s.trackIndex, position: s.position };
    } else if (Math.abs(s.position - first.position) >= PLAYED_ON) {
      setAsk(null);
    }
    return null;
  }
  // From a file's start an engine can't run past its end (it measured the file at least that
  // long): only an ask inside a file can land past a short measure.
  const inside = asked.position > 0 && shortOfFileEnd(np.queue, asked.trackIndex, asked.position);
  const short =
    ended &&
    prev.state !== 'ended' &&
    (s.state === 'ended' || inside) &&
    endsShortOfBook(np.queue, s.trackIndex, s.position);
  // In the asked file at the end of its own measure, the asked place past it: the engine took
  // the move clamped there (Media3 on a VBR MP3 whose seek header measures it short), and from
  // there it can only run on into the next file. Told at once, paused or playing, landed or
  // not (Android reports a paused seek's clamped place once, inside the call), so nothing plays
  // into that file and the clamped place never shows. Not a landing at the asked place.
  const clamped =
    !short &&
    s.trackIndex === asked.trackIndex &&
    pastMeasure(np, asked.trackIndex, asked.position, s.duration) &&
    s.position >= s.duration - PLAYING_PAST &&
    s.position < asked.position - PLAYING_PAST;
  // A run already held was one while it played: a pause made during the wait never makes
  // its later file the place.
  const rolled =
    !short &&
    !clamped &&
    !asked.playing &&
    inside &&
    s.trackIndex > asked.trackIndex &&
    (asked.held !== null || wantsPlayback || startingPlayback);
  if (rolled) {
    const now = Date.now();
    const held = (asked.held ??= {
      report: s,
      timer: null,
      due: false,
      until: now + faultHoldMs(),
    });
    if (!held.due && now < held.until) return 'hold';
  } else if (!short && !clamped) {
    // Not a run off the asked file after all: a run held for one is called off.
    dropHeld(asked);
    // On into a later file from the end of the asked one: it played that out.
    if (s.trackIndex > asked.trackIndex) setAsk(null);
    return null;
  }
  // The clamp is the engine's own measure of the asked file, whatever its file's first report
  // or a move still out keep from the lengths (`noteEngineLength`): a press then reloads
  // nothing past it (`stuckPastMeasure`).
  if (clamped) noteEngineLength(np, s.trackIndex, s.duration);
  faultedBook = np;
  asked.faultShown = true;
  setAsk(null);
  return {
    ...s,
    state: 'error',
    ...shownAt(np, asked.trackIndex, asked.position, s),
  };
}

/** "The rest of this book isn't downloaded": the player stopped at the end of a download
 * that lacks the rest of its book. */
const partialEndNotice = lateListener();
const tellPartialEnd = partialEndNotice.tell;

/** Be told each time the player stops at the end of a download that lacks the rest of its
 * book (D3, fe#185), and of a stop nobody was told of yet. One listener; returns the
 * unsubscribe. */
export const onPartialDownloadEnd = partialEndNotice.on;

/** Be told when this tab gives way or its Cast receiver refuses the pause. */
export const onGaveWayToTab = gaveWayNotice.on;

/**
 * Another tab of the web player began playing on a connection while this tab, with a book
 * of that connection loaded, was not playing or gave way to it: since when (the earliest
 * such claim, ms). From then on this tab's place may be behind the one the tabs share (the
 * mirror of the last save, which every tab of a browser reads and writes), so:
 * - it saves nothing of its own (`persist`): its place dated now would be the newest there,
 *   over the other tab's;
 * - before it plays again it takes the shared place (`otherTabsPlace`), so the tabs are
 *   never at two places of one book.
 * Cleared once this tab plays (`claimPlaying`: the others follow it from here) and by a move
 * of the listener's own here (`userMoved`: the place they chose stands; every book switch
 * is one, and a book just loaded resumed from the shared place anyway).
 */
let otherTabPlayed: { connectionId: string; since: number } | null = null;
/** A paused follower cannot have played forward here while its JS was suspended. */
export const followsOtherTab = () => otherTabPlayed !== null;
/** The other tab's play this tab noted last (`giveWayTo`), by its tab and when it was asked
 * for: the same play claiming again as it goes on is not noted a second time, so it never
 * takes back a place the listener chose here since (`userMoved`). Forgotten when a book is
 * started (`switchBook`): that book's place is the shared one as it was at its load, and
 * the other tab plays on from there, so its next claim is noted afresh. `own`: this tab's
 * own play as it stood then (`playAskedAt`), which tells a tab still pausing for that play
 * (the engine's pause not reported yet) from one that has played again since. */
let notedPlay: { connectionId: string; tab: string; askedAt: number; own: number } | null = null;
/** The engine may be playing while this tab moves to another tab's place (`moveWhilePlaying`:
 * a play that began by itself, `catchUpPlaying`, or the answer of the tab that gave way,
 * `onGaveWayAnswer`): no span opens and nothing is saved meanwhile. Dropped by a book switch
 * (`switchBook`): the move was the previous book's. */
let catchingUp: Promise<void> | null = null;
/** Whether the loaded book's place is not to be saved: another tab has played since. */
const behindOtherTab = (np: NowPlaying) =>
  catchingUp !== null ||
  (otherTabPlayed !== null && sameConnection(otherTabPlayed.connectionId, np.connectionId));
/** The play this tab claimed last (`claimPlaying`), by when it was asked for (`askedAt`,
 * which every claim of the play carries: a play claims again on each move into `playing`):
 * an answer to it says where the tab that gave way stopped (`onGaveWayAnswer`). `since`:
 * when it was first claimed. `pos`: the whole-book place this play began at (the place of
 * another tab it took since, `adoptTabPlace`), which is what an answer is read against: by
 * the time one comes the tab has played on from there. */
let ownPlay: { connectionId: string; askedAt: number; since: number; pos: number } | null = null;
/** How long after a play's first claim a tab still takes the answer to it. The answer comes
 * within moments (the other tab pauses as it hears the claim); one later than this would
 * move a listener who has been listening here for seconds. */
export const GAVE_WAY_ANSWER_MS = 5_000;
/** Whether the loaded book's place is one the listener chose in this tab (an explicit
 * start, a move of their own: `userMoved`) with no other tab playing since: an answer never
 * moves it. Not one it resumed at or took from another tab. */
let placeChosen = false;
/** Places closer than this are one place: nothing moves for less. */
const SAME_PLACE_S = 2;

/** Where another tab left the loaded book: the track and the seconds into it, the
 * whole-book place (`pos`), and whether it finished the book there (then the start). */
type TabPlace = { index: number; positionInTrack: number; pos: number; finished: boolean };

/** A timed-out seek may report its target before its call settles, or after it on Cast.
 * `askedAt`: when the move was asked (`EngineAsk.at`). */
let lateTabSeek: {
  np: NowPlaying;
  place: TabPlace;
  confirmed: boolean;
  lastAt: number;
  askedAt: number;
  fail: () => boolean;
  timer: ReturnType<typeof setTimeout>;
} | null = null;

/** `np`'s move to another tab's place has not settled yet (`lateTabSeek`). */
const movingToTabPlace = (np: NowPlaying | null) => lateTabSeek !== null && lateTabSeek.np === np;

function clearLateTabSeek() {
  if (lateTabSeek) clearTimeout(lateTabSeek.timer);
  lateTabSeek = null;
}

/**
 * The place to take before this tab plays again, or null to stay: where the newest save of
 * the loaded book is (the mirror: what a fresh load of the book resumes from, by its file
 * when the queue holds it, fe#188), when a tab of this browser saved it after the other
 * tab's claim (`since`) and it is another place than the engine's (`SAME_PLACE_S`), earlier
 * or later: the other tab is the latest listening. Another device's record moves nothing
 * (that is the place reconcile's, which asks first), nor does another book's, which leaves
 * this book's record as it was.
 *
 * A book the other tab finished starts again from 0, as a fresh load of a finished book
 * does (`playBook`), unless this tab is at its end itself (`finished: false` leaves a
 * finished book where it is: the paused tab only shows the place).
 */
async function otherTabsPlace(
  since: number,
  opts?: { finished?: boolean },
): Promise<TabPlace | null> {
  const loaded = usePlayer.getState().nowPlaying;
  if (!loaded) return null;
  const moves = localMoves;
  const attempt = playAttempts;
  const wanted = wantsPlayback;
  const noted = notedPlay;
  // Under each id the connection goes by: a tab on the id another tab's identity migration
  // renamed it to (or from) saves the book under that one. The latest of them.
  const now = resolveConnectionId(loaded.connectionId);
  const ids = [...new Set([loaded.connectionId, now, legacyIdOf(now)])];
  const read = () =>
    Promise.all(
      ids.map(async (id) => {
        const saved = await readMirror(id, loaded.libraryId, loaded.path).catch(() => null);
        // By this device's clock: a server's row (this browser's own place read back) is
        // stamped by the server's, which may be ahead (fe#262).
        const at = saved ? await mirrorTimeOf(saved).catch(() => Number.NaN) : Number.NaN;
        return { saved, at };
      }),
    );
  // A hot-swap moving the file first (`swapHold`): its place is read once it lands. One
  // that began while the read was out reads again after it, since the other tab could have
  // paused or moved again while the download buffered.
  const before = swapHold?.nowPlaying === loaded ? swapHold : null;
  if (before && !(await waitForTabSwap(before))) return null;
  let reads = await read();
  const during = swapHold;
  if (during && during !== before && during.nowPlaying === loaded) {
    if (!(await waitForTabSwap(during))) return null;
    reads = await read();
  }
  let record: (typeof reads)[number]['saved'] = null;
  let savedAt = Number.NaN;
  for (const { saved, at } of reads) {
    if (saved && (record === null || Number.isNaN(savedAt) || at > savedAt)) {
      record = saved;
      savedAt = at;
    }
  }
  const { nowPlaying: np, snapshot, loadingBook } = usePlayer.getState();
  // Another book, a place not known yet (a load), or the listener moved meanwhile.
  if (
    !np ||
    !sameBook(np, loaded) ||
    loadingBook ||
    localMoves !== moves ||
    attempt !== playAttempts ||
    wanted !== wantsPlayback ||
    noted !== notedPlay
  )
    return null;
  if (!record || record.device_id !== (deviceId || cachedDeviceId())) return null;
  if (!(savedAt >= since)) return null;
  const stopped = { ...record, filePos: record.file_pos };
  const { trackIndex } = snapshot;
  const position = toBookPosition(np.queue.offsets, trackIndex, snapshot.position);
  const place = tabPlaceOf(np, { position, trackIndex }, stopped, opts);
  // A new save within the two-second tolerance still belongs to the other tab. If
  // this is our own last capture, the other tab may simply have played another book.
  if (
    !place &&
    !record.finished &&
    record.updated_at !== stampOfPausedPlace(contentKeyOf(np), record.position)
  ) {
    service?.forgetPauseAge?.();
  }
  return place;
}

/**
 * A place another tab stopped the loaded book at (`stopped`: its save, or its answer) as
 * the place for this tab to take, null when it is this tab's own (`here`, within
 * `SAME_PLACE_S`): by its file when the queue holds it (fe#188), else by its whole-book
 * seconds. A finished one is the start (`finished: false`: null, the book stays where it
 * is).
 */
function tabPlaceOf(
  np: NowPlaying,
  here: FilePlaceAt,
  stopped: { position: number; file?: string; filePos?: number; finished: boolean },
  { finished = true }: { finished?: boolean } = {},
): TabPlace | null {
  if (swapHold?.nowPlaying === np) return null;
  const { offsets, total } = np.queue;
  if (stopped.finished) {
    if (!finished || queueEndsBook(np.queue, here)) return null;
    return { index: 0, positionInTrack: 0, pos: 0, finished: true };
  }
  const saved = Math.max(0, total > 0 ? Math.min(stopped.position, total) : stopped.position);
  const at =
    (stopped.file !== undefined
      ? filePlaceIn(np.queue, np.libraryId, stopped.file, stopped.filePos ?? 0)
      : null) ?? locate(offsets, saved);
  const pos = toBookPosition(offsets, at.index, at.positionInTrack);
  if (!Number.isFinite(pos) || Math.abs(pos - here.position) <= SAME_PLACE_S) return null;
  return { ...at, pos, finished: false };
}

/**
 * The loaded book is at `place` from here (`otherTabsPlace`), as a book just loaded is at
 * its resume place: the resume floor is that place, and the next span begins there as a
 * `resume` (a `restart` with the `unfinish` owed, for a book the other tab finished). Not a
 * move of the listener's own, so no listening event says they moved (`moveListeningSpan`):
 * the server never reads the place this tab was at as chosen. The place reconcile still
 * counts it (`localMoves`): a check out meanwhile stands back.
 */
function adoptTabPlace(np: NowPlaying, place: TabPlace) {
  // This place came from the other tab. Only its pause age would apply here.
  service?.forgetPauseAge?.();
  resumeFloor = { position: place.pos, trackIndex: place.index };
  localMoves++;
  nextStart = place.finished ? 'restart' : 'resume';
  // Begun at a place this tab did not play on to: never read as play gone on past a file
  // of unknown length from this tab's last span (`playsOnBehind`), a `jump`.
  lastSpanEnd = null;
  unfinishDue = place.finished && usesListeningSync(np.connectionId);
  placeChosen = false;
  if (ownPlay) ownPlay.pos = place.pos;
}

/**
 * Move the loaded book to `place`, where another tab left it (`adoptTabPlace`): the engine
 * seeks there, which the Undo jump chip sees as any jump (`jump-undo.ts`), so the way back
 * is offered. A refusal stops playback at the requested place for Retry. An unanswered
 * seek releases the play after `TAB_MOVE_MAX_MS`. Nothing from the old place is published
 * while the move can still land. At `ASK_SETTLE_MAX_MS` an unconfirmed place requires Retry.
 */
async function moveToTabPlace(svc: PlaybackService, place: TabPlace): Promise<TabPlace | null> {
  const { nowPlaying: np, snapshot } = usePlayer.getState();
  if (!np || swapHold?.nowPlaying === np) return null;
  const before = { resumeFloor, nextStart, unfinishDue, lastSpanEnd };
  const play = ownPlay;
  const playPos = play?.pos;
  adoptTabPlace(np, place);
  const moves = localMoves;
  let seek: Promise<void> | undefined;
  const ask = askEngineTo(np, place.index, place.positionInTrack);
  const attempt = playAttempts;
  const noted = notedPlay;
  const timeout = new Error('the move did not settle');
  // `book` and `at`: the book the move is of now and its place there, which a download
  // hot-swap's commit moves onto its queue (`moveAsk` while the move is out, then
  // `moveLateTabSeek` for the late move, `lateTabSeek`).
  const current = (book = np) =>
    usePlayer.getState().nowPlaying === book &&
    moves === localMoves &&
    ask.seq === askSeq &&
    attempt === playAttempts &&
    noted === notedPlay;
  const refused = (book = np, at = place): boolean => {
    if (!current(book)) return false;
    // The engine stayed at the old place. Show the shared place for Retry and ignore
    // reports from the old one, as for a seek clamped by a short file.
    dropListening();
    clearPlaybackIntent();
    stopSaveLoop();
    adoptTabPlace(book, at);
    const snapshot = usePlayer.getState().snapshot;
    pauseFaultedEngine(svc, book, snapshot.state);
    usePlayer.setState({
      snapshot: {
        ...snapshot,
        state: 'error',
        ...shownAt(book, at.index, at.positionInTrack, snapshot),
      },
    });
    void persist();
    return true;
  };
  try {
    seek = engineTakes(
      ask,
      Promise.resolve(
        place.index === snapshot.trackIndex
          ? svc.seekTo(place.positionInTrack, place.index)
          : svc.skipToTrack(place.index, place.positionInTrack),
      ),
    );
    await withTimeout(seek, TAB_MOVE_MAX_MS, timeout);
    return localMoves === moves && usePlayer.getState().nowPlaying === np ? place : null;
  } catch (e) {
    console.warn('[player] could not take the place another tab left', e);
    withdrawAsk(ask);
    // A download hot-swap committed while the move was out took the ask onto its book
    // (`moveAsk`): the place, the floor before the move and a late landing go with it.
    const book = ask.np;
    const swapped = book !== np;
    const at = swapped ? tabPlaceOnto(np, book, place) : place;
    if (e !== timeout) {
      refused(book, at);
      return null;
    }
    // Not once the listener moved or another book started meanwhile: the floor is theirs.
    if (current(book)) {
      resumeFloor = swapped ? floorOnto(np, book, before.resumeFloor) : before.resumeFloor;
      nextStart = before.nextStart;
      unfinishDue = before.unfinishDue;
      lastSpanEnd = before.lastSpanEnd;
      if (play && playPos !== undefined) play.pos = playPos;
      // Given up on, not refused: the seek may still land (a refused one never does).
      if (seek) {
        // Whether the book was held in error at the place (not once the move went stale).
        const fail = (): boolean => {
          if (lateTabSeek !== late) return false;
          // Confirmed and playing on from the place: it landed, never an error.
          if (playedOnFromLateTabPlace(late)) {
            adoptLateTabPlace(late);
            return false;
          }
          clearLateTabSeek();
          return refused(late.np, late.place);
        };
        const timer = setTimeout(fail, Math.max(0, ask.at + ASK_SETTLE_MAX_MS - Date.now()));
        const late = {
          np: book,
          place: at,
          confirmed: false,
          lastAt: Date.now(),
          askedAt: ask.at,
          fail,
          timer,
        };
        lateTabSeek = late;
        void seek.then(() => {
          if (lateTabSeek !== late) return;
          late.confirmed = true;
          landTabPlaceLate();
        }, fail);
      }
    }
    return null;
  }
}

/**
 * A move to another tab's place lands after it was given up (`TAB_MOVE_MAX_MS`): the engine
 * is at that place after all, so the book is at it as a move that landed in time leaves it
 * (`adoptTabPlace`). The listening and its saves can begin from there. An overdue
 * engine report checks the ten-second deadline even when the browser throttled the timer.
 *
 * Not once the listener moved or the store asked the engine elsewhere (either clears
 * `lateTabSeek`; Stay does not, `chooseLoadedPlace`), another book started or another such
 * move began meanwhile (`catchingUp`), nor when the engine is not at the place (a queue
 * replaced under the seek). `'unconfirmed'`:
 * the report reached the place by playing on from `prev`, which is no landing yet; the report
 * handler runs its tick after this report settles.
 */
function landTabPlaceLate(prev?: PlaybackSnapshot) {
  const late = lateTabSeek;
  if (!late || catchingUp) return;
  const { np, place } = late;
  const { nowPlaying, snapshot, loadingBook } = usePlayer.getState();
  if (nowPlaying !== np || loadingBook) return;
  const now = Date.now();
  const elapsed = Math.max(0, now - late.lastAt) / 1000;
  late.lastAt = now;
  if (!atLateTabPlace(np, snapshot.trackIndex, snapshot.position)) {
    // Only a refusal that held the book in error replaces this report. A stale move just
    // ends, and the report (a play, the book's end) is taken as any other.
    if (now - late.askedAt >= ASK_SETTLE_MAX_MS || snapshot.state === 'ended') {
      return late.fail() ? 'failed' : undefined;
    }
    return;
  }
  // Until the call or the receiver confirms it, only a discontinuity is a landing.
  // Simply playing up to the target of a seek that never took must keep that listening.
  if (!late.confirmed && prev) {
    const step = place.pos - toBookPosition(np.queue.offsets, prev.trackIndex, prev.position);
    const played = isPlayingState(prev.state) ? elapsed * prev.rate : 0;
    if (step >= -SAME_PLACE_S && step <= played + SAME_PLACE_S) return 'unconfirmed';
  }
  adoptLateTabPlace(late);
}

/** The late move `late` landed (`landTabPlaceLate`, `playedOnFromLateTabPlace`): the book is
 * at its place, and the listening and its saves begin there. */
function adoptLateTabPlace(late: NonNullable<typeof lateTabSeek>) {
  const { np, place } = late;
  clearLateTabSeek();
  dropListening();
  adoptTabPlace(np, place);
  // Save this landing now. An overdue tick on this report would immediately cut the
  // resume we are opening and turn its first real listening into a continuation.
  void persist();
  rebase(saveLoop);
  rebase(placeLoop);
  if (!isPlayingState(usePlayer.getState().snapshot.state)) return;
  beginHistory();
  openListeningSpan(endAt(np, place.index, place.positionInTrack) ?? undefined);
}

/**
 * At its deadline, whether the confirmed late move `late` (its call resolved, or the receiver
 * told the place) landed although no report came within `SAME_PLACE_S` of its place: the
 * book plays on from there, ahead of the place by no more than it could have played since
 * the move was asked. With sparse reports (a hidden tab's) the first one after the landing
 * can be past the place, and the book, playing at the right place, was held in error.
 */
function playedOnFromLateTabPlace(late: NonNullable<typeof lateTabSeek>): boolean {
  const { nowPlaying, snapshot, loadingBook } = usePlayer.getState();
  if (!late.confirmed || catchingUp || loadingBook || nowPlaying !== late.np) return false;
  if (!isPlayingState(snapshot.state)) return false;
  const pos = toBookPosition(late.np.queue.offsets, snapshot.trackIndex, snapshot.position);
  const ahead = pos - late.place.pos;
  const playable = (Math.max(0, Date.now() - late.askedAt) / 1000) * snapshot.rate;
  return ahead >= -SAME_PLACE_S && ahead <= playable + SAME_PLACE_S;
}

function atLateTabPlace(np: NowPlaying, index: number, position: number) {
  const late = lateTabSeek;
  return (
    late?.np === np &&
    index === late.place.index &&
    Math.abs(position - late.place.positionInTrack) <= SAME_PLACE_S
  );
}

/** How long a move to another tab's place is waited for (`moveToTabPlace`). A seek that
 * never settled left `catchingUp` set, and with it no span, history or save until a book
 * switch (fe#262). Past this deadline, a fresh answer can take over. The shared place
 * stays protected until a late landing or the engine's final settle deadline. */
const TAB_MOVE_MAX_MS = 5_000;

/** Take the place the tabs share for the loaded book, when it is another one than the
 * engine's (`otherTabsPlace`, `moveToTabPlace`). Resolves the place taken, else null. */
async function catchUpWithOtherTab(
  svc: PlaybackService,
  since: number,
  opts?: { finished?: boolean },
): Promise<TabPlace | null> {
  const place = await otherTabsPlace(since, opts).catch(() => null);
  return place ? moveToTabPlace(svc, place) : null;
}

/**
 * Run `move` (to another tab's place) in a tab whose engine may be playing: no span opens
 * and nothing is saved until it is over (`catchingUp`), then, playing, its listening (the
 * span, the history) begins at the place taken, else where the engine is. Resolves once
 * over.
 */
function moveWhilePlaying(move: () => Promise<TabPlace | null>): Promise<void> {
  const np = usePlayer.getState().nowPlaying;
  const moves = localMoves;
  const moving: Promise<void> = Promise.resolve()
    .then(() => {
      const now = usePlayer.getState().nowPlaying;
      return np && now && sameBook(now, np) && localMoves === moves ? move() : null;
    })
    .then((place) => {
      if (catchingUp !== moving) return; // a later move took over: its end opens the span
      catchingUp = null;
      const { nowPlaying: np, snapshot } = usePlayer.getState();
      if (!np || !isPlayingState(snapshot.state)) return;
      beginHistory();
      openListeningSpan(
        place ? (endAt(np, place.index, place.positionInTrack) ?? undefined) : undefined,
      );
    });
  catchingUp = moving;
  return moving;
}

/**
 * The engine began playing by itself (the OS media controls; nothing in the page was
 * pressed) in a tab another tab has played past: it moves to that tab's place as it plays,
 * and its listening begins there, not at the place it left.
 */
function catchUpPlaying(svc: PlaybackService, since: number) {
  void moveWhilePlaying(() => catchUpWithOtherTab(svc, since));
}

/**
 * The tab that gave way to this tab's play says where it stopped (`GaveWay`). This tab
 * began from the shared save, which that tab made up to 15 s before it stopped (`placeLoop`),
 * so it moves on to the place the listener really was: the listening begun at the older
 * place is dropped (its span and history: nothing is recorded for a stretch nobody chose
 * to hear twice) and begins again at the place taken, as a `resume`, with no event that
 * says the listener moved. The place is saved at once.
 *
 * The answer is to a play, whichever of its claims the other tab heard: matched on when
 * the play was asked for (`askedAt`), never on one claim's `sentAt`, which the play's next
 * move into `playing` (a buffer moments after it began) would have replaced before the
 * answer crossed back.
 *
 * Ignored: an answer to an older play than this tab last claimed, or one that
 * comes later than `GAVE_WAY_ANSWER_MS` after the play's first claim; another connection's
 * or another book's; while a book
 * loads; when the listener chose the place here (`placeChosen`: an explicit start, a seek
 * since); when yet another tab plays by now (this tab is behind it); a place within
 * `SAME_PLACE_S` of the one this play began at; and a finished one (the book is not started
 * again under a listener who is hearing it: the next resume reads the save).
 */
function onGaveWayAnswer(answer: GaveWay) {
  // Still moving to the shared place (`catchUpPlaying`): read against where that lands.
  if (catchingUp) {
    void catchingUp.then(() => onGaveWayAnswer(answer));
    return;
  }
  const svc = service;
  const play = ownPlay;
  const { nowPlaying: np, loadingBook } = usePlayer.getState();
  if (!svc || !play || !np || loadingBook) return;
  // Its tab may name the id the identity migration moved the connection from, or to.
  if (answer.askedAt !== play.askedAt || !sameConnection(answer.connectionId, play.connectionId))
    return;
  if (Date.now() - play.since > GAVE_WAY_ANSWER_MS) return;
  if (resolvedKeyOf(np) !== resolvedKeyOf(answer) || placeChosen || behindOtherTab(np)) return;
  // Against where this play began, not where it has played to since. If a different
  // file order is loading, compare and follow the answer on the committed queue.
  const began: FilePlaceAt = { position: play.pos, trackIndex: -1 };
  if (swapHold?.nowPlaying !== np && !tabPlaceOf(np, began, answer, { finished: false })) return;
  const attempt = playAttempts;
  const moves = localMoves;
  void moveWhilePlaying(async () => {
    const hold = swapHold;
    if (hold?.nowPlaying === np && !(await waitForTabSwap(hold))) return null;
    const now = usePlayer.getState().nowPlaying;
    if (
      !now ||
      !sameBook(now, np) ||
      ownPlay !== play ||
      localMoves !== moves ||
      playAttempts !== attempt ||
      otherTabPlayed ||
      placeChosen ||
      Date.now() - play.since > GAVE_WAY_ANSWER_MS
    )
      return null;
    const place = tabPlaceOf(now, began, answer, { finished: false });
    if (!place) return null;
    dropListening();
    return moveToTabPlace(svc, place);
  }).then(() => void persist());
}

/** Forget the listening begun where the engine was (the open span, stored or not, and the
 * history's start): no event, as if it had not begun. */
function dropListening() {
  historyStart = null;
  if (!span) return;
  span = null;
  void storeOpenSpan(null);
}

let showingPlace: { np: NowPlaying; done: Promise<unknown>; again: boolean } | null = null;

/** A visible, paused tab follows saves to the shared mirror (`save`). During a slow move, read
 * again once it lands. The next play also looks again. A finished book stays where it is.
 * Not save by save in a transcoded file: its seek requests a new transcode (`service.web.ts`),
 * and at the token's cap the server gives that request the oldest stream of the same file,
 * the playing tab's (`tokenHoldToTake`). It moves on its return or its next play. */
export function showOtherTabsPlace({ save = false }: { save?: boolean } = {}): void {
  const { snapshot, nowPlaying: np } = usePlayer.getState();
  if (!service || !np || !otherTabPlayed) return;
  if (!sameConnection(otherTabPlayed.connectionId, np.connectionId)) return;
  if (wantsPlayback || (snapshot.state !== 'paused' && snapshot.state !== 'ready')) return;
  if (save && np.queue.tracks[snapshot.trackIndex]?.transcoded) return;
  if (showingPlace?.np === np) {
    showingPlace.again = true;
    return;
  }
  const done = catchUpWithOtherTab(service, otherTabPlayed.since, { finished: false });
  const showing = { np, done, again: false };
  showingPlace = showing;
  void done.finally(() => {
    if (showingPlace !== showing) return;
    showingPlace = null;
    if (showing.again && !isAway()) showOtherTabsPlace();
  });
}

/** Surface an `error` if we wanted to play but haven't reached `playing` within the
 * grace - a dead/stalled stream then offers a retry instead of an endless spinner. The
 * watchdog is armed by the play/retry actions (and by a mid-playback stall's `loading`),
 * NOT by trying to interpret the native bridge's noisy resume/retry event stream - so no
 * event ordering can prevent it from firing. Idempotent: one fixed window per attempt;
 * only reaching `playing` (or a user pause/stop) cancels it. The fire test is simply
 * "not playing", so it doesn't matter what transient state the bridge left us in. Lives
 * in shared JS so iOS, Android and web behave identically. A timer is not enough on its
 * own: Android pauses JS timers while the activity is paused, so it is an `engineTimeout`,
 * which every engine event checks too (fe#158). */
function armStallWatchdog() {
  if (stallTimer) return;
  stallTimer = engineTimeout(fireStallWatchdog, STALL_GRACE_MS);
}

function fireStallWatchdog() {
  cancelStallWatchdog();
  if (!wantsPlayback) return; // attempt abandoned (user paused/stopped)
  // A play asked from outside while the engine's book is being adopted (the car, a headset or
  // a resumption started another book): the adoption takes it as its own asked play, or gives
  // up and leaves it to this watchdog, armed again. Stopped now, it was that other book that
  // was paused, as the store's.
  if (adopting.length > 0 && outsidePlay) {
    armStallWatchdog();
    return;
  }
  const { snapshot } = usePlayer.getState();
  if (snapshot.state === 'playing') {
    // We made it. An attempt begun on a book already playing (the hot-swap's load) that
    // never left `playing` (its load failed, the stream plays on) had no transition to
    // end its start window: it ends here, or a later lock-screen pause would read as
    // still connecting.
    startingPlayback = false;
    return;
  }
  // A play asked from outside of another book the service started, never adopted (its
  // adoption gave up): the engine's reports since the play was asked were that book's.
  // Nothing of the store's book was heard, so it stands where it was when the play was asked
  // (shown there, and reloaded there by a Retry) and no place is written: that one was saved
  // as it stopped, and saved again it would be dated now. Unless the listener moved the book
  // since, or its queue is another by now (the download hot-swap: the place is of the queue
  // it was read in).
  const asked = outsidePlay;
  const stood = stoodWhenAsked();
  clearPlaybackIntent();
  if (stood) {
    const { trackIndex, position, duration } = stood;
    usePlayer.setState({
      snapshot: { ...snapshot, state: 'error', trackIndex, position, duration },
    });
    stopSaveLoop();
  } else {
    usePlayer.setState({ snapshot: { ...snapshot, state: 'error' } });
    haltAndPersist();
  }
  // The engine plays another book now (`reportedOtherBook`: the car or a resumption started it
  // while this book still loaded or stalled), with no play from outside followed: this book's
  // attempt is over, and that book plays on for the car sync to adopt. Paused here, it was the
  // car's play that stopped.
  if (!asked && engineHoldsAnother()) return;
  // The engine stops waiting to play too: left buffering, it would start on its own once the
  // server answered again, with the listener told playback had stopped. Only a press (Retry,
  // play, the car, a headset) plays from here. Its report of the pause is held by the error,
  // and so is a `playing` it sent before the pause reached it (`pauseFenceUntil`). Not a
  // move asked to play on (`seekPlayOn`): it plays once it lands.
  if (holdStalledSeek()) return;
  stopStalledEngine();
}

/** Stop an engine left waiting to play after the watchdog's error: its reports until the
 * pause lands are fenced (`pauseFenceUntil`). */
function stopStalledEngine() {
  pauseFenceUntil = Date.now() + STALL_PAUSE_FENCE_MS;
  void service?.pause().catch(() => undefined);
}

/**
 * The book plays on from a move the listener asked for (a chapter or bookmark row's Play while
 * it plays, `usePlayBook`): a stall of that move into the watchdog's error leaves the engine
 * waiting, so it plays once the move lands (the web reports the seek done at the ask, before
 * the stall), and the `playing` it reports ends the error (`errorHeld`). Until `SEEK_PLAY_ON_MS`
 * after the ask; after that, or once the listener moves or presses play again, it is stopped
 * like any stall. Over at the next `playing`. Call it once the move was asked for.
 */
export function playOnThroughStall(): void {
  endSeekPlayOn(false);
  const np = usePlayer.getState().nowPlaying;
  if (!np) return;
  const timer = setTimeout(() => endSeekPlayOn(true), SEEK_PLAY_ON_MS);
  seekPlayOn = { np, moves: localMoves, timer, holding: false };
}

/** The listener paused, or the sleep timer ran out, while a move asked to play on was on its way
 * (`playOnDue`) or held in its stall (`seekPlayOn`): an engine held so is stopped now, or it would
 * start playing once the move lands, with nothing in the store asking it to (`pause` no-ops on an
 * error). Also notes the pause, for `retry` (`pausedAttempt`) and the end of the book
 * (`pausedSincePlay`). */
export function stopPlayOnThroughStall(): void {
  playOnStops++;
  pausedAttempt = playAttempts;
  pausedSince = true;
  endSeekPlayOn(true);
}

/** Taken as a play-on begins (a chapter or bookmark row's Play, or past a partial download's end,
 * `playOnPastPart`): whether it still plays on, which no pause or stop since ended. A Cast
 * receiver answers the move only once it took the file, and the pause pressed meanwhile is the
 * later ask. */
export function playOnDue(): () => boolean {
  const stops = playOnStops;
  return () => stops === playOnStops;
}

/** The watchdog fired on the move asked to play on (`seekPlayOn`), the same book and no move
 * since: the stop waits for that move's time to be up. Whether it holds. */
function holdStalledSeek(): boolean {
  const held = seekPlayOn;
  if (held?.np !== usePlayer.getState().nowPlaying || held.moves !== localMoves) {
    endSeekPlayOn(false);
    return false;
  }
  held.holding = true;
  return true;
}

/** The move asked to play on is over (`seekPlayOn`). `stop`: an engine it held waiting in
 * the error of its book is stopped now, as the watchdog would have. */
function endSeekPlayOn(stop: boolean) {
  const held = seekPlayOn;
  if (!held) return;
  seekPlayOn = null;
  clearTimeout(held.timer);
  if (stop && held.holding && errorHeld() && usePlayer.getState().nowPlaying === held.np) {
    stopStalledEngine();
  }
}

/** Where the store's book stood when the play followed from outside was asked (`outsidePlay`),
 * once that play is another book's (`other`), else null: null too once the listener moved the
 * book since, or its queue is another by now (the download hot-swap: the place is of the queue
 * it was read in). */
function stoodWhenAsked(): PlaybackSnapshot | null {
  if (!outsidePlay?.other) return null;
  const { np, moves, snapshot } = outsidePlay;
  return moves === localMoves && np === usePlayer.getState().nowPlaying ? snapshot : null;
}

/**
 * The engine was asked to play (Android: its playWhenReady turned on), told before the state
 * that comes with it. One the store asked for is already followed (`wantsPlayback`). One from
 * outside the app (the car, a headset, the notification) after playback stopped in `error` is
 * followed from here like a press in the app: `loading`, the stall watchdog, and `error`
 * ("Playback stopped") with the engine paused again when it never plays. Unfollowed, its
 * `loading` was held by the error, so it could hang with nothing said, or start whenever the
 * server answered. Not while a start of the store's is on its way (it owns the next play; one
 * turned off meanwhile is turned on again), nor
 * for a faulted engine (stopped again as it plays) or a book whose place could not be looked up
 * (its engine holds nothing of it). A play of another book the service started (Android: the
 * car, a resumption) is adopted as that book's asked play (the car sync's `checkLoadedBook`),
 * and this attempt's watchdog never stops it while the adoption is under way. Until that
 * adoption lands the engine's reports are held (`engineIsAnothers`), and one that is never
 * adopted is stopped by the watchdog, the store's book where it stood and nothing saved.
 * Any of them is the listener's press (`playPressed`), but the sleep timer's shake
 * (`resumeOtherBook`): a start still looking its book up ends. One
 * asked while the store's book stands still (paused, not in error) is not followed: the
 * engine plays by itself, and its reports say whose book it is (`reportedOtherBook`).
 */
function playAskedFromOutside() {
  const byItself = Date.now() - otherPlayedAt < OTHER_PLAY_TOLD_MS;
  otherPlayedAt = 0;
  if (wantsPlayback) return;
  // A start turned off while its load is on its way, by a pause out there too
  // (`hearOutsidePresses`): this turns it on again, as a press in the app does. Not the car's: the
  // play its own load brings (`StartOnItsWay.car`) is no press, and would sound over the pause.
  const start = pressableStart();
  if (service && start?.play === false && !start.car && !byItself) {
    quietly(pressDuringStart(service, start, undefined, true));
    return;
  }
  const { snapshot, nowPlaying, loadingBook } = usePlayer.getState();
  // A press on the loaded book (one whose place could not be looked up has nothing to play).
  const pressed = !byItself && !!nowPlaying && !loadingBook && !resumeLookupFailed;
  if (pressed) playPressed();
  // That press ended a start still looking its book up; one whose load is on its way stands.
  const startStands = startsInFlight > 0 && (!pressed || startOnItsWay !== null);
  if (startStands || resumeLookupFailed || loadedFaulted()) return;
  if (!nowPlaying || loadingBook || snapshot.state !== 'error') return;
  beginPlaybackAttempt();
  outsidePlay = {
    np: nowPlaying,
    snapshot,
    moves: localMoves,
    speedSets: localSpeedSets,
    other: false,
  };
}

/** A play asked for at `askedAt`: what the engine reports next is of it, not of a stalled
 * attempt's pause, and a rival tab's claim is weighed against this press. Shared by the
 * store's own starts and an OS-controls play the engine starts by itself. */
function notePlayAsked(askedAt: number, intent: typeof playIntent) {
  pauseFenceUntil = 0;
  pausedSince = false;
  playAttempts++;
  cancelTabSwapMoves();
  playAskedAt = askedAt;
  playIntent = intent;
}

/** Begin a playback attempt: we intend to play, we're "connecting" until the engine
 * reaches `playing`, and the stall watchdog is ticking from now (a dead/slow-to-start
 * stream surfaces an error after the grace, matching the old native behavior). */
function beginPlaybackAttempt(askedAt = Date.now(), intent: typeof playIntent = 'page') {
  endSeekPlayOn(false);
  outsidePlay = null;
  notePlayAsked(askedAt, intent);
  wantsPlayback = true;
  startingPlayback = true;
  armStallWatchdog();
}

function cancelStallWatchdog() {
  stallTimer?.cancel();
  stallTimer = null;
}

/** Abandon the playback attempt/intent - the inverse of `beginPlaybackAttempt`. Shared
 * by every path that settles into not-playing (user pause/stop, the engine's terminal
 * states, the watchdog firing, a failed resume lookup) so no site can forget a piece
 * of the intent state. */
function clearPlaybackIntent() {
  playIntent = null;
  wantsPlayback = false;
  startingPlayback = false;
  cancelTabSwapMoves();
  outsidePlay = null;
  cancelStallWatchdog();
}

/** Whether a pause was asked for since the last play: read as a book ends, so one that landed
 * just as its last file did keeps the next book from starting by itself (fe#681). */
export const pausedSincePlay = () => pausedSince;

/** Start the engine. The browser's autoplay refusal (web, no user gesture yet: a cold
 * `/player` deep link) is a plain pause, not a failure: drop the intent (so the stall
 * watchdog never turns it into `error`) and settle on `paused`, so the play button comes
 * back and a press (the gesture it wanted) plays. Every other failure rejects as a
 * `PlaybackStartError` saying why (`startFailure`).
 *
 * Not started at all (false) when this tab gave way to another tab's play since the play
 * was asked for (`giveWayTo`, while a start or a Retry was loading): loaded here, played
 * there. The loaded tab can take over on its next Play press.
 *
 * Nor played when its engine faulted while it loaded (`engineFault`): the error stands, and the
 * start goes on as one that played (true), so the error is what the listener sees. */
async function startEngine(svc: PlaybackService): Promise<boolean> {
  if (yieldedAttempt === playAttempts) return false;
  if (loadedFaulted()) return true;
  try {
    await svc.play();
  } catch (err) {
    if (!(err instanceof AutoplayBlockedError)) throw startFailure(err);
    clearPlaybackIntent();
    const { snapshot } = usePlayer.getState();
    usePlayer.setState({ snapshot: { ...snapshot, state: 'paused' } });
  }
  return true;
}

/** A failed start as the listener is told it: the loaded book streams from a server known
 * to be unreachable (`offline`, whatever the engine said; a downloaded book needs no
 * server), else the engine's own reason (the web engine's `audio`), else `unknown`. */
function startFailure(err: unknown): PlaybackStartError {
  const np = usePlayer.getState().nowPlaying;
  const connectionId = np?.connectionId;
  const reason =
    np && !isReachable(np.connectionId) && !downloadedEntryOf(np)
      ? 'offline'
      : err instanceof PlaybackStartError
        ? err.reason
        : 'unknown';
  return new PlaybackStartError(reason, { cause: err, connectionId });
}

/** `startEngine` for a press on a book already loaded (play/pause, Retry): a failure shows
 * where the book is (the engine's error state: the Retry button and its error line, or
 * the stall watchdog's), so it is logged, not thrown at a caller with nothing to add. */
async function startLoadedEngine(svc: PlaybackService): Promise<void> {
  try {
    await startEngine(svc);
  } catch (err) {
    console.warn('[player] could not start playback', err);
  }
}

/** Mark the start of a listening span when playback begins. */
function beginHistory() {
  if (historyStart) return;
  // Not from a place on its way to another tab's, as no span opens from one
  // (`openListeningSpan`): the listening begins where the move lands (`moveWhilePlaying`).
  if (catchingUp || lateTabSeek) return;
  const player = usePlayer.getState();
  if (!player.nowPlaying) return;
  historyStart = {
    position: selectBookPosition(player),
    at: Date.now(),
    sync: usesListeningSync(player.nowPlaying.connectionId),
  };
}

/** Record the listening span (from→to over the elapsed time) when playback
 * stops, ignoring brief spans. `leaving`: the page is going or hiding (web), so nothing
 * on screen shows the span. On web every span goes as a keepalive request: a hard
 * navigation pauses the audio before `pagehide`, so the span that pause ends is posted
 * from a page that is going, and a plain request was aborted with it ("failed to save
 * listening span", v2.5.1 PLAYER-14). A span is far below keepalive's 64 KB. */
function endHistory({ leaving = false }: { leaving?: boolean } = {}) {
  const start = historyStart;
  historyStart = null;
  if (!start || Date.now() - start.at < MIN_HISTORY_MS) return;
  const player = usePlayer.getState();
  const np = player.nowPlaying;
  if (!np) return;
  // The book named's own server, as it is signed in now (a re-pair changes the token), as
  // `persist` reads it: during a switch, the book still named, the previous one.
  const api = resolveClient(np.connectionId);
  if (!api) return;
  // Listening spans are best-effort; don't fire at a server we know is unreachable
  // (reachability is per-connection, so key it on the playing book's own server).
  if (!isReachable(np.connectionId)) return;
  // A server taking listening events has them already (the spans above), when it took
  // them from the listening's start (`tickListeningSpan` ends a PUT path's history where a
  // span opens) and still does (not rolled back since).
  if (start.sync && usesListeningSync(np.connectionId)) return;
  void api
    .addHistory(
      np.libraryId,
      np.path,
      {
        from_pos: start.position,
        to_pos: selectBookPosition(player),
        started_at: new Date(start.at).toISOString(),
        ended_at: new Date().toISOString(),
      },
      { keepalive: leaving || Platform.OS === 'web' },
    )
    .then(() => {
      // Not for a span posted as the page hides or goes: nothing on screen shows it, and
      // coming back reads every query again (`refreshAfterResume`), so a hidden tab that
      // splits its span at each switch doesn't refetch the history each time.
      if (!leaving)
        void queryClient.invalidateQueries({ queryKey: qk.historyAll(np.connectionId) });
    })
    .catch((err) => {
      noteFailure(np.connectionId, err); // a check, not a down mark, for one lost span
      console.warn('[history] failed to save listening span', err);
    });
}

/**
 * Web: the listening span when the page goes or hides, sent with a keepalive request that
 * outlives the page (PLAYER-03: closing a playing tab lost the span, which was only written
 * on pause or stop). `pagehide` (closed, reloaded, navigated off) ends it; `hidden` (a
 * phone's browser may close a tab with no `pagehide`) splits it, once it is long enough to
 * keep, playing on into a new span, so a background tab is still recorded. One post per
 * span: ending it clears it first.
 */
export function flushHistoryOnHide(final: boolean): void {
  // Sync v2: the page going closes the span and sends what waits with keepalive; hiding
  // cuts it (a phone's browser may close a hidden tab with no `pagehide`).
  if (final) closeSpanOnPageHide();
  else cutListeningSpanNow();
  if (!historyStart) return;
  if (!final && Date.now() - historyStart.at < MIN_HISTORY_MS) return;
  endHistory({ leaving: true });
  if (!final && isPlayingState(usePlayer.getState().snapshot.state)) beginHistory();
}

/** Listens for the page going (`flushHistoryOnHide`) on `win`/`doc`; returns the stop. */
export function watchPageHide(
  win: Pick<Window, 'addEventListener' | 'removeEventListener'>,
  doc: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>,
): () => void {
  const onPageHide = () => flushHistoryOnHide(true);
  const onVisibility = () => {
    if (doc.visibilityState === 'hidden') flushHistoryOnHide(false);
  };
  win.addEventListener('pagehide', onPageHide);
  doc.addEventListener('visibilitychange', onVisibility);
  return () => {
    win.removeEventListener('pagehide', onPageHide);
    doc.removeEventListener('visibilitychange', onVisibility);
  };
}
if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof document !== 'undefined') {
  watchPageHide(window, document);
}

/**
 * The switch to another book, as `playBook` and `adoptLoaded` both make it, BEFORE
 * `nowPlaying` changes: the previous book's listening span flushed, its stall timer dropped
 * and its periodic save loop stopped (otherwise its tick, or the engine's continued ticks
 * after an early return, would map the OLD engine position through the NEW book's queue and
 * persist it under the new book's path, corrupting its progress; the loop restarts on the
 * engine's next `playing` transition for the new book), counted as the listener's own move,
 * and the retry request taken. Nothing holds the new book's client: each save and span reads
 * its book's connection as it is then (`persist`, `endHistory`), so a re-pair's new token is
 * the one sent, and a downloaded book whose connection is gone saves only this device's
 * record until it is back.
 */
function switchBook(request: PlayRequest) {
  endHistory();
  closeListeningSpan();
  // The next book's first span begins as its start says (`playBook`), an adopted one's as a
  // resume, never as play gone on from a span before the switch (`playsOnBehind`).
  nextStart = 'resume';
  lastSpanEnd = null;
  unfinishDue = false;
  dropSeeks();
  cancelStallWatchdog();
  cancelOtherBookDeadline();
  stopSaveLoop();
  userMoved();
  // A move to another tab's place still out was the previous book's: its end opens no span
  // of this one's (`moveWhilePlaying`), and holds none of its saves.
  catchingUp = null;
  // The play another tab made before this book was here is noted again as it goes on.
  notedPlay = null;
  // A stop still saving (`saveForStop`) saved the book as it was loaded before this start:
  // a stop of this one, the same book started again included, saves its own place.
  pendingStopSave = null;
  // The engine holds this book from here (its load, or the adoption of it).
  namedQueue = null;
  receiverKeeps = null;
  lastPlayRequest = request; // so retry() can re-run resume
  resumeLookupFailed = false;
}

/** The start `request` has the player from here: an earlier one that asks (`claimedStart`) loads
 * nothing over it, and a `stop` still saving leaves the engine to it. The loaded book is left as it
 * is, playing on and saved, until this start's book takes its place (`leaveLoaded`): a start can
 * still come to nothing (its reads fail, the listener plays the loaded book). */
function claimPlayer(request: PlayRequest) {
  playGeneration++;
  claimedStart = request;
}

/** The start `request` puts its book in the loaded one's place now: that one's place and span are
 * saved where its sound stops, through its own server, as nothing saves them once the new book is
 * `nowPlaying` (`switchBook`). Its last save: a seek still landing saves its target, as a stop
 * does. Not for an adoption, whose engine already plays another book: its snapshot is not the
 * loaded one's. Call it in the turn that swaps `nowPlaying`, before anything of the new book is
 * set. `goesOn` (`playBook`): not saved again. Its end was as it was heard, and dated now it
 * would read as newer than a place another device left since (fe#750). */
function leaveLoaded(request: PlayRequest, goesOn = false) {
  if (!goesOn) void persist({ leaving: true });
  switchBook(request);
  pausedAt = null; // a book (re)started here just had its place looked up
  pickUpDue = null;
}

/**
 * A new book must never inherit a stale sleep-timer fade gain. The timer restores the
 * volume on every path it owns; this is the backstop for the one it doesn't - something
 * going wrong mid-fade, or a JS restart mid-fade (the engine's volume is sticky, while a
 * fresh `outputVolume` reads 1, so a later restore to 1 would be skipped) - because
 * near-silent audio with no visible cause is the worst failure this feature can produce.
 * Not awaited: it is a no-op in the common case, and every play would otherwise wait on a
 * bridge round-trip.
 *
 * Written unconditionally (not through `setOutputVolume`) because this is the backstop for
 * a gain the store may have lost track of; `outputVolume` is updated with it so the no-op
 * check can never think the engine is quieter than it is.
 *
 * Called AFTER `nowPlaying` is swapped, at every site that swaps it, and that ordering is
 * the whole point: the fade ticker cancels itself by comparing the playing book against
 * the timer's own, so while `nowPlaying` still holds the OLD book it keeps writing the fade
 * gain - a resume lookup is a network round trip, far more than the fade's 250ms period.
 * Restoring before the swap simply handed the ticker a window to undo it in, and the new
 * book could start attenuated. A fade running for the swapped-in book itself (only
 * possible for a timer that outlived the store's own book) writes its gain again on its
 * next tick.
 */
function restoreOutputGain(svc: PlaybackService) {
  outputVolume = 1;
  void svc.setVolume(1);
}

/** The service being created, while it is: ONE creation however many callers race to the
 * first (adopting the service's book at a JS boot while a car request starts another): two
 * bridges would each re-emit every native event with their own file index. */
let servicePending: Promise<PlaybackService> | null = null;

/** Initialize the shared router for a restored session without starting any media. */
export async function initializePlayback(): Promise<void> {
  await ensureService();
}

function ensureService(): Promise<PlaybackService> {
  if (service) return Promise.resolve(service);
  servicePending ??= createService().finally(() => {
    servicePending = null;
  });
  return servicePending;
}

/** Whether the engine says when it is asked to play or pause (`onPlayAsked`, `onRemotePlay`,
 * `onPauseAsked`: the Android service, the browser's Media Session). iOS and a Cast receiver only
 * report that they play or stopped. */
const tellsPresses = (svc: PlaybackService): boolean => Platform.OS !== 'ios' && !svc.isCasting?.();

/** Whether the loaded book is on its way to a Cast receiver (a session begins): the route switch
 * pauses it here and plays it on there by itself. It names no book until it landed. */
const handingToReceiver = (svc: PlaybackService): boolean =>
  !!svc.isCasting?.() && svc.reportedBook?.() === null;

async function createService(): Promise<PlaybackService> {
  const svc = createPlaybackService();
  await svc.setup();
  await svc.configure(currentConfig());
  // Keep auto-rewind + lock-screen skip intervals in sync with the settings store.
  useSettings.subscribe(() => void svc.configure(currentConfig()));
  // A report of a book the store does not hold, by its name (`reportedOtherBook`) or because
  // its adoption is under way (`engineIsAnothers`, `adoptionHoldsEngine`): none is the store's book's place, state,
  // move or speed. Read inside the service's listeners only: `reportedBook` is the book of
  // the report being handled.
  const heldForAnother = engineHoldsOtherBook;
  const onReport = (raw: PlaybackSnapshot) => {
    // The book shown failed before it loaded, and the engine is still being emptied of the one
    // before it.
    if (emptiedFor !== null && emptiedFor === usePlayer.getState().nowPlaying) return;
    // Named, or the phone's: no receiver holds a book with no name any more.
    if (receiverKeeps !== null && (svc.reportedBook?.() || !svc.isCasting?.())) {
      receiverKeeps = null;
    }
    // Whichever book it names (`namedQueue`), so before another book's report is held below. Not
    // while a load holds the store: the report is still the previous book's.
    if (
      Platform.OS === 'android' &&
      svc.reportedBook?.() &&
      !usePlayer.getState().loadingBook &&
      !svc.isCasting?.()
    ) {
      namedQueue = selectBookKey(usePlayer.getState());
    }
    // Another book's report (`reportedOtherBook`): before the fault's stop below, as an
    // engine the car gave another book to plays that book.
    const other = reportedOtherBook(svc);
    if (other !== null) {
      otherBookReported(other, raw);
      noteOtherBookPlays();
      // Held for another book: the watchdog still runs (re-armed while an adoption is under
      // way), and the adoption reads the engine itself when it lands.
      engineTick();
      return;
    }
    otherReport = null;
    noteOtherBookPlays();
    // The store's own book is heard again: the other book's adoption deadline is over, and a
    // later report of another book runs a whole one of its own.
    if (otherBookShown) cancelOtherBookDeadline();
    // Another book's reports, until it is adopted or its play is over (`engineIsAnothers`):
    // the watchdog ends one that gave up. So are those of a receiver whose book is being adopted
    // (`adoptionHoldsEngine`). Before the fault's stop below, as a named one's: a faulted
    // store's book never pauses that book's play, nor reloads over it.
    if (heldForAnother()) {
      engineTick();
      return;
    }
    // Collapse the native bridge's noisy resume/retry event stream to a spinner. While
    // starting (after a play/retry, before we reach `playing`), the only real outcomes
    // are `playing` (success) and `error` (the watchdog gave up); every transient the
    // bridge emits while rebuilding the queue - `ready`, `paused`, `idle`, `ended`,
    // `loading` - is "still connecting" → `loading`. This is what makes the spinner and
    // watchdog robust regardless of event ordering (the spurious `paused` used to clear
    // intent and strand the spinner). A genuine user/lock-screen pause arrives AFTER
    // `playing` (startingPlayback already false), so it stays `paused`. Outside a fresh
    // start, a `ready` while intending to play is also a spinner.
    // A faulted engine (`engineFault`) is not heard from until the store asks it for a place
    // again (`askEngineTo`: a Retry, or a press, which reloads). A play it goes on with until
    // the fault's pause lands is stopped again; one after it landed is the listener's own (the
    // lock screen, a headset, the car), which reloads the book at its place, as a press does.
    if (
      raw.state === 'playing' &&
      usePlayer.getState().snapshot.state !== 'playing' &&
      Platform.OS === 'web' &&
      !playIntent &&
      !svc.isCasting?.() &&
      (yieldedAttempt === playAttempts || otherTabPlayed !== null)
    ) {
      // A late engine report after a takeover cannot take the sound back. Not a cast's: the
      // receiver's own controls (a TV remote) have no play signal (`castPlay`, below).
      void svc.pause().catch(() => undefined);
      return;
    }
    if (loadedFaulted()) {
      if (raw.state !== 'playing') {
        if (stoppedState(raw.state)) faultPause.stopped = true;
        return;
      }
      void svc.pause().catch(() => undefined);
      if (faultPause.resolved && faultPause.stopped && (Platform.OS !== 'web' || playIntent)) {
        faultPause = { resolved: false, stopped: false };
        void usePlayer
          .getState()
          .retry(Platform.OS === 'web' ? playAskedAt : undefined)
          .catch((err: unknown) => console.warn('[player] could not reload the book', err));
      }
      return;
    }
    let state = raw.state;
    // The end of a download that lacks the rest of its book (an adoption offline, D3, fe#185)
    // is a pause there with a notice, never the book's end: no credits, no finish.
    const partialEnd = state === 'ended' && endsPartial(usePlayer.getState().nowPlaying);
    standAtPartialEnd(partialEnd);
    if (partialEnd) state = 'paused';
    // A start pressed off while its load is on its way (`pressDuringStart`): until it lands the
    // engine still holds the book that load replaces (a Cast receiver plays it on, its queue's
    // send reporting it), whose play or end is never the store's book's.
    else if (!startingPlayback && pressableStart()?.play === false && state !== 'error') {
      state = 'paused';
    } else if (startingPlayback && state !== 'playing' && state !== 'error') state = 'loading';
    else if (state === 'ready' && wantsPlayback) state = 'loading';
    // When we're NOT intending to play (no attempt in flight), an engine `loading`
    // is not "connecting" - it's a stalled/failed item we have no watchdog for
    // (the watchdog only arms while wantsPlayback). iOS reports a failed item as
    // `loading` even while the user has the book paused; left as `loading` it would
    // strand an endless spinner with no retry. Read it as `paused` so the play
    // button comes back (tapping it starts a fresh attempt, which the watchdog covers).
    else if (state === 'loading' && !wantsPlayback && !startingPlayback) state = 'paused';
    const reported: PlaybackSnapshot = state === raw.state ? raw : { ...raw, state };
    const prev = usePlayer.getState().snapshot;
    // The fenced pause reached the engine (iOS, the web: it reports itself paused, after
    // whatever it sent before the pause): a `playing` from here is a new play (the car, a
    // headset), never an older report, so the fence below ends. Not on Android, whose pause of
    // a buffering engine reads `loading`: its engine says so itself (`onPauseAsked`).
    if (pauseFenceUntil > 0 && raw.state === 'paused' && Platform.OS !== 'android') {
      pauseFenceUntil = 0;
    }
    // After the stall watchdog (or an engine error) surfaces an `error`, the engine
    // keeps re-reporting around the dead stream - iOS: frozen `onProgress` ticks
    // carrying `loading`; Android: `onPlayerError` then `STATE_IDLE` → `idle`, plus its
    // own progress ticks. Any of those would overwrite the `error` and drop the UI back
    // to a spinner/play button (the flash→spinner loop seen on Android). So once we're
    // in `error` and NOT retrying, hold it against EVERY re-report except a genuine
    // recovery (`playing`). It's released by the user retrying (wantsPlayback flips true
    // → this guard is skipped) or a play from outside the app (the lock screen, the car, a
    // headset), never by the stream coming back on its own: the watchdog pauses the engine,
    // and a failed Android engine stays idle until a press. Enumerating the "noisy"
    // states bit us repeatedly (loading, ready, idle, paused…); suppress-all-but-playing
    // is the robust rule. A move made meanwhile shows its own place (`reportsUnheard`).
    if (errorHeld() && reported.state !== 'playing') {
      return;
    }
    // Nor a `playing` sent just before a fenced pause reached the engine: the pause
    // wins, and is asked again (a play pressed outside the app in that moment, on an engine
    // that does not say so, `onPlayAsked`, is pressed again).
    if (reported.state === 'playing' && !wantsPlayback && Date.now() < pauseFenceUntil) {
      void svc.pause().catch(() => undefined);
      return;
    }
    let snapshot = throughSwap(reported, prev);
    const engineAt = snapshot;
    // A report from before the last move (or one it quickly followed), come after the move
    // settled: the place is one a move left, so the snapshot keeps the one it has, and no span,
    // keep or save takes it (a kill then resumed at the place left). Its state is still the
    // engine's.
    const { nowPlaying: np, loadingBook } = usePlayer.getState();
    const stale = staleSinceSeek(np, snapshot, prev);
    if (stale) {
      const { trackIndex, position, duration } = prev;
      snapshot = { ...snapshot, trackIndex, position, duration };
    }
    // The file's length is the server's where the engine measured it short, and an engine that
    // went where the book is not stops there as an error (`engineFault`). Not for a report
    // while a load holds the store: that is still the previous book's.
    if (np && !loadingBook) {
      // The engine's own length of the file, for a reload's check (`retry`). Not from the first
      // report of another file, which a service may send before the engine told that file's
      // length (the native one tells a file change with none, `NativePlaybackService.update`,
      // so no later report before the file's first tick keeps the old file's either), nor a
      // place the hot-swap could not map, which keeps the store's.
      // Nor while a move of the store's is out: a load is told with the server's length before
      // the engine measured anything (a clamp it took is noted with its fault, `engineFault`).
      // Nor a report from before a move (`stale`): its length is the snapshot's, not the engine's.
      const moving = askedPlace?.np === np && askedPlace.landedAt === null;
      if (
        !moving &&
        !stale &&
        snapshot.trackIndex === prev.trackIndex &&
        snapshot.duration === reported.duration
      ) {
        noteEngineLength(np, snapshot.trackIndex, snapshot.duration);
      }
      const fault = engineFault(np, snapshot, prev, raw.state === 'ended' && !partialEnd);
      if (fault === 'hold') {
        holdFault(raw);
        engineTick();
        return;
      }
      if (fault) {
        pauseFaultedEngine(svc, np, raw.state);
        snapshot = fault;
      } else {
        // Unknown file lengths give consecutive tracks the same book offset: a natural
        // advance starts a new file at zero even after minutes of listening in the last. The
        // floor needs no rebase for it, being compared in play order (`floorGap`).
        const duration = fileDurationOf(np.queue, snapshot.trackIndex, snapshot.duration);
        if (duration !== snapshot.duration) snapshot = { ...snapshot, duration };
      }
    }
    // A receiver can skip the unheard rest of a file. Close its listen before publishing
    // the next file, even when it ran on while playing. A seek may already have opened a
    // span on the destination file.
    const castFileChanged = svc.isCasting?.() && prev.trackIndex !== snapshot.trackIndex;
    if (
      castFileChanged &&
      np &&
      span &&
      sameBook(span, np) &&
      span.from.file === fileOf(np, prev.trackIndex)
    ) {
      closeListeningSpan({ at: endAt(np, prev.trackIndex, prev.position) ?? span.to });
    }
    // Play went on past a file of unknown length (`playsOnBehind`): the span ends in the file
    // it covered, and the next begins in the new one (as a `jump`, `openListeningSpan`).
    let playedOnBehind = false;
    const open = span;
    if (prev.trackIndex !== snapshot.trackIndex && np && open && sameBook(open, np)) {
      const here = endAt(np, snapshot.trackIndex, snapshot.position);
      if (here && playsOnBehind(np, open.to, here)) {
        playedOnBehind = true;
        const left = endAt(np, prev.trackIndex, prev.position);
        closeListeningSpan({ at: sampledSpanEnd(open, left, true) });
      }
    }
    if (snapshot.position !== prev.position || snapshot.trackIndex !== prev.trackIndex)
      lastPlaceAt = Date.now();
    observeSeek(np, snapshot, prev);
    const plays = isPlayingState(snapshot.state) && !isPlayingState(prev.state);
    // Not while a load holds the store: that is the book it replaces.
    if (plays && np && !loadingBook && !wantsPlayback && !tellsPresses(svc)) playReported();
    usePlayer.setState({ snapshot });
    // Before any cut or save that this same report drives.
    const lateLanding = landTabPlaceLate(prev);
    if (lateLanding === 'failed') return;
    // A download that landed while another book held the engine (`switchCurrentBookSource`)
    // is swapped in once a report naming the store's book is taken as its place, past the
    // holds above (a fault's press, an adoption under way, a held error reload it themselves).
    // A load or a start still on its way keeps it (`runDueSwap`).
    if (swapDue !== null && svc.reportedBook?.()) void Promise.resolve().then(runDueSwap);
    // Reached online (the network came back while it played): it plays on, streaming the
    // rest, when its server answers; else the listener is told. A network still unknown counts
    // as none here, as it does for the queue (`offlineShort` in `playBook`): a play-on would
    // only load the same short queue again, at its end.
    // Nor from a book that showed its own end, told only since that more follows (`markPartial`):
    // it waits for a press.
    if (partialEnd && prev.state !== 'paused' && prev.state !== 'ended') {
      const cid = usePlayer.getState().nowPlaying?.connectionId ?? '';
      if (isDeviceOnline() && isReachable(cid) && resolveClient(cid)) {
        void playOnPastPart(false).then((on) => {
          if (!on) tellPartialEnd();
        });
      } else {
        tellPartialEnd();
      }
    }
    // Listening spans use the STRICT reading (see `isPlayingState`): a span must cover
    // audio the listener actually heard, so a buffer is not the start of one.
    if (plays) {
      // Native engines have no separate OS play signal yet. Keep their pickup and offer
      // checks tied to a new play after a pause. Only the web arbitrates between tabs.
      // Nor does a Cast receiver's (a TV remote, the Google Home app): on the web a play it
      // begins by itself is asked for now, as it is on native.
      const castPlay = Platform.OS === 'web' && !wantsPlayback && !!svc.isCasting?.();
      if ((Platform.OS !== 'web' && !wantsPlayback) || castPlay) playAskedAt = Date.now();
      // An OS play begins in the engine, before the store can move to the shared place.
      const behind = playIntent === 'remote' || castPlay ? otherTabPlayed : null;
      if (playIntent || castPlay) claimPlaying();
      const loadedNow = usePlayer.getState().nowPlaying;
      if (behind && loadedNow && sameConnection(behind.connectionId, loadedNow.connectionId)) {
        catchUpPlaying(svc, behind.since);
      } else {
        // Neither begins while a move to another tab's place is out (this play buffered and
        // came back during it): the listening begins where the move lands
        // (`moveWhilePlaying`).
        beginHistory();
        openListeningSpan();
      }
    } else if (isPlayingState(prev.state) && !isPlayingState(snapshot.state)) {
      endHistory();
      // The natural end sends the finish after the last span (`sendFinish`, below).
      const closed = snapshot.state !== 'ended' ? closeListeningSpan() : null;
      if (closed && snapshot.state === 'loading') bufferedPlay = usePlayer.getState().nowPlaying;
    }
    // A file advancing mid-playback begins new history. The span goes on into it, except
    // where one was closed above (a Cast receiver's file change, play gone on past a file of
    // unknown length): the next opens here.
    else if (isPlayingState(snapshot.state) && snapshot.trackIndex !== prev.trackIndex) {
      endHistory();
      beginHistory();
      if ((castFileChanged || playedOnBehind) && !span) {
        // Only this span continues: one that could not open leaves the reason as it was.
        const reason = nextStart;
        nextStart = 'continue';
        openListeningSpan();
        if (!span) nextStart = reason;
      }
    }
    // Drive the periodic progress save off the real play state: it runs only while
    // actually playing, so we don't keep re-saving the same position every period
    // after pause/stop/end - including a lock-screen pause or a book that simply
    // finishes, neither of which calls stop().
    if (snapshot.state !== prev.state) {
      if (snapshot.state !== 'loading') bufferedPlay = null;
      // A lock-screen play/pause arrives here (the engine state), not through the store
      // actions - so keep intent + the start window in sync with it.
      if (snapshot.state === 'playing') {
        // Reached playback - the stream is alive and we're no longer "connecting".
        wantsPlayback = true;
        startingPlayback = false;
        pausedSince = false;
        outsidePlay = null;
        playedOut = null;
        endSeekPlayOn(false);
        cancelStallWatchdog();
        // Picked up again after a long pause, from anywhere (a press, the lock screen,
        // earbuds): the listener is told synchronously, so its save hold is in place
        // before this play's first save.
        const pickedUp = pausedAt !== null && Date.now() - pausedAt >= LONG_PAUSE_MS;
        pausedAt = null;
        // A pick-up wait still out is over for this play (a press from the background went past
        // it): a pause from here is the engine's to report, which saves the place and ends the
        // save loop, never one of a press that waits (`settlePickUpWaitPaused`).
        pickUpWait = null;
        // Playing again: its place is new from here. Not a play the engine reports while an
        // adoption's reload holds the store (still the old order's, and a paused one is paused
        // again once loaded): `reloadAdopted` clears it once its own play stands.
        if (quietAdopted !== usePlayer.getState().loadingBook) {
          quietAdopted = null;
          quietAtPartialEnd = false;
        }
        // The span the transition above could not open while that held the place opens
        // now (a no-op with one open).
        openListeningSpan();
        if (pickedUp) pickUp();
        startSaveLoop();
      } else if (snapshot.state === 'loading') {
        // A mid-playback stall (or the ongoing start attempt): arm the watchdog so a
        // buffer that outlasts the grace surfaces an error. Idempotent - already armed
        // when an attempt began. Only when we intend to play.
        if (wantsPlayback) armStallWatchdog();
      } else if (snapshot.state === 'ended') {
        // The book reached its natural end. Behave like a pause: clear intent and run a
        // final persist (finished, by this end and not by its place: `playedOut`), halting
        // the save loop. But deliberately KEEP nowPlaying populated and the `ended`
        // snapshot visible so a UI-layer listener can drive the end-of-book flow (end
        // credits, auto-play next). Do NOT navigate or clear state here.
        clearPlaybackIntent();
        const np = usePlayer.getState().nowPlaying;
        if (np) notePlayedOut(np, engineAt, stale);
        haltAndPersist();
        if (np) sendFinish(np);
      } else {
        // Any other settled state (a start-window transient was normalized to `loading`
        // above): a real pause, a finished book, a dead stream the web/Android engines
        // report directly, Android's STATE_IDLE after a stop-like failure, or a stray
        // `ready`. All clear intent and halt the loop. Deliberately NOT an enumerated
        // state list - that list kept coming up short (an unhandled `idle` left the
        // save loop re-persisting the same position forever); like the error hold above,
        // anything that isn't `playing`/`loading` settles playback.
        pausedAt ??= Date.now();
        // Paused from outside the app (a press here ended the intent already), where the engine
        // says it was asked to: Android's focus lost for a moment only holds its play back.
        if (np && snapshot.state === 'paused' && wantsPlayback && !partialEnd) {
          if (handingToReceiver(svc)) pausedByItself();
          else if (!tellsPresses(svc)) pauseReported();
          else if (pausedSince) pausePressed();
        }
        clearPlaybackIntent();
        haltAndPersist();
      }
    } else if (snapshot.state === 'ended' && np) settlePlayedOut(np, engineAt);
    // The engine's events drive the periodic work (the save, the sleep timer, the stall
    // watchdog) where Android has paused the JS timers: see `engineTicker`.
    // This report could be ordinary playback reaching a timed-out seek's target. Give
    // the seek call that emitted it this turn to confirm it before a due save cuts; the
    // stall watchdog runs now, as on any report.
    if (lateLanding === 'unconfirmed') {
      engineTimeoutsTick();
      setTimeout(engineTick, 0);
    } else engineTick();
  };
  // A run into a later file waits for the listener's own move (`EngineAsk.held`): `raw`, the
  // latest report, decides it once the wait is over and no other report came.
  const holdFault = (raw: PlaybackSnapshot) => {
    const ask = askedPlace;
    const held = ask?.held;
    if (!ask || !held) return;
    held.report = raw;
    // Armed once: the wait's end is fixed (`until`), and the latest report is read then.
    if (held.timer) return;
    held.timer = setTimeout(
      () => {
        if (askedPlace !== ask || ask.held !== held) return;
        if (usePlayer.getState().nowPlaying !== ask.np) return;
        held.due = true;
        onReport(held.report);
      },
      Math.max(0, held.until - Date.now()),
    );
  };
  svc.subscribe(onReport);
  svc.onRemotePlay?.(() => {
    const { nowPlaying, snapshot } = usePlayer.getState();
    if (!nowPlaying || isPlayingState(snapshot.state)) return false;
    playPressed();
    // The ended engine would only start its last file over (fe#729).
    if (!pressableStart() && standsAtPartialEnd()) {
      quietly(playPastPartialEnd(bookPlayPressed(nowPlaying.connectionId)));
      return true;
    }
    // Moved back from an end whose download went (`filesGone`): the element holds only the removed
    // file, whose play fails or starts it over. Reloaded where the book shows, as by a press.
    if (!pressableStart() && filesGone === nowPlaying && loadedFaulted()) {
      quietly(usePlayer.getState().retry(bookPlayPressed(nowPlaying.connectionId)));
      return true;
    }
    // The engine owns this start. An early OS pause or an autoplay refusal remains a
    // pause, including when the engine was already paused before the press.
    notePlayAsked(Date.now(), 'remote');
    return false;
  });
  // The OS media controls' seeks (web Media Session) go through the store's own seek,
  // so a lock-screen scrub back lowers the resume floor and saves like any other seek.
  // Its Back and Forward are the app's own skip.
  svc.onRemoteSeek?.((seconds, relative) => {
    const player = usePlayer.getState();
    quietly(relative ? player.skipSeconds(seconds) : player.seekInTrack(seconds));
  });
  svc.onTrackKey?.((direction) => runTrackKey(usePlayer.getState(), direction));
  // Native: the engine already moved for the lock screen, a headset or the car (its
  // snapshot holds the landed place once this returns: `service.native.ts`; the Cast
  // receiver's moves come the same way, `cast-service.ts`). That is the
  // listener's own move: it lowers the floor (a scrub back past the slip tolerance would
  // otherwise never save) and counts for the place reconcile, which then stands back.
  const onRemoteMove = (
    trackIndex: number,
    positionInTrack: number,
    checkpoint?: boolean,
    load?: number,
  ) => {
    const state = usePlayer.getState();
    let np = state.nowPlaying;
    // A move reported while a book loads is the PREVIOUS queue's (a native move reported a
    // moment late): mapped through the new book's queue it would lower its floor to, and
    // save, a place that book never had. So is one at the download's index while the
    // hot-swap moves the playing file (`swapHold`).
    // And so is a move of another book the engine holds (`heldForAnother`).
    // Nor of the book the engine is still being emptied of (`emptiedFor`).
    if (state.loadingBook || heldForAnother() || (np && emptiedFor === np)) return;
    // Native only forwards the current load's tag. A move on its queue proves the
    // download has landed, even when the load's promise is still on its way to JS.
    if (load !== undefined && swapHold && swapHold.nowPlaying === np) {
      if (load !== swapHold.load) return;
      np = swapHold.commit();
    }
    if (np && heldBySwap(np, trackIndex)) return;
    // As iOS suspends, save the receiver's snapshot without choosing a place or
    // interrupting a seek (a seek still landing saves its target: no save may come after
    // this one). A faulted engine or a held run into a later file has no place.
    if (checkpoint) {
      if (!reportsUnheard() && !askedPlace?.held) void persist({ leaving: true });
      return;
    }
    // A Cast status can tell the timed-out seek as a remote move before publishing its
    // snapshot. The report takes the shared place, with no move event of the listener's.
    // Unless its call is still out past `ASK_SETTLE_MAX_MS` (as a seek of the listener's,
    // `observeSeek`): a move there since is the listener's own.
    if (
      np &&
      lateTabSeek &&
      !catchingUp &&
      svc.isCasting?.() &&
      (lateTabSeek.confirmed || Date.now() - lateTabSeek.askedAt < ASK_SETTLE_MAX_MS) &&
      atLateTabPlace(np, trackIndex, positionInTrack)
    ) {
      lateTabSeek.confirmed = true;
      return;
    }
    // The listener's own move: no ask of the store's stands (`askedPlace`), and a run into a
    // later file held for it was this move.
    setAsk(null);
    // The engine has moved already: the span ends where it was last seen (paused, where it
    // was is not known, so no move is taken for one that moves nowhere). A play buffering
    // for the move (an iOS seek in the file waits for the stream after a `loading` that
    // closed the span) is where the snapshot shows it, so a move back reads as one. Read
    // before `showPlace` below, which moves the snapshot `engineEnd` reads.
    const from =
      np && span && sameBook(span, np)
        ? sampledSpanEnd(span, engineEnd(), true)
        : np && bufferedPlay === np
          ? engineEnd()
          : null;
    // Where the move left, for a report from before it that comes after it (`staleSinceSeek`):
    // read now, a hot-swap's commit above having moved the snapshot onto the download's queue.
    const { trackIndex: leftIndex, position: leftAt } = usePlayer.getState().snapshot;
    const shownBefore = np && !from ? engineEnd() : null;
    const prior = seekLeft;
    const going = np ? seekOf(np) : null;
    // A faulted engine's reports, or an errored book's, are not heard (`reportsUnheard`): the
    // move's place is the one the book shows, so a Retry or a press reloads there, not at the
    // place the error was at. Not a checkpoint's, which is no move: an errored book keeps its
    // place (a faulted one's never gets here).
    if (np && reportsUnheard()) {
      showPlace(np, trackIndex, positionInTrack, loadedFaulted());
    }
    if (np) {
      // Paused there is no span to end, so no `from`; the place the book showed before the
      // move (read before `showPlace` moves it) still says a move back is one (fe#585: Control
      // Center's Rewind 15 while paused was logged as a jump).
      moveListeningSpan(endAt(np, trackIndex, positionInTrack), { from, was: shownBefore });
    }
    userMoved(np ? { np, trackIndex, position: positionInTrack } : undefined);
    dropSeeks();
    if (np) {
      noteMoveLeft(
        np,
        { trackIndex, position: positionInTrack },
        null,
        prior,
        { trackIndex: leftIndex, position: leftAt },
        going,
      );
    }
    // The engine tells the move before its landed place reaches the snapshot (so no
    // save, cut or keep in between ends the span there, fe#211): the save waits for it.
    void Promise.resolve().then(() => persist());
  };
  svc.onRemoteMove?.(onRemoteMove);
  // Native: a place the engine held back for its move landed with none told, after playing
  // stopped (fe#211). The save made as it stopped (`haltAndPersist`) has the place before
  // the jump, so the place is saved again, once the engine's event is over.
  // Not another book's tick (`heldForAnother`): nothing of this book moved.
  svc.onLanded?.(() => {
    if (!heldForAnother()) void Promise.resolve().then(() => persist());
  });
  // Native (Android): a play asked of the engine from outside the app is followed as a press.
  svc.onPlayAsked?.(playAskedFromOutside);
  // The route switch loaded the book into the phone's engine by itself (a Cast session ended,
  // or the book can't be cast): an engine move like the store's own, so it is asked for too,
  // and a file that engine measured short can't run off it unseen. Not a faulted book's (its
  // fault stands: a press reloads it), nor while a start holds the store.
  svc.onOwnLoad?.((trackIndex, positionInTrack, loaded, book) => {
    const { nowPlaying: np, loadingBook, snapshot } = usePlayer.getState();
    if (!np || resolvedKeyOf(book) !== contentKeyOf(np)) return;
    // The engine is the store's book's from this load, as from one the store asks itself.
    ownLoadTakesEngine();
    // A cast hand-back is a pause even if the original start (or a Retry, which no
    // `startsInFlight` counts) is still waiting for the receiver. That attempt must never
    // start the newly restored phone engine. A Retry is the loaded book's own, whatever start
    // was asked for before it (`claimedStart`, another book's still looking its place up).
    const starts = startsInFlight > 0 && claimedStartFor(np) !== null;
    if (starts || (startingPlayback && lastPlayRequestFor(np) !== null)) {
      yieldedAttempt = playAttempts;
      clearPlaybackIntent();
      usePlayer.setState({
        snapshot: { ...snapshot, state: 'paused', trackIndex, position: positionInTrack },
      });
    }
    if (loadingBook || loadedFaulted()) return;
    void engineTakes(askEngineTo(np, trackIndex, positionInTrack), loaded).catch(() => undefined);
  });
  // A Cast session that begins while the engine holds another book than the store's (the
  // car's, not adopted: `engineHoldsOtherBook`) hands the store's book over from the place it
  // shows, at its own speed: the engine's place and speed are that other book's. Not while a
  // load of the store's holds the engine (the book it replaces reports a moment late).
  svc.onLoadedPlace?.(() => {
    const { nowPlaying, snapshot, rate } = usePlayer.getState();
    if (!nowPlaying || ownLoadHoldsEngine() || !engineHoldsOtherBook()) return null;
    return { ...snapshot, rate };
  });
  // A Media Session Pause or refused Play ends a web request still waiting for audio.
  // Native (Android): the engine stopped wanting to play, so the watchdog's pause has reached
  // it: a `playing` from here is a new play (a car or headset play the engine did not tell
  // of), never a report from before the pause. Either holds the next book should this one
  // end now (`pausedSincePlay`).
  svc.onPauseAsked?.(() => {
    pausedSince = true;
    if (playIntent === 'remote') playIntent = null;
    pauseFenceUntil = 0;
    // A play-on past a partial download still asking its server has nothing in the engine to
    // pause: ended here, or it would play over this pause once answered. The web's media controls
    // only: Android tells of the app's own pause too, a moment late, and a Play pressed since
    // would be ended by it (it says of the listener's apart, `hearOutsidePresses`).
    if (Platform.OS === 'web' && playingOn?.asking && standsAtPartialEnd()) {
      pausePressed();
      stopPlayOnThroughStall();
      showStartPaused();
    }
  });
  // Android: the listener paused outside the app while the store is about to play: past a partial
  // download (one adopted there still waiting for its network included), or a start whose book is on
  // its way into the engine. Or it just asked for one, not heard yet (`startingPlayback`): the pause
  // may have reached the engine ahead of that play. Taken as the app's own press, or that play
  // would sound over it. iOS: a call began or the headphones went while it plays on past that end.
  const pressedPause = () => {
    if (svc.isCasting?.()) return;
    if (!playingOn && !adoptedPlayWaits && !pressableStart() && !startingPlayback) return;
    quietly(usePlayer.getState().pause());
  };
  const pressedAtEnd = (toggles: boolean) => {
    const { nowPlaying, snapshot, toggle } = usePlayer.getState();
    if (!nowPlaying || svc.isCasting?.()) return;
    const plays =
      isTransportLiveState(snapshot.state) || (!!pressableStart()?.play && wantsPlayback);
    if (toggles && adoptedPlayWaits) pressedPause();
    else if (toggles || !plays) quietly(toggle());
  };
  hearOutsidePresses({
    pause: pressedPause,
    // Play at the end of a partial download, which the engine would answer with its last file
    // again (Android) or not at all (iOS): streamed on, as from the app (fe#729). iOS tells of its
    // one play/pause button, so a second press while the server is asked ends the play-on, and so
    // does a headset's play/pause key on Android. Its Play never turns off the next book's start,
    // about to play over that end: the paused end shows until the engine reports its load.
    playAtEnd: () => pressedAtEnd(Platform.OS === 'ios'),
    toggleAtEnd: () => pressedAtEnd(true),
  });
  // Native: the OS changed the speed and the engine already runs at it. Only a speed
  // outside the app's range goes back to the engine, clamped.
  svc.onRateChange?.((raw) => {
    // Another book's speed, read with that book when it is adopted (`heldForAnother`).
    if (heldForAnother()) return;
    const rate = clampRate(raw);
    usePlayer.setState({ rate });
    if (rate !== raw) void svc.setRate(rate);
    cutListeningSpan();
    void persist();
  });
  // Smart Speed's running total, counted on the playing book (`time-saved.ts`). Another book's
  // tick (`heldForAnother`) moves the total on and counts on none: it is not the store's book.
  svc.onSilenceSaved?.((total) => {
    const otherBook = heldForAnother();
    const { delta, base } = silenceDelta(silenceBase, total);
    silenceBase = base;
    if (rewindSample && !otherBook) rewindSample.silence += delta;
    if (seekLeft && !otherBook) for (const p of seekLeft.from) p.silence += delta;
    noteSilenceSaved(total, otherBook ? null : selectBookKey(usePlayer.getState()));
  });
  // Web: another tab began playing (`playing-claim.ts`). Nothing is heard off the web.
  tabClaims().subscribe(giveWayTo, onGaveWayAnswer);
  service = svc;
  // Expose whether this platform/engine can show an audio-route picker so the player
  // can decide whether to render the cast button (web: only where the APIs exist).
  usePlayer.setState({ canRoutePick: svc.canShowRoutePicker?.() ?? false });
  return svc;
}

const playerStore = createStore<PlayerState>()((set, get) => ({
  nowPlaying: null,
  snapshot: { ...INITIAL_SNAPSHOT },
  rate: 1,
  loadingBook: null,
  canRoutePick: false,

  playBook: async (
    connectionId,
    libraryId,
    book,
    chapterData,
    startBookPosition,
    startTrack,
    startSpeed,
    wanted,
    superseded,
    pressedAt,
    pressedStart,
    goesOn = false,
  ) => {
    // Only the person listening's books (Phase 8, `mayActFor`): every way a book starts
    // comes through here, so none can save to another person's account.
    if (!mayActFor(connectionId)) return;
    // Its place among the listener's presses (`latest-press.ts`): over already when the loaded
    // book was played, or another start asked for, after it.
    const press = pressedStart ?? startPressed();
    if (overtaken(press)) return;
    startReached();
    // Asked again after each await that could outlast a switch of person (`switchProfile`
    // stops only a book that is already `nowPlaying`): a start still looking up its place
    // must not load, play or save someone else's book once they have gone.
    const current = () => mayActFor(connectionId);
    // In flight until it ends: an adoption reading meanwhile stands back (`startsInFlight`).
    startsInFlight++;
    // Listen from the press, even on a first start whose service and book are still loading.
    const askedAt = pressedAt ?? bookPlayPressed(connectionId);
    // Whether this start put its book in the engine, at its place (`swapDue`).
    let placed = false;
    // Its load on its way, from its play attempt (`startOnItsWay`).
    let onItsWay: StartOnItsWay | null = null;
    const request: PlayRequest = { connectionId, libraryId, book, chapterData };
    try {
      // Resolve the client from the connection id (single source of truth), mirroring the
      // downloads store - so a caller can't pass an `api` that disagrees with `connectionId`.
      const api = resolveClient(connectionId);
      // The client as the connection is now, read again after each await below: a re-pair
      // meanwhile changed the token, and the streams, the cover and the place lookup would
      // otherwise carry the old one. A connection gone since keeps the one it had.
      const clientNow = () => resolveClient(connectionId) ?? api;

      // Play from local files when the book is downloaded (works fully offline).
      const ref = { connectionId, libraryId, path: book.rel_path };
      const dl = downloadedEntryOf(ref);
      const local = dl ? localFromManifest(dl.manifest) : undefined;

      // A fully-downloaded book plays entirely from `local` files, so it can start even when
      // the connection is gone (e.g. its secure-store token failed to hydrate this launch,
      // dropping it from the session while its download entry survives). Only a book that
      // still needs the server (not downloaded) requires a live client.
      if (!api && !local) return; // connection gone and nothing local; nothing to play

      // The loaded book started again: the lookup below resumes at its place as it is now.
      if (!goesOn && selectBookKey(get()) === contentKeyOf(ref)) void persist({ leaving: true });
      claimPlayer(request);
      // Called off (a car play its native side gave up on) with another start made since
      // (the play that took its place, the listener's own tap), or for a play native made in
      // its place (`superseded`: the car's tap on the loaded book, fe#350): that one owns the
      // player, so this one loads nothing over it. Called off with the player still its own (its
      // wait ran out), it goes on to load, paused (below). The listener's own presses since do
      // the same: a play of the loaded book, and a later start that got here.
      const replaced = () =>
        playedAfter(press) ||
        playerTakenAfter(press) ||
        (!!wanted && !wanted() && claimedStart !== request) ||
        !!superseded?.();
      // Marked finished while it started (`leaveFinishedBook`): it loads nothing, and the
      // engine is left with nothing (`callOff`), so the book just finished is never heard, nor
      // left loaded.
      const markedFinished = () => finishedStart === request;
      deviceId = await getDeviceId();

      // Web only: a book the browser can't decode streams through the server's transcoder
      // when it has one (playback/transcode.ts). Decided once here, so every later reload
      // (retry, seeks) reuses the queue's transcoded tracks; a downloaded book is local
      // files and never transcodes. Every other book skips the lookup (and its await).
      const transcode =
        !local &&
        mayNeedWebTranscode(book, chapterData) &&
        (await resolveWebTranscode(connectionId, clientNow(), book, chapterData));
      // A downloaded book given no chapters (its chapters read failed) plays its download's
      // files and chapters, the order its manifest holds, so the engine never holds an order
      // the manifest does not (`adoptStartedChapters`). So does one that ends before its book
      // (`endsBefore`, D3, fe#185) started with the device offline, whatever chapters it was
      // given (a cold start's cached server chapters name the files it lacks): a queue
      // streaming those would stall into a stream error at the downloaded part's end instead
      // of pausing there. So does one with no server to stream from: no client (its token
      // gone this launch) or one marked unreachable (a LAN server from the car's mobile
      // data). Online it streams on.
      // Only a short download's queue and a resume's place read it: other starts never wait.
      let online = isDeviceOnline();
      if (
        local &&
        api &&
        online === undefined &&
        (dl?.manifest.endsBefore ||
          (startBookPosition === undefined && startTrack === undefined)) &&
        isReachable(connectionId)
      ) {
        online = await waitForDeviceOnline();
        if (claimedStart !== request || !current() || replaced()) return;
      }
      const offlineShort =
        !!local && !!dl?.manifest.endsBefore && (!api || !online || !isReachable(connectionId));
      const own = dl && (!chapterData || offlineShort) ? dl.manifest : undefined;
      const queueChapters = own ? (own.chapters ?? undefined) : chapterData;
      const queue = buildBookQueue(
        clientNow(),
        libraryId,
        own ? { ...book, files: own.book.files, chapters: own.book.chapters } : book,
        queueChapters,
        local,
        useSettings.getState().virtualChapterInterval,
        transcode,
      );
      // A download that ends before its book does (`endsBefore`, D3, fe#185), played without
      // the rest (offline, from the download's own copy): its end is a pause. A queue
      // streaming the rest from the server holds that file.
      if (local) markPartial(queue, libraryId, dl?.manifest, chapterData);
      // Build the loaded book after the place reads so its streams use the current token.
      const loadedBook = (): NowPlaying => {
        const now = clientNow();
        restreamQueue(queue, now, libraryId, book.rel_path);
        return nowPlayingOf(ref, book, queue, now, local);
      };
      const svc = await ensureService();

      let startAt = startBookPosition ?? 0;
      // An explicit chapter or a resumed save can name its file in any queue order.
      let startFile = typeof startTrack === 'object' ? startTrack : undefined;
      // The listener's own place, unlike a resume's or one the book's own play goes on at.
      const chosen = !goesOn && (startBookPosition !== undefined || startTrack !== undefined);
      // Why the first span begins: an explicit place is a deliberate move (0: starting again).
      let start: ListeningStart = !chosen
        ? 'resume'
        : startBookPosition === 0 || (startBookPosition === undefined && startTrack === 0)
          ? 'restart'
          : 'jump';
      let unfinish = false;
      // A place past a partial download's end lands at that end (`holdsPlace`), and a file past its
      // last (by index) at that last file's start, whoever left or chose it: the server's row is not
      // acknowledged for it, or what is heard from there moves another device's place back (fe#750).
      // A file the queue has holds its place whatever the seconds.
      const lands = () =>
        typeof startTrack === 'number'
          ? startTrack < queue.tracks.length
          : (!!startFile && trackIndexById(queue, trackIdOf(libraryId, startFile.path)) >= 0) ||
            holdsPlace(queue, startAt);
      const askedSpeed = startSpeed !== undefined && startSpeed > 0;
      // 1x for a kids profile, else the listener's setting (`listenerSettings`).
      const { defaultRate } = listenerSettings();
      let speed = clampRate(askedSpeed ? startSpeed : defaultRate);
      // The replay guard (fe#198): set below when the resume could not be checked.
      let unchecked = goesOn;
      // The stamp of the record a resume loaded its place from (`lastCapture`, below).
      let resumedStamp: string | undefined;
      // The server's place still to come for a downloaded book that stopped waiting for it.
      let late: Promise<LatePlace | null> | undefined;
      // Recover the last kept file place before either start reads the mirror (for a short
      // while at most: past it the start goes on without, `spanRecovered`): a resume's place,
      // or an explicit place's speed and finish (a kill in the last seconds finishes the
      // record only then).
      await spanRecovered();
      if (!current() || replaced()) return;
      if (startBookPosition === undefined && startTrack === undefined) {
        if (markedFinished()) return await callOff(svc, request);
        // A downloaded book never waits long on its server: not asked at all when it is known
        // to be unreachable, else for `DOWNLOADED_PLACE_WAIT_MS` (a frozen server held a car's
        // start for the whole request timeout, and the car gave up on it). Started from this
        // device's records, as offline: its saves go guarded (`unchecked`, fe#198). A server
        // that answers later is followed once the book is loaded (`followLatePlace`). A network
        // still unknown after the first reading's wait is asked within that bound: only a known
        // "no network" skips it, so another device's newer place is still followed.
        const placeApi =
          dl && ((isDeviceOnline() ?? online) === false || !isReachable(connectionId))
            ? null
            : clientNow();
        const r = await loadInitialProgress(
          placeApi,
          connectionId,
          libraryId,
          book.rel_path,
          dl ? DOWNLOADED_PLACE_WAIT_MS : undefined,
        );
        if (!current() || replaced()) return;
        if (markedFinished()) return await callOff(svc, request);
        late = r.late;
        // Not reached (a downloaded book's 'failed' starts at 0), or resumed behind it.
        unchecked = r.kind === 'failed' || (r.kind === 'progress' && !!r.unchecked);
        if (r.kind === 'progress') {
          // An unfinished book resumes where it left off, a finished one starts again at 0
          // (`resumeStart`). resumeFloor is derived from startAt below, so a restart's floor
          // is 0 and the slip guard won't block its early low-position saves.
          startAt = resumeStart(r.progress);
          if (!r.progress.finished) resumedStamp = r.progress.updated_at;
          if (!askedSpeed) speed = bookSpeed(r.progress.playback_speed, defaultRate);
          if (r.progress.finished) {
            // Starting a finished book again: unfinished first, then a span from 0.
            start = 'restart';
            unfinish = true;
          } else if (r.file) {
            // This device's own place by its file: the same file in the order the queue
            // plays now, even when the place was saved on another order (fe#188).
            startFile = r.file;
          }
          // Resumed from the server's row (this device's own records read as version 0):
          // its version is the one this tab has seen. Stored before the book plays: its
          // spans open on it and go on it (`seenBase`).
          if (!lands()) unchecked = true;
          else if (r.progress.version > 0) {
            await ackVersion(
              connectionId,
              libraryId,
              book.rel_path,
              r.progress.version,
              r.progress,
            ).catch(() => undefined);
          }
        } else if (r.kind === 'failed' && !dl) {
          // Streaming book whose resume position couldn't be confirmed (server unreachable,
          // no local record). Starting at 0 here would restart an in-progress book AND a
          // later save could overwrite the real place. Fail safe: surface a recoverable
          // error (the player offers Retry, which re-runs this lookup) instead of playing.
          const failed = { ...loadedBook(), unreadPlace: lastKnownPlace(ref, queue) ?? null };
          leaveLoaded(request);
          resumeLookupFailed = true;
          // The error shows at once, so a press from here is this book's (its Retry looks the
          // place up again), or a later start's. The engine still holds the previous book: it is
          // emptied (its audio + ticks stop), and what it says until then is not heard
          // (`emptiedFor`), or its ticks would save under the new path.
          clearPlaybackIntent();
          emptiedFor = failed;
          set({
            rate: speed,
            nowPlaying: failed,
            snapshot: { ...INITIAL_SNAPSHOT, state: 'error', rate: speed },
          });
          restoreOutputGain(svc);
          try {
            await svc.reset();
          } finally {
            if (emptiedFor === failed) emptiedFor = null;
          }
          return;
        }
        // kind 'empty' (server reachable, genuinely new) or 'failed' for a downloaded book
        // (offline-first, never started) → startAt stays 0, which is correct.
      } else if (chosen) {
        // An explicit place (a chapter tap, a bookmark, a deep link) skips the resume lookup,
        // so what it gives comes from what this device knows of the book: the saved speed
        // (starting at the default would save the default over the book's own), and on Sync
        // v2 whether it is finished (a listen never unfinishes it: played again, it is
        // unfinished first, as a PUT save from the place did) and the server's row the
        // listener saw (its version acknowledged, so a move back from there applies).
        const known = await knownProgress(connectionId, libraryId, book.rel_path);
        const saved = known.newest?.playback_speed ?? 0;
        if (!askedSpeed && saved > 0) speed = clampRate(saved);
        if (known.newest?.finished) unfinish = true;
        // The server's own row, also when the page showed this device's newer place (a
        // record of this device's reads as version 0, and would acknowledge nothing).
        // A place the queue can't land on is not where it plays from: guarded, as a resume's.
        if (!lands()) unchecked = true;
        else if (known.row && known.row.version > 0 && usesListeningSync(connectionId)) {
          await ackVersion(
            connectionId,
            libraryId,
            book.rel_path,
            known.row.version,
            known.row,
          ).catch(() => undefined);
        }
      }

      if (!current() || replaced()) return;
      if (markedFinished()) return await callOff(svc, request);
      const { index, positionInTrack } =
        typeof startTrack === 'number'
          ? {
              index: Math.max(0, Math.min(startTrack, queue.tracks.length - 1)),
              positionInTrack: 0,
            }
          : locateBookPlace(queue, libraryId, startAt, startFile);
      if (chosen && typeof startTrack === 'object')
        start = index === 0 && positionInTrack === 0 ? 'restart' : 'jump';
      const nowPlaying = loadedBook();
      const was = goesOn ? prevPlaceOf(nowPlaying) : null;
      leaveLoaded(request, goesOn);
      if (goesOn) {
        // Never looked up: its `playing` asks the server, as an adopted book's does, and nothing
        // saves it until then (one paused or failed first would be dated now).
        pausedAt = 0;
        quietAdopted = contentKeyOf(nowPlaying);
        // Its first span goes on from there: past a file of unknown length, as a `jump`
        // (`openListeningSpan`).
        if (was) lastSpanEnd = { key: contentKeyOf(nowPlaying), to: was };
      }
      // The position we actually resumed from (covers resume, bookmark jump and startTrack);
      // the save guard won't let progress regress below it without a deliberate seek.
      resumeFloor = {
        position: toBookPosition(queue.offsets, index, positionInTrack),
        trackIndex: index,
      };
      // A different book's place is not known until its load lands (`loadingBook`).
      const key = contentKey(connectionId, libraryId, book.rel_path);
      const prev = get();
      const loadingBook = selectBookKey(prev) === key ? prev.loadingBook : key;
      set({ rate: speed, nowPlaying, loadingBook });
      // An explicit place the queue lands on is the listener's own: unguarded, like a resume
      // checked against the server.
      placeGuard = unchecked ? guardFor(key) : null;
      // A resumed place is its record's, taken when that record was stamped: a stop before
      // anything of it is captured (a book left paused, then a sign-out) saves it again
      // under that stamp, as the stop of a captured paused place does (`stampOfPausedPlace`).
      // An explicit place, or a finished book started again, is a move made now.
      lastCapture = resumedStamp
        ? { key, position: resumeFloor.position, updated_at: resumedStamp, resumed: true }
        : null;
      nextStart = start;
      // A resume is the place the book was left at; an explicit place is the listener's own.
      placeChosen = chosen;
      unfinishDue = unfinish && usesListeningSync(connectionId);
      finishSent = null;
      playedOut = null;
      restoreOutputGain(svc); // only now can the old book's fade no longer write over it
      beginPlaybackAttempt(askedAt);
      onItsWay = { request, play: true, car: wanted !== undefined };
      startOnItsWay = onItsWay;
      attemptedStart = request;
      const newer = newerTabPlay(connectionId, askedAt);
      if (newer) giveWayTo(newer);
      // Paused since it was asked for: as one pressed off while it loads (`pressDuringStart`), so
      // a Play press from here turns it on again.
      const silent = pausedAfter(press);
      if (silent) {
        onItsWay.play = false;
        clearPlaybackIntent();
        showStartPaused();
      }
      const ask = askEngineTo(nowPlaying, index, positionInTrack);
      // Called off already (a car play its native side gave up on while its place was looked
      // up): the engine is set not to play before the load, so the book is never heard for a
      // moment. One called off during the load is paused after it (below). A failed pause
      // never skips the load: its `finally` is what releases `loadingBook`.
      if ((wanted && !wanted()) || (silent && !castRouted())) {
        await svc.pause().catch(() => undefined);
      }
      ownLoadTakesEngine();
      try {
        await engineTakes(
          ask,
          svc.load(queue.tracks, index, positionInTrack, queue.chapterClips, bookRefOf(nowPlaying)),
        );
      } catch (err) {
        // Nothing plays: the book shows the place its start asked for, where a Retry loads it
        // (`resumeFloor`), in its error state at once. Never the snapshot it had, which is
        // another book's place, or Part 1 at 0:00 for the first book since the app opened.
        // Not once another start took the player (of this same book too): its intent
        // and its place stand.
        if (current() && get().nowPlaying === nowPlaying) {
          clearPlaybackIntent();
          set({
            snapshot: {
              ...get().snapshot,
              state: 'error',
              trackIndex: index,
              position: positionInTrack,
              duration: fileDurationOf(queue, index, 0),
            },
          });
        }
        throw err;
      } finally {
        // Also when the load failed: a `loadingBook` left behind would hold every save and
        // every remote move of whatever plays next.
        if (get().loadingBook === key) set({ loadingBook: null });
      }
      if (!current()) {
        // Switched away while it loaded: the switch's `stop` reset the engine before this
        // load landed in it, so reset again (a set `nowPlaying` means `stop` has not yet).
        if (!get().nowPlaying) await svc.reset();
        return;
      }
      // Another book was started while this one loaded (a second tap, Up next): that start
      // owns the engine now, so this one neither sets its speed nor plays. Unloaded while it
      // loaded instead (`stop`, a Mark as finished: `leaveFinishedBook`), with nothing loaded
      // since: their reset came before this load landed in the engine, which would otherwise
      // stay loaded with the book, so it is reset again.
      if (selectBookKey(get()) !== key) {
        if (!get().nowPlaying) await svc.reset();
        return;
      }
      placed = true;
      // The engine holds this book at its place now: a place its server answers with later
      // (another device's, newer) is moved to or offered from here.
      if (late) followLatePlace(late, key);
      // The download may have arrived or been removed while this start looked up the
      // place, before the registry listener could see this book.
      if (!!dl !== !!downloadedEntryOf(ref)) swapDue = key;
      // The engine holds the queue built from these chapters now: a download takes them,
      // with a new file order when its server re-ordered the files (`adoptStartedChapters`).
      if (dl && queueChapters) adoptStartedChapters(ref, queueChapters);
      // The store's speed, this start's `speed` unless the listener set another while it
      // loaded: that set left the engine alone (`setRate`: it still reported the book this
      // load replaces), and this load is where the book takes it.
      await svc.setRate(get().rate);
      if (!current()) return;
      // Unloaded while its speed was set (`stop`, a Mark as finished: their reset came after
      // this load), or another book started: not played on the engine they reset.
      if (selectBookKey(get()) !== key) return;
      // Called off while it was looked up or loaded (a car play its native side gave up on):
      // loaded, never played. Android had released that start's foreground service, so a
      // play now would be heard with no notification and no controls. Paused outright: the
      // engine may still be set to play, so the load alone would start it (the module's
      // `stop` keeps playWhenReady from the queue it replaced, and Media3 presses play on the
      // empty player when a resumption it waited on fails).
      if (wanted && !wanted()) {
        clearPlaybackIntent();
        await svc.pause();
        return;
      }
      // A later start of this book (the car's Play while this one loaded, shown in error) that
      // reached its play attempt plays it, or not, once its own load lands (a press meanwhile is
      // that start's), and one already over (played, pressed off, failed) stands: this one plays
      // over neither.
      // Still the book started: its flush and auto-download run, whatever the later start comes
      // to. One still looking up its place (`attemptedStart` is not it yet) leaves this one to
      // play meanwhile, as before.
      const later =
        lastPlayRequest !== request &&
        attemptedStart === lastPlayRequest &&
        lastPlayRequestFor(nowPlaying) !== null;
      if (!later) {
        // A press from here is the loaded book's own.
        if (startOnItsWay === onItsWay) startOnItsWay = null;
        // Pressed off while it loaded (`pressDuringStart`): paused outright, as just above, the
        // press's intent already over; still the book started, so it goes on as one that played.
        if (!onItsWay.play) await svc.pause();
        // False: gave way to another tab while it loaded (`giveWayTo`).
        else if (!(await startEngine(svc))) return;
      }
      // The save loop is started by the engine 'playing' transition (see subscribe).
      void flushQueue();
      // Fire-and-forget AFTER playback is initiated (never before/awaited, so it can't delay
      // or break starting the book): download the book we just started, if the user opted in.
      void maybeAutoDownloadCurrent(connectionId, libraryId, book, chapterData);
    } catch (err) {
      // Nobody waits for a start the listener pressed over before its load was on its way: its
      // failure is not told.
      if (onItsWay || !overtaken(press)) throw err;
    } finally {
      startsInFlight--;
      if (claimedStart === request) claimedStart = lastPlayRequest;
      if (startOnItsWay === onItsWay) startOnItsWay = null;
      // The book's download landed meanwhile: it is swapped in now, from the place this
      // start put it at, or not at all when the start placed nothing (a failed load, a
      // failed resume lookup: the snapshot is not this book's place).
      if (!placed && swapDue === contentKey(connectionId, libraryId, book.rel_path)) {
        swapDue = null;
      }
      runDueSwap();
      if (!placed) tellUnadopted();
    }
  },

  toggle: async (pressedAt) => {
    const { nowPlaying } = get();
    const askedAt =
      pressedAt ??
      (nowPlaying && !selectIsTransportLive(get())
        ? bookPlayPressed(nowPlaying.connectionId)
        : undefined);
    const svc = await ensureService();
    const start = pressableStart();
    if (start) {
      await pressDuringStart(svc, start, askedAt, pressedAt === undefined);
      return;
    }
    // persist + save-loop start/stop are handled by the engine state transition.
    // `loading` counts as "trying to play" here so a tap on the spinner (slow start
    // or mid-playback stall) cancels the attempt instead of re-arming a new one.
    const st = get().snapshot.state;
    if (st === 'playing' || st === 'loading') {
      pausePressed();
      stopPlayOnThroughStall();
      clearPlaybackIntent();
      // Before the engine is asked: its `paused` is then no transition (nothing to save).
      if (pickUpWait) settlePickUpWaitPaused();
      await pauseOwnBook(svc);
    } else {
      if (nowPlaying && pressedAt === undefined) playPressed();
      if (nowPlaying && askedAt !== undefined && newerTabPlay(nowPlaying.connectionId, askedAt))
        return;
      if (standsAtPartialEnd()) {
        await playPastPartialEnd(askedAt);
        return;
      }
      // A faulted engine is never just resumed (it sits where the book is not), nor one in
      // error (a dead stream; or the engine took a move clamped at its short measure, and
      // the book shows the place asked for, `showPlace`), nor one that plays another book
      // (the car's, never adopted: `otherBookNotAdopted`; or one being adopted), or none
      // (`noQueue`; all `pausesAnother`), whose play would never be this book's: the press
      // reloads the book at its place, as Retry does.
      if (loadedFaulted() || st === 'error' || movingToTabPlace(nowPlaying) || pausesAnother()) {
        await get().retry(askedAt);
        return;
      }
      beginPlaybackAttempt(askedAt);
      // Another tab played on meanwhile: from where it left the book, when it is this one.
      const behind = otherTabPlayed;
      const loadedNow = get().nowPlaying;
      if (behind && loadedNow && sameConnection(behind.connectionId, loadedNow.connectionId)) {
        const attempt = playAttempts;
        if (showingPlace?.np === loadedNow) {
          await showingPlace.done;
          if (attempt !== playAttempts || !wantsPlayback) return;
        }
        await catchUpWithOtherTab(svc, behind.since);
        // Paused, or pressed again, while that was read: the later press stands.
        if (attempt !== playAttempts || !wantsPlayback) return;
      } else if (await pickUpBeforePlay()) {
        return;
      }
      await startLoadedEngine(svc);
    }
  },

  pause: async () => {
    // A play already asked of the engine, which has reported nothing of it yet.
    const starting = startingPlayback;
    pausePressed();
    stopPlayOnThroughStall();
    clearPlaybackIntent();
    // A start's load on its way (the sleep timer firing then): it loads paused, never played
    // over this pause once loaded, and a press from here turns its play on again
    // (`pressDuringStart`).
    const start = pressableStart();
    if (start) start.play = false;
    const svc = await ensureService();
    // Also pause while still `loading`: an in-flight start would otherwise resolve
    // to `playing` and silently defeat the pause (e.g. the sleep timer firing while
    // the stream is buffering). The engine pause is idempotent in either state.
    const st = get().snapshot.state;
    if (pickUpWait) settlePickUpWaitPaused();
    if (st !== 'playing' && st !== 'loading') {
      // The store's book shows paused while the engine plays another book (the car's, not
      // adopted, `otherBookNotAdopted`): the sound stops all the same. So does a play on its way
      // to the engine, the book still shown paused.
      if (starting || engineOtherBookPlays()) await svc.pause();
      return;
    }
    // Shown paused at once, as a press turns it off: a Cast receiver says nothing of the queue
    // until it lands, and a spinner left meanwhile reads as sound playing (the sleep timer's
    // grace would never resume it) and takes the next press for a pause.
    if (start && pressableStart() === start) showStartPaused();
    // The engine plays another book (the car's, not adopted): that book stops too, and the
    // store's book, still shown playing, shows paused where it was last heard; not while a
    // load of the store's holds the engine (`pauseOwnBook`).
    await pauseOwnBook(svc);
  },

  retry: async (askedAt) => {
    if (askedAt === undefined && get().nowPlaying) playPressed();
    // If the failure was at the resume-lookup stage, re-run the resume path (re-fetch
    // progress) rather than reloading at a stale 0 - this is the recovery for the
    // fail-safe in playBook.
    if (resumeLookupFailed && lastPlayRequest) {
      // `resumeLookupFailed` stands until the start takes the book's place (`leaveLoaded`), so a
      // play pressed again while this one still asks looks the place up again, never reloading the
      // book at the 0 it shows.
      const { connectionId, libraryId, book, chapterData } = lastPlayRequest;
      // A start of a file the listener chose since (`placeShown`), as no save holds a 0:00: the
      // lookup would find the place before it. Any other place chosen is saved, and found.
      const chosenStart = get().nowPlaying && !placeUnread(get()) && selectBookPosition(get()) <= 0;
      // Like the reload below, never rejects (its callers are presses): a start that fails
      // shows where the book is, in its error state.
      await get()
        .playBook(
          connectionId,
          libraryId,
          book,
          chapterData,
          undefined,
          chosenStart ? get().snapshot.trackIndex : undefined,
          undefined,
          undefined,
          undefined,
          askedAt,
          // The play press told of above, else none (the sleep timer's shake).
          noPress(),
        )
        .catch((err: unknown) => console.warn('[player] could not start playback', err));
      return;
    }
    const asked = get().nowPlaying;
    if (!asked) return;
    // A place the engine can't play (past its own measure of the file, `pastMeasure`): it would
    // clamp there and run on into the next file, heard before its fault stops it. The book stays
    // in error at its place, nothing played, until the listener moves it back. Not when a
    // download of the book landed meanwhile (the reload would be of its files, another
    // engine's measure), nor where another tab played it on (`otherTabPlayed`, read below).
    // Before the attempt begins: a refused press leaves the play state as it found it.
    if (stuckPastMeasure(asked)) {
      clearPlaybackIntent();
      // Faulted: a play the engine makes by itself is paused again (and asks this again), as
      // the engine sits paused at its measure; its pause, if one is out, is of no play of ours.
      markFaulted(asked, false);
      const { snapshot } = get();
      if (snapshot.state !== 'error') set({ snapshot: { ...snapshot, state: 'error' } });
      return;
    }
    // Rebuild the engine's items from the known-good book position so a failed/
    // unreachable stream is re-requested (a dead AVPlayerItem can't recover via
    // play() alone), then resume. Never reload below the resume floor, so a transient
    // bad 0 in the snapshot can't be re-loaded. The watchdog is armed from here, so
    // even if the reload's event stream is noisy it still surfaces an error if it
    // never plays.
    beginPlaybackAttempt(askedAt);
    const attempt = playAttempts;
    const svc = await ensureService();
    // Reloaded where another tab left the book, when one played it on meanwhile.
    const behind = otherTabPlayed;
    const shared =
      behind && sameConnection(behind.connectionId, asked.connectionId)
        ? await otherTabsPlace(behind.since).catch(() => null)
        : null;
    // The book as it stands after those awaits: a hot-swap that landed meanwhile replaced it
    // (its queue is the one to reload), and a stop or another book leaves nothing to retry.
    const np = get().nowPlaying;
    if (!np || !sameBook(np, asked)) return;
    // A move to another tab's place still out, on that book: the hot-swap moved it onto its
    // queue (`moveLateTabSeek`).
    const place = shared ?? (lateTabSeek?.np === np ? lateTabSeek.place : null);
    let at: { index: number; positionInTrack: number } = place ?? reloadPlace(np);
    let loaded = np;
    // A download of this book that landed while it failed, one the hot-swap could not take
    // (a dead stream refuses a gapless swap): the reload is of the download's files, at
    // the same file and place in it (fe#278). The same press otherwise: the floor, the
    // place another tab left, and the pick-up check of a book left for long all stand. In
    // whatever order the download plays: nothing is playing for a new order to cut into.
    // Not while a load holds the store, whose place is not this book's yet (`loadingBook`).
    const onto =
      !get().loadingBook && startsInFlight === 0 && streamsDownloadedFile(np)
        ? localSwapOf(np, { trackIndex: at.index, position: at.positionInTrack }, true)
        : null;
    // A book another tab finished starts again from its start, which in another order is
    // not where its first file is (the floor stays 0: `adoptTabPlace`).
    let swap = onto && place?.finished ? { ...onto, index: 0, positionInTrack: 0 } : onto;
    const track = swap ? swap.queue.tracks[swap.index] : np.queue.tracks[at.index];
    // The reload is onto the stream for a download that is gone (`streamSwapOf`).
    let toStream = false;
    if (track?.local) {
      // The registry can outlive the bytes (including an evicted browser cache). A store that
      // can't be read is no miss: the download is still taken.
      const moves = localMoves;
      const present = await downloadEngine.fileExists(track.url, true);
      if (get().nowPlaying !== np || playAttempts !== attempt || !wantsPlayback) return;
      // The listener moved while it was checked: the press reloads from there.
      // The same press, already told of.
      if (localMoves !== moves) return get().retry(askedAt ?? playAskedAt);
      if (!present || !downloadedEntryOf(np)) {
        const api = resolveClient(np.connectionId);
        if (!api) return get().stop();
        // A book still streaming (the gone copy was only `onto`) reloads its own streams, as
        // its start addressed them (a transcoded one stays transcoded).
        swap = np.queue.tracks.some((t) => t.local)
          ? streamSwapOf(np, api, at.index, at.positionInTrack)
          : null;
        toStream = swap !== null;
      }
    }
    // Taken only once the press goes on to reload: a check above that gave up leaves the
    // floor and the next start's reason as they were.
    if (place) adoptTabPlace(np, place);
    if (swap) {
      const moved = commitSourceSwap(np, swap, true);
      if (!moved) return;
      loaded = moved;
      at = swap;
    }
    const named = namedQueue;
    ownLoadTakesEngine();
    const movesBeforeLoad = localMoves;
    // A seek: its transient zero is no move to the start (`pendingSeek`).
    try {
      await engineMove(
        loaded,
        at.index,
        at.positionInTrack,
        () =>
          svc.load(
            loaded.queue.tracks,
            at.index,
            at.positionInTrack,
            loaded.queue.chapterClips,
            bookRefOf(loaded),
          ),
        true,
      );
    } catch (err) {
      if (toStream) {
        failedStreamLoad(svc, loaded, at, movesBeforeLoad);
        return;
      }
      // Refused (Android's `ERR_NO_CONTROLLER`): the engine holds what it held, nothing if it was
      // emptied, and a report of that is still no place of this book's.
      if (get().nowPlaying === loaded) {
        namedQueue ??= named;
        // Nothing is on its way to play: said now, not by the watchdog in a few seconds. The
        // engine is paused as after a stall, unfenced (a play it reports from here is a new one),
        // but not when it plays another book (the car's).
        if (playAttempts === attempt && wantsPlayback) {
          clearPlaybackIntent();
          set({ snapshot: { ...get().snapshot, state: 'error' } });
          haltAndPersist();
          if (!engineHoldsAnother()) quietly(svc.pause());
        }
      }
      throw err;
    }
    // A stop or another book stands. A source swap of this book committed meanwhile (a
    // download a Cast route remembers, or a gapless web swap) does not play by itself: the
    // press still plays.
    const now = get().nowPlaying;
    if (!now || !sameBook(now, loaded)) return;
    await svc.setRate(get().rate);
    // Paused while it loaded (a Cast receiver answers only once it took the queue), and no play
    // pressed since: that stands, as over a start (`playBook`), not the engine's own play. A play
    // since stands though the stall watchdog ended its attempt, as the Retry's own does.
    if (pausedAttempt === playAttempts) {
      await svc.pause();
      return;
    }
    await startLoadedEngine(svc);
  },

  seekBook: async (bookPosition, file) => {
    const np = get().nowPlaying;
    if (!np || !Number.isFinite(bookPosition)) return;
    const clamped =
      np.queue.total > 0
        ? Math.max(0, Math.min(bookPosition, np.queue.total))
        : Math.max(0, bookPosition);
    const svc = service ?? (await ensureService());
    const seeking = seekOf(np);
    const target = file
      ? locateBookPlace(np.queue, np.libraryId, clamped, file)
      : locate(np.queue.offsets, clamped, get().landingPlace().trackIndex);
    moveListeningSpan(endAt(np, target.index, target.positionInTrack));
    userMoved({ np, trackIndex: target.index, position: target.positionInTrack });
    // A faulted engine sits in another file than the snapshot's (`engineFault`): it is put in
    // the target's by its index, never sought within whatever file it is in. So is one in
    // error: a failed item may never settle a seek (iOS), while a rebuild settles at once.
    const unheard = reportsUnheard();
    await listenerMove(np, target.index, target.positionInTrack, (fileIndex, seconds) =>
      target.index === get().snapshot.trackIndex &&
      (!seeking || seeking.trackIndex === target.index) &&
      !unheard
        ? svc.seekTo(seconds, fileIndex)
        : svc.skipToTrack(fileIndex, seconds),
    );
    void persist();
  },

  seekInTrack: async (positionInTrack) => {
    if (!Number.isFinite(positionInTrack)) return;
    const svc = service ?? (await ensureService());
    const { nowPlaying: np, snapshot } = get();
    // The file the screens show (`atShownPlace`), not the snapshot's: they differ on a book whose
    // place could not be read.
    const { trackIndex } = get().landingPlace();
    const dur =
      trackIndex === snapshot.trackIndex
        ? snapshot.duration
        : (np?.queue.tracks[trackIndex]?.duration ?? 0);
    const pos = Math.max(0, dur > 0 ? Math.min(positionInTrack, dur) : positionInTrack);
    if (np) moveListeningSpan(endAt(np, trackIndex, pos));
    userMoved(np ? { np, trackIndex, position: pos } : undefined);
    // A faulted engine sits in another file than the snapshot's (`engineFault`): put in it.
    // So is one in error, rebuilt (`seekBook`).
    const unheard = reportsUnheard();
    await listenerMove(np, trackIndex, pos, (file, seconds) =>
      unheard || trackIndex !== snapshot.trackIndex
        ? svc.skipToTrack(file, seconds)
        : svc.seekTo(seconds, file),
    );
    void persist();
  },

  goToTrack: async (index) => {
    const np = get().nowPlaying;
    if (!np) return;
    const i = Math.max(0, Math.min(index, np.queue.tracks.length - 1));
    const svc = service ?? (await ensureService());
    moveListeningSpan(endAt(np, i, 0));
    userMoved({ np, trackIndex: i, position: 0 });
    await listenerMove(np, i, 0, (file, seconds) => svc.skipToTrack(file, seconds));
    void persist();
  },

  landingPlace: () => {
    const { nowPlaying: np, snapshot } = get();
    const seeking = seekOf(np);
    const { trackIndex, position } = seeking ?? atShownPlace({ nowPlaying: np, snapshot }).snapshot;
    return { trackIndex, position };
  },

  skipSeconds: async (delta) => {
    const np = get().nowPlaying;
    if (!np || placeUnread(get())) return;
    const here = get().landingPlace();
    if (!Number.isFinite(here.position)) return;
    // In play order: never over a file of unknown length.
    const to = skipPlace(np.queue, here.trackIndex, here.position, delta);
    // No whole-book timeline (no file's length known): in this file, or to the start of the one
    // before it.
    if (np.queue.total <= 0) {
      await (to.index === here.trackIndex
        ? get().seekInTrack(to.positionInTrack)
        : get().goToTrack(to.index));
      return;
    }
    // As a file place, not by whole-book seconds: files of unknown length share those.
    const file = fileOf(np, to.index);
    await get().seekBook(
      toBookPosition(np.queue.offsets, to.index, to.positionInTrack),
      file ? { path: file, pos: to.positionInTrack } : undefined,
    );
  },

  setRate: async (rate) => {
    const clamped = clampRate(rate);
    const changed = clamped !== get().rate;
    set({ rate: clamped });
    // The span at the old speed ends here; the next runs at the new one.
    if (changed) {
      cutListeningSpan();
      localSpeedSets++;
    }
    // Saved with the book it was set for, read before the engine's await: an adoption landing
    // in it would take the save (and this book's speed would go unsaved).
    void persist();
    // Not while the engine holds another book (`engineHoldsOtherBook`: the car's, not
    // adopted): its speed would be that book's. The speed is the store's book's, saved with
    // it, and the engine takes it at that book's next load (a play press reloads it).
    if (service && !engineHoldsOtherBook()) await service.setRate(clamped);
  },

  setOutputVolume: async (volume) => {
    const gain = clampVolume(volume);
    // Nothing to do when the engine is already at this gain. With no engine at all there
    // is nothing to remember either - a fresh one starts at full volume (and `playBook`
    // re-asserts that), so the cache must not run ahead of an engine that doesn't exist.
    if (!service || gain === outputVolume) return;
    outputVolume = gain;
    await service.setVolume(gain);
  },

  stop: async () => {
    const stopped = get().nowPlaying;
    const stopping = selectBookKey(get());
    const generation = playGeneration;
    // A start made since (`claimPlayer`) put its book in the store (loading, loaded, or failed
    // with the book shown). One still looking its book up, or that came to nothing, left the
    // stopped book loaded: it is unloaded.
    const started = () => playGeneration !== generation && get().nowPlaying !== stopped;
    // A play-on still waiting (`playOnDue`) would start the book again while its place saves.
    playOnStops++;
    clearPlaybackIntent();
    cancelOtherBookDeadline();
    stopSaveLoop();
    closeListeningSpan();
    await saveForStop(stopping);
    // A book was started while the place saved (a switch of person whose route starts the
    // new person's book at once, the same book played again): it owns the engine now, and a
    // reset would cut it off and leave the player with nothing. By the start, not the book
    // shown: the same book started again is another play, and one that failed still holds
    // what the listener asked for after the stop.
    if (started()) return;
    invalidateProgressLists();
    if (service) await service.reset();
    if (started()) return;
    set({ nowPlaying: null, snapshot: { ...INITIAL_SNAPSHOT, rate: get().rate } });
  },

  finishBook: () => {
    const np = get().nowPlaying;
    if (!np) return null;
    const finished: FinishedBook = {
      connectionId: np.connectionId,
      libraryId: np.libraryId,
      path: np.path,
      title: np.title,
      author: np.author,
      cover: np.cover,
      ...(np.episode ? { episode: true as const } : {}),
    };
    // Mirror stop()'s teardown, but the forced-finished save must be the LAST write for
    // this book (the server is last-write-wins), so we do NOT call stop()'s ordinary
    // persist. `persist({ forceFinished })` captures nowPlaying synchronously before we
    // null it below, so the finished save carries the right identity even as state clears.
    clearPlaybackIntent();
    cancelOtherBookDeadline();
    stopSaveLoop();
    sendFinish(np);
    void persist({ forceFinished: true }).then(refreshLocalPlaces);
    set({ nowPlaying: null, snapshot: { ...INITIAL_SNAPSHOT, rate: get().rate } });
    // Tear the engine down first, THEN delete the local copy (if enabled) so the files
    // aren't in use by the player when they're removed. Fully best-effort.
    void (async () => {
      if (service) await service.reset();
      if (!useSettings.getState().autoDeleteFinished) return;
      const key = downloadKey(finished.connectionId, finished.libraryId, finished.path);
      if (useDownloads.getState().entries[key]?.status !== 'downloaded') return;
      await useDownloads
        .getState()
        .remove(finished.connectionId, finished.libraryId, finished.path)
        .catch(() => undefined);
    })();
    return finished;
  },

  showRoutePicker: async () => {
    const svc = service ?? (await ensureService());
    await svc.showRoutePicker?.();
  },

  adoptLoaded: (book, reread) => adoptLoadedBook(book, reread),
}));

/**
 * The player store. `usePlayer.getState()`, `setState` and `subscribe` are the live state,
 * for the store's own logic and every reader outside React (the car, the widgets, Cast, the
 * sleep timer, the reader's narration; the lock screen, Now Playing and the watch are fed by
 * the native side and never read this at all). `usePlayer(selector)`, the hook components
 * read, is what is SHOWN (`quietOffScreen`): the same in front, but off screen (the app in
 * the background, a hidden tab) a tick of the place is not shown, so a player left open
 * does not redraw once a second for nobody. Everything else is shown at once, the place
 * with it: a play or a pause, another file, another speed, another book, a load, an error.
 * Back on screen the live place shows at once.
 */
export const usePlayer = quietOffScreen(playerStore, 'snapshot', isPlaceTick);

/** Whether `live` is the snapshot `shown` only further on: the engine's progress tick
 * (about once a second while playing), or a seek. Its state, its file and its speed are
 * the same; only the place in the file and that file's length may differ. */
function isPlaceTick(shown: PlaybackSnapshot, live: PlaybackSnapshot): boolean {
  return (
    shown.state === live.state && shown.trackIndex === live.trackIndex && shown.rate === live.rate
  );
}

/**
 * Hold `persist` (see `saveHold`) and return the release. `flush` (the default) saves
 * the place once on release, so listening done while held is not lost; pass false when
 * the hold ended in a move to another device's place (that place is already saved, and
 * the engine may not have reported the move yet). Ends by itself after
 * `SAVE_HOLD_MAX_MS`, flushing: by its timer, or by the next save past that deadline when
 * the timer cannot fire (see `persist`). A second hold replaces the first, and takes over a
 * cut it owes. A flushing release also makes the cut asked while held (`cutListeningSpanNow`:
 * the app leaving, its server back, the page hidden), the place now trusted.
 */
export function holdSaves(): (opts?: { flush?: boolean }) => void {
  const cutOwed = saveHold?.cutOwed;
  if (saveHold) clearTimeout(saveHold.timer);
  const hold: NonNullable<typeof saveHold> = {
    timer: setTimeout(() => release(), SAVE_HOLD_MAX_MS),
    expiresAt: Date.now() + SAVE_HOLD_MAX_MS,
    ...(cutOwed ? { cutOwed } : {}),
  };
  saveHold = hold;
  function release(opts?: { flush?: boolean }) {
    if (saveHold !== hold) return; // already released, or replaced
    clearTimeout(hold.timer);
    saveHold = null;
    if (!(opts?.flush ?? true)) return;
    void persist();
    if (hold.cutOwed) cutSpanOf();
  }
  return release;
}

/** Stay on a place offer is a choice of the loaded book's current place. Not a move: a move
 * to another tab's place given up on (`lateTabSeek`) stands, since the engine goes there if it
 * lands, and the store follows, or the floor left behind would refuse every save. */
export function chooseLoadedPlace(): void {
  choosePlaceHere();
}

/** The listener's own moves so far (`localMoves`). */
export const localMoveCount = (): number => localMoves;

/** When the listener last started playback here, including from the system controls. */
export const localPlayAskedAt = (): number => playAskedAt;

/** The listener told of a downloaded book's late place (`onLatePlace`). */
let latePlaceListener: ((bookKey: string, late: LatePlace, moves: number) => unknown) | null = null;

/** Be told when a downloaded book that started without its server's place (the server had
 * not answered within `DOWNLOADED_PLACE_WAIT_MS`) gets that place after all (one listener:
 * `place-reconcile.ts`, which applies its rule to it as to a check's answer). Told only while
 * the book is still the loaded one and the listener has not moved in it since its load
 * landed (`moves`, the `localMoveCount` then, for the listener to check again after its own
 * awaits). Returns the unsubscribe. */
export function onLatePlace(
  listener: (bookKey: string, late: LatePlace, moves: number) => unknown,
): () => void {
  latePlaceListener = listener;
  return () => {
    if (latePlaceListener === listener) latePlaceListener = null;
  };
}

/** Tell the late place listener of `late`, the server's answer for the book `key` just loaded,
 * when it comes and nothing has moved the book since (a seek of the listener's own, another
 * book, a start again: each counts in `localMoves`). */
function followLatePlace(late: Promise<LatePlace | null>, key: string) {
  const moves = localMoves;
  void late.then((answer) => {
    if (!answer || localMoves !== moves) return;
    const now = usePlayer.getState();
    if (selectBookKey(now) !== key || now.loadingBook) return;
    void latePlaceListener?.(key, answer, moves);
  });
}

/** Be told when the loaded book is played again after `LONG_PAUSE_MS` or more of pause
 * (one listener: `place-reconcile.ts`). Called synchronously from the engine
 * subscription, before the play's save loop starts; or, for a Play press in the foreground,
 * before the engine starts, which waits up to `PICK_UP_WAIT_MS` for the promise it returns
 * (`pickUpBeforePlay`). Returns the unsubscribe. */
export function onPickedUpAgain(listener: () => unknown): () => void {
  pickedUpAgainListener = listener;
  return () => {
    if (pickedUpAgainListener === listener) pickedUpAgainListener = null;
  };
}

/**
 * Stop playback (persisting the final position) when the playing book was loaded
 * through the given connection. Books playing through another connection keep going:
 * their token stays valid. Matched by the stable connection id, so it works regardless
 * of ApiClient instances being rebuilt when the connection list changes, and by the id it
 * moved from (`sameConnection`): a book loaded before another tab's identity migration
 * renamed its connection still names the old one (`applyStored`).
 */
export async function stopPlaybackForConnection(connectionId: string): Promise<void> {
  const playing = usePlayer.getState().nowPlaying?.connectionId;
  if (playing !== undefined && sameConnection(playing, connectionId))
    await usePlayer.getState().stop();
}

/**
 * Stop playback through the connection and wait out the stop's span close, which waits its
 * turn into the outbox (`closeSpan`): past that turn (`appendInTurn` of nothing, behind it),
 * the outbox holds the span. Run before a removal's purges, by the removing tab
 * (`teardownBeforeTokenRevoke`) and by a tab playing through the connection when told of it,
 * or when a sign-in retires it (`removed-in-other-tab.ts`): done after them, the place and
 * the span landed once they were purged.
 */
export async function stopPlaybackAndCloseSpan(connectionId: string): Promise<void> {
  await stopPlaybackForConnection(connectionId);
  await appendInTurn(connectionId, []).catch(() => undefined);
}

/**
 * The shared teardown rule for every token-revoking path (sign-out in
 * use-sign-out.ts, remove-connection in connections-section.tsx): stop playback
 * through the connection first, so the final position persists while its token is
 * still valid, then flush THIS connection's saves so they land before the connection
 * (and with it, those saves) is purged (`flushConnectionSaves`). One helper so a new step
 * can't be added to one path and forgotten in the other. The outbox is sent only once the
 * stop's span is in it (`stopPlaybackAndCloseSpan`): sent at once, the send found the outbox
 * without the span, which then landed after the token was revoked and went with the
 * connection's purge. On the web, a tab playing through the connection stops and sends its
 * own meanwhile, while the token still works (`tellOtherTabsGoing`, a bounded wait;
 * `removed-in-other-tab.ts`).
 */
export async function teardownBeforeTokenRevoke(connectionId: string): Promise<void> {
  // The other tabs' wait (at least its answer window) runs beside this tab's own stop.
  await Promise.all([stopPlaybackAndCloseSpan(connectionId), tellOtherTabsGoing(connectionId)]);
  await flushConnectionSaves(connectionId);
}

/**
 * Send a connection's waiting saves: its offline replay queue (`flushConnection`, not
 * `flushQueue`: the latter no-ops while the ACTIVE server is offline, which would skip this
 * last-chance sync when removing a still-reachable background connection), Sync v2's
 * listening outbox, the ebook reader's queued places and the waiting bookmarks. Run before its token is revoked,
 * by the removing tab and by another tab playing through it (`removed-in-other-tab.ts`).
 */
export async function flushConnectionSaves(connectionId: string): Promise<void> {
  await Promise.all([
    // A rollback can transfer held or unreachable listens into the legacy queue. Give
    // those their last send too, once the outbox has finished with this connection.
    flushOutbox(connectionId, { lastChance: true }).finally(() =>
      flushConnection(connectionId, { lastChance: true }).catch(() => undefined),
    ),
    // The ebook reader's queued places too (Bridge Phase 3b).
    flushReadingConnection(connectionId, { lastChance: true }).catch(() => undefined),
    // And the bookmarks waiting on the device for the server (fe#356).
    sendBookmarksBeforeRemoval(connectionId),
  ]);
}

/** The same track ids in the same order (a track's id is its file's path, `trackIdOf`). */
const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);
/** A queue's track ids, in its order. */
const idsOf = (queue: Pick<BookQueue, 'tracks'>) => queue.tracks.map((t) => t.id);
/** The track ids of a chapters answer's files (`bookFileSpecs`), in its order. */
const specIds = (specs: { path: string }[], libraryId: number) =>
  specs.map((s) => trackIdOf(libraryId, s.path));

/** The replacement source and place. A download with a different set of files can shift
 * the position on the whole-book timeline. Removal keeps the loaded order and offsets. */
type SourceSwap = {
  queue: BookQueue;
  cover: string | undefined;
  index: number;
  positionInTrack: number;
  shift: number;
  sameOrder: boolean;
};

/**
 * Where the loaded book lands on its download's files, from `at` (a track of its queue and
 * the seconds into it), or null when there is nothing to move onto: no download, every
 * track local already, or a download of the same files in an order the engine doesn't play
 * (unless `anyOrder`: a reload, with nothing playing for a new order to cut into). The
 * download takes the chapters the book was started from when they give it the loaded
 * queue's order (`adoptStartedChapters`). See `switchCurrentBookSource`.
 */
function localSwapOf(
  nowPlaying: NowPlaying,
  at: { trackIndex: number; position: number },
  anyOrder = false,
): SourceSwap | null {
  const landed = downloadedEntryOf(nowPlaying);
  if (!landed || landed.manifest.files.length === 0) return null;

  // Already playing from local? (every track points at a downloaded uri) → nothing to do.
  const localUris = new Set(landed.manifest.files.map((f) => f.localUri));
  if (nowPlaying.queue.tracks.every((t) => localUris.has(t.url))) return null;

  // The order the manifest plays once it takes the start's chapters: its own book with
  // those chapters (`chaptersRefresh` reads it that way), which must be the engine's.
  const started = lastPlayRequest;
  const takenOrder = started?.chapterData
    ? bookFileSpecs(landed.manifest.book, started.chapterData)
    : [];
  if (
    started?.chapterData &&
    lastPlayRequestFor(nowPlaying) === started &&
    sameIds(specIds(takenOrder, nowPlaying.libraryId), idsOf(nowPlaying.queue))
  ) {
    adoptStartedChapters(nowPlaying, started.chapterData);
  }
  const dl = downloadedEntryOf(nowPlaying) ?? landed; // with the chapters it took, if any
  const local = localFromManifest(dl.manifest);
  // The connection's client as it is now: a stream track left in the queue carries its token.
  const queue = buildBookQueue(
    resolveClient(nowPlaying.connectionId),
    nowPlaying.libraryId,
    dl.manifest.book,
    dl.manifest.chapters ?? undefined,
    local,
    useSettings.getState().virtualChapterInterval,
  );
  const sameOrder = sameIds(idsOf(queue), idsOf(nowPlaying.queue));
  if (!sameOrder && !anyOrder) {
    const held = new Set(queue.tracks.map((t) => t.id));
    const sameFiles =
      queue.tracks.length === nowPlaying.queue.tracks.length &&
      nowPlaying.queue.tracks.every((t) => held.has(t.id));
    if (sameFiles) return null; // the same files in an order the engine doesn't play
  }
  // The same file (track ids are path-keyed); whole-book seconds only for a file the
  // download doesn't hold.
  const from = toBookPosition(nowPlaying.queue.offsets, at.trackIndex, at.position);
  const sameFile = trackIndexById(queue, nowPlaying.queue.tracks[at.trackIndex]?.id);
  const { index, positionInTrack } =
    sameFile >= 0 ? { index: sameFile, positionInTrack: at.position } : locate(queue.offsets, from);
  // How far the place moves on the download's timeline (0 in the engine's order): the
  // resume floor moves with it, or the slip guard would refuse every later save of a place
  // that now reads lower.
  const shift = toBookPosition(queue.offsets, index, positionInTrack) - from;
  return { queue, cover: local.artwork, index, positionInTrack, shift, sameOrder };
}

/** Readdress the loaded files in place on the timeline, including files from an older
 * download whose order differs from the server's. */
function streamSwapOf(
  np: NowPlaying,
  api: ApiClient,
  index: number,
  positionInTrack: number,
): SourceSwap | null {
  const request = lastPlayRequestFor(np);
  const transcode =
    !!request && webTranscodeFromCache(np.connectionId, request.book, request.chapterData);
  const tracks = restreamTracks(np.queue.tracks, api, np.libraryId, np.path, { transcode });
  if (!tracks) return null;
  return {
    queue: { ...np.queue, tracks },
    cover: tracks[0].artwork,
    index,
    positionInTrack,
    shift: 0,
    sameOrder: true,
  };
}

/** Keep the stream and the chosen place for Retry when a replacement source can't load.
 * The engine may still have the deleted file open. `at` is the place the load was asked for,
 * when the listener made no move since `moves`; else the move stands (`reloadPlace`). */
function failedStreamLoad(
  svc: PlaybackService,
  np: NowPlaying,
  at: { index: number; positionInTrack: number },
  moves: number,
) {
  const { nowPlaying, snapshot } = usePlayer.getState();
  if (nowPlaying !== np) return;
  const { index, positionInTrack } = localMoves === moves ? at : reloadPlace(np);
  endHistory();
  closeListeningSpan();
  clearPlaybackIntent();
  pauseFaultedEngine(svc, np, snapshot.state);
  usePlayer.setState({
    snapshot: { ...snapshot, ...shownAt(np, index, positionInTrack, snapshot), state: 'error' },
  });
  haltAndPersist();
}

/**
 * The store moves onto the replacement queue (`swap`), only while `nowPlaying` is still its
 * book: a stop, a sign-out, a switch of person or another start while the swap was out
 * must not bring it back, nor move another book's floor. The book as committed, or null
 * when it is no longer the store's.
 */
function commitSourceSwap(
  nowPlaying: NowPlaying,
  swap: SourceSwap,
  reloading = false,
): NowPlaying | null {
  releaseSwapHold(nowPlaying);
  const { nowPlaying: now, snapshot: at } = usePlayer.getState();
  if (now !== nowPlaying) return null;
  if (reloading) {
    // Retry already chose a guarded place. Its file and seconds are known in the new order.
    resumeFloor = {
      position: toBookPosition(swap.queue.offsets, swap.index, swap.positionInTrack),
      trackIndex: swap.index,
    };
  } else {
    // An engine place played on past a file of unknown length leaves the floor behind it in
    // play order, at seconds the download's timeline (measuring that file) reads as later: the
    // floor first takes the place's file, as the next save would (`persist`, never a seek's).
    const here = {
      position: toBookPosition(nowPlaying.queue.offsets, at.trackIndex, at.position),
      trackIndex: at.trackIndex,
    };
    if (!seekOf(nowPlaying) && floorGap(nowPlaying, here) === -Infinity) {
      resumeFloor = {
        position: nowPlaying.queue.offsets[here.trackIndex] ?? here.position,
        trackIndex: here.trackIndex,
      };
    }
    const position = Math.max(0, resumeFloor.position + swap.shift);
    const index = resumeFloor.trackIndex;
    const file = trackIndexById(swap.queue, nowPlaying.queue.tracks[index]?.id);
    // Within a millisecond: `shift` is a difference of sums of seconds, so it can miss the
    // offsets' own difference in the last bits.
    const followsFile =
      file >= 0 &&
      Math.abs(swap.queue.offsets[file] - nowPlaying.queue.offsets[index] - swap.shift) < 0.001;
    resumeFloor = {
      position,
      trackIndex: followsFile ? file : locate(swap.queue.offsets, position, swap.index).index,
    };
  }
  const committed = { ...nowPlaying, cover: swap.cover ?? nowPlaying.cover, queue: swap.queue };
  // A faulted engine is still one on the download's queue (`engineFault`): the swap put it at
  // the place the store shows, and a press must still reload it there, never just resume it.
  // So is a fault an ask called off (a late refusal brings it back), and an ask still
  // standing: the engine has not played on from it yet (`moveAsk`).
  moveAsk(nowPlaying, committed, { trackIndex: swap.index, position: swap.positionInTrack });
  // The store's place moves onto the download's queue with it, by the file: the engine's
  // report of the download's index can be held back (a stream in `error` holds every
  // report but `playing`), and the stream's index read through the download's queue is
  // another file's place. A file the download lacks lands where the swap put it.
  const moved = ontoQueue(at, nowPlaying.queue, swap.queue, {
    trackIndex: swap.index,
    position: swap.positionInTrack,
    duration: swap.queue.tracks[swap.index]?.duration ?? at.duration,
  });
  usePlayer.setState({ nowPlaying: committed, snapshot: moved });
  return committed;
}

/**
 * Hot-swap the currently-playing book onto its local files the moment its download
 * finishes, in the same file at the same place in it and in the same play state.
 * `playBook` already prefers local when a book is downloaded *before* playback starts;
 * this covers the other order - downloading while it streams - so playback keeps going
 * when the network drops. Removal switches back to the stream in the loaded file order.
 * Shared by web and native.
 *
 * The download plays its files in the order the engine already plays them. One made in
 * another order (before the server's v2.4.0 natural order, retried while the new order
 * streams) takes the chapters this book was started from, as the start's own load would
 * have made it do (`adoptStartedChapters`): the engine streams that order, so the swap
 * changes only the files' urls. The track index, the place in the file and the whole-book
 * seconds stay what they were for everything that reads them: the saves and the resume
 * floor, the sleep timer, jump undo, the spoiler gates, a Cast receiver, the next start.
 * A download that can't be given that order (a book started with no chapters) leaves the
 * book streaming: moved onto its own order, the rest of the book would play in another
 * sequence, skipping files. Only a download holding other files moves the listener: to
 * the same file when it has it, else to the same whole-book place.
 *
 * The web copy follows the stream within the same file. A move that needs a different
 * file or a Cast transition retries from the place and route the listener reached.
 * A stop, a replacement book or a copy that never became playable ends the attempt.
 *
 * A book adopted at the end of its partial download and not heard since goes to this device's
 * own later place (`own`, read first) when the download now holds that file (`ownPlaceIn`).
 */
async function switchCurrentBookSource(own?: ProgressSave | null): Promise<void> {
  const state = usePlayer.getState();
  const { nowPlaying, snapshot } = state;
  if (!nowPlaying) return;
  const toStream = !downloadedEntryOf(nowPlaying);
  const atQuietEnd = () => quietAtPartialEnd && quietAdopted === contentKeyOf(nowPlaying);
  if (own === undefined && !toStream && atQuietEnd())
    return switchCurrentBookSource(await ownRecordOf(nowPlaying));
  if (toStream && !nowPlaying.queue.tracks.some((t) => t.local)) return;
  // Its place is still to be read, and the engine holds nothing of it: the download would be
  // loaded at 0:00, where a play from the lock screen starts and saves it. Retry looks the place
  // up and plays the download, as does a play once the listener chose a place.
  if (!toStream && placeUnread(state)) return;
  // A load holding the store (a start, an adoption's reload: `loadingBook`) leaves the
  // snapshot the PREVIOUS place until it lands, and so does a start of this same book at
  // another place, which holds nothing (`startsInFlight`): the swap runs once they are
  // over (`swapDue`). So does one while the engine plays another book (the car's, not
  // adopted: `otherBookReported`): a load of this book would cut that one off, and this
  // book's own report would end its adoption deadline. Nothing of this book plays to move
  // onto the download then: the swap waits for the engine to hold this book again (its
  // report, `createService`, or a start's or a load's end); a play press reloads it from the
  // download itself (`retry`), and an adoption replaces it.
  if (ownLoadHoldsEngine() || startsInFlight > 0 || engineHoldsOtherBook()) {
    swapDue = contentKeyOf(nowPlaying);
    return;
  }
  const api = resolveClient(nowPlaying.connectionId);
  if (!api) {
    // A download could play without its sign-in. Save the place and unload it now.
    if (toStream) await state.stop();
    return;
  }
  const at = toStream
    ? reloadPlace(nowPlaying, true)
    : {
        index: snapshot.trackIndex,
        positionInTrack: snapshot.position,
      };
  const swap = toStream
    ? streamSwapOf(nowPlaying, api, at.index, at.positionInTrack)
    : localSwapOf(nowPlaying, snapshot);
  if (!swap) return;
  const { queue, index, positionInTrack, sameOrder } = swap;
  // Playing on means the listener's intent, not an engine at `playing`. A short book
  // downloads in under a second, while its stream is still starting (the snapshot is
  // `loading`, or the engine has just begun and its `playing` has not reached JS yet).
  // iOS's `load` pauses the player (Android's keeps playWhenReady), so a swap that didn't
  // play left the story stopped on a Play button after a single tap (8b-1, a kid's first
  // story on an iPhone). And an engine still at `playing` with the intent gone is a pause or
  // a stop it has not reported yet (a stop saves the place first): playing on would undo it.
  const svc = toStream && service ? service : await ensureService();

  if (usePlayer.getState().nowPlaying !== nowPlaying) return;
  if (!toStream && !downloadedEntryOf(nowPlaying)) return;
  if (
    svc.deferLocalSwap?.(sameOrder, () => {
      if (usePlayer.getState().nowPlaying === nowPlaying) syncLoadedDownload();
    })
  )
    return;

  if (svc.isCasting?.()) {
    // Casting: the receiver streams the book from the server whatever the phone holds (a
    // cast builds server URLs from the tracks' paths), so a reload would only interrupt
    // it. The route keeps the phone's copy for when the book comes back to the phone. The
    // receiver's track indices read through the store's queue, so only a download in the
    // order it plays is taken. Other file sets wait for hand-back above.
    if (!sameOrder) return;
    svc.rememberLoad?.({
      tracks: queue.tracks,
      chapters: queue.chapterClips,
      book: bookRefOf(nowPlaying),
    });
    commitSourceSwap(nowPlaying, swap);
    return;
  }

  // A book at its end plays nothing: the stream is committed for the next press, which
  // reloads it (`faultedBook`), and no load runs the end of the book again. Nor one at its
  // partial download's end: the ended engine still wants to play, so a load would go on by itself,
  // or start the last file over (`playOnNow` goes on, for a press).
  const played = usePlayer.getState().snapshot.state === 'ended';
  // A play going on from that end still asks its server: the commit takes the book from under it
  // (`playOnNow`), so it is asked again on what the book has now.
  const goesOn = playingOn !== null && playingOn.np === nowPlaying && playingOn.due();
  if (toStream && (played || standsAtPartialEnd())) {
    const moved = commitSourceSwap(nowPlaying, swap);
    if (!moved) return;
    markFaulted(moved, false);
    filesGone = moved;
    const { snapshot: now } = usePlayer.getState();
    // The spinner of the play the commit ended.
    if (now.state === 'loading') usePlayer.setState({ snapshot: { ...now, state: 'paused' } });
    if (goesOn) await playPastPartialEnd();
    return;
  }

  // Loaded there as an adoption's reload is: still quiet, and checked as it plays.
  const place = own && !toStream && atQuietEnd() ? ownPlaceIn(nowPlaying, queue, own) : null;
  if (place) {
    const landed = commitSourceSwap(nowPlaying, { ...swap, ...place }, true);
    if (!landed) return;
    standAtPartialEnd(false);
    const playing = wantsPlayback || goesOn;
    usePlayer.setState({
      loadingBook: contentKeyOf(landed),
      snapshot: {
        ...snapshot,
        state: playing ? 'loading' : 'paused',
        trackIndex: place.index,
        position: place.positionInTrack,
        duration: fileDurationOf(queue, place.index, 0),
      },
    });
    return reloadAdopted(svc, landed, place, usePlayer.getState().rate, playing);
  }
  // The copy made again holds what that play asks its server for: played from there.
  if (goesOn && !toStream) return state.retry(Date.now());

  // The engine reports the download's track index before its swap or load returns: a load
  // from its call, a gapless swap from its switch (the stream reports its own until then).
  let committed: NowPlaying | null = null;
  const commit = () => {
    committed ??= commitSourceSwap(nowPlaying, swap);
    // A copy that finished buffering just after removal needs its stream back too.
    if (!toStream && committed && !downloadedEntryOf(committed)) syncLoadedDownload();
    return committed;
  };
  const hold: typeof swapHold = !sameOrder
    ? {
        nowPlaying,
        trackIndex: snapshot.trackIndex,
        queue,
        commit,
        live: !svc.swapTo,
        waiting: new Set<(ready: boolean) => void>(),
      }
    : null;
  if (hold) swapHold = hold;
  let outcome: SwapOutcome | undefined;
  try {
    if (svc.swapTo && !toStream) {
      // Gapless: keep streaming until the local file is buffered at this position. The
      // swap can be refused (e.g. the local source isn't servable on web) - in that
      // case leave nowPlaying on the streaming queue so playback keeps going.
      outcome = await svc.swapTo(
        queue.tracks,
        index,
        positionInTrack,
        queue.chapterClips,
        bookRefOf(nowPlaying),
        () => {
          if (hold) hold.live = true;
        },
      );
      if (outcome === 'swapped') commit();
    } else {
      // Onto the stream, the local files are going away: the stream is committed first, so
      // later presses keep it even if this load fails. Web loads too, since a refused gapless
      // swap would leave the active audio element on its deleted URL.
      const loadingBook = toStream ? commit() : nowPlaying;
      if (!loadingBook) return;
      // A paused book's place is not new: the load's `ready` and `paused`, or its failure,
      // would save it dated now, over another device's newer one. Quiet until it plays or
      // the listener moves it, as an adoption's reload is (`quietAdopted`).
      if (toStream && !wantsPlayback) quietAdopted = contentKeyOf(loadingBook);
      if (toStream && (isDeviceOnline() === false || !isReachable(loadingBook.connectionId))) {
        failedStreamLoad(svc, loadingBook, swap, localMoves);
        return;
      }
      // A play goes on through the load as a start's does: iOS's `load` pauses the player,
      // and that pause must read as the load's, not the listener's (`reloadAdopted`).
      if (wantsPlayback) beginPlaybackAttempt(playAskedAt, playIntent);
      // The ended engine still wants to play, and Android's load keeps that. So does one whose
      // files went at that end, the book moved back from it since (`filesGone`). Not waited for:
      // the calls reach the engine in order, and no other start gets in between.
      else if (standsAtPartialEnd() || filesGone === nowPlaying) quietly(svc.pause());
      const load = () => {
        const loading = svc.load(
          queue.tracks,
          index,
          positionInTrack,
          queue.chapterClips,
          bookRefOf(nowPlaying),
        );
        if (hold) hold.load = svc.loadGeneration?.();
        return loading;
      };
      // The load puts the engine at the place afresh, as a Retry does, and an engine that
      // measures the download's file short runs off it the same way: it is asked for the
      // place, in the queue the store holds until the commit (which moves the ask with the
      // place, `moveAsk`). Not a faulted book's: its fault stands, and an ask would end it.
      const asks = usePlayer.getState().nowPlaying === loadingBook && faultedBook !== loadingBook;
      const moves = localMoves;
      try {
        await (asks ? engineMove(loadingBook, at.index, at.positionInTrack, load) : load());
      } catch (err) {
        if (toStream) failedStreamLoad(svc, loadingBook, swap, moves);
        throw err;
      }
      // Committed before the rate and the play, so the play's `playing` (and the save loop
      // it starts) reads the engine's index through the download's queue.
      const landed = toStream ? loadingBook : commit();
      if (!landed || usePlayer.getState().nowPlaying !== landed) return;
      // The speed and the intent as they stand now: a speed set or a pause made while the
      // load was out reached the engine before it landed, and stands. So does a play asked
      // for while a paused book's load was out: iOS's `load` paused it again.
      await svc.setRate(usePlayer.getState().rate);
      if (wantsPlayback && usePlayer.getState().nowPlaying === landed) await startLoadedEngine(svc);
    }
  } finally {
    // A refused swap or a failed load: the hold must not outlive it. Only this swap's own:
    // a later swap of the same book that replaced it still moves the engine, and its hold
    // keeps the reports of the download's index off the stream's queue until it ends.
    if (hold && swapHold === hold) releaseSwapHold(nowPlaying);
    // Replaced by that later swap: a tab read waiting on this one is told it is over too,
    // not left to time out (it waits on the later hold next, `otherTabsPlace`).
    if (hold) for (const resume of hold.waiting) resume(true);
  }
  // Again from where the listener moved to (the download is read again there, so one
  // removed meanwhile ends it).
  const now = usePlayer.getState().nowPlaying;
  // Returned, not awaited: this attempt's queue and download map are freed while the
  // next one buffers.
  if (outcome === 'moved' && now && sameBook(now, nowPlaying)) {
    return switchCurrentBookSource();
  }
}

/**
 * `adoptLoaded` (Android): the playback service can hold a book JS never loaded (a
 * downloaded book the car started with no JS running, from the car snapshot's play spec), or
 * keep playing one after the app's JS restarted. Adopting it gives the store that book
 * exactly as `playBook` would have built it, without `svc.load` (the engine is already
 * playing it; a reload would cut the audio) unless the engine plays another file order:
 * - the item and chapters from `bookSourceOf` (the download manifest when it is downloaded:
 *   the queue the service built came from it; else through the query cache);
 * - `buildBookQueue` as `playBook` calls it (native never transcodes);
 * - in the engine's file order (`LoadedBook.files`, fe#134), since every later tick counts in
 *   it: none reported (iOS, Cast, older binaries) or the queue's own order changes nothing; a
 *   downloaded book in another order asks the server's chapters (for `SERVED_ORDER_WAIT_MS` at
 *   most), and when they come back in exactly the engine's order the queue is built from
 *   them, as the start JS lost built it (the download's files, streaming any it lacks), and
 *   the download takes them when it holds those files (`adoptStartedChapters`); anything else
 *   (offline, no answer, the server's in another order or with other files than the
 *   engine's) reloads the engine in the queue's order at the same file and in-file place
 *   (whole-book seconds for a file the queue lacks), the resume floor at that place and the
 *   play state kept (`reloadAdopted`: the one case that cuts the audio, briefly);
 * - the speed, place and play state the engine reports, read again once the source is read
 *   when the caller can (`reread`: the engine played on meanwhile, and a pause, a move or a
 *   speed change made then stands): `resumeFloor` is that place, so a stray low position
 *   can't be saved over it, and the bridge's snapshot is seeded (`adoptPlace`) so the next
 *   tick maps onto the right file;
 * - the intent from `playing`: a playing book starts the save loop and a listening span; one
 *   asked to play that still loads (the engine's last report `loading`: the car, a headset or
 *   a resumption started it a moment ago) is that asked play, followed as a press is
 *   (`loading`, the stall watchdog), its span and save loop from its `playing`; a paused one
 *   saves nothing until it plays (its place is the engine's, already saved by whoever played
 *   it, and a save now would date that place as new), and one played out at the end of a partial
 *   download stands there as the store's own does (`atPartialEnd`), its play going on past it
 *   when it was asked a moment ago (`playOnAdopted`, fe#748);
 * - the place reconcile's pick-up check (`onPickedUpAgain`): at once for a playing book,
 *   before its first save, and on the next play for a paused one, since the engine's place
 *   was never checked against the server (a car start plays its snapshot's place).
 * A different book already loaded is switched out the way `playBook` switches
 * (`switchBook`: none of its saves can land under the new path, and its stall timer can't
 * turn the adopted book into an error), and the output gain is restored to full after the
 * swap (`restoreOutputGain`: the engine's volume is sticky, and a fade cut off by the
 * switch or a JS restart would otherwise leave the adopted book quiet).
 * Gives up, changing nothing, when another book started while the item was being read, the
 * service plays another book or file order once read again, or a start is still on its way
 * (`startsInFlight`).
 */
async function adoptLoadedBook(
  service: LoadedBook,
  reread?: () => Promise<LoadedBook | null>,
): Promise<boolean> {
  // A play asked from outside that the store follows as its own book's is this other book's:
  // the engine's reports are held from here (`engineIsAnothers`).
  const followed = outsidePlay;
  const loadedKey = resolvedKeyOf(service);
  if (followed && contentKeyOf(followed.np) !== loadedKey) followed.other = true;
  const adoption = { key: loadedKey, ownLoad: false };
  const ownBefore = selectBookKey(usePlayer.getState());
  adopting.push(adoption);
  let adopted = false;
  try {
    adopted = await adoptNow(service, reread, adoption);
    return adopted;
  } finally {
    // Gave up on a receiver's book: it holds that book until the session ends (`receiverKeeps`).
    // Not once the store holds another book than when this began, nor while a load or a start
    // of the store's holds the engine.
    const gaveUp = !adopted && castRouted() && adoptionHoldsEngine() && !ownLoadHoldsEngine();
    adopting.splice(adopting.indexOf(adoption), 1);
    if (gaveUp && ownBefore === selectBookKey(usePlayer.getState())) receiverKeeps = ownBefore;
    // Gave up with the play still followed: the watchdog ends it, after its whole grace from
    // here, so the engine's book by now (another again) can be adopted first (the car sync
    // reads the engine once more).
    if (!adopted && adopting.length === 0 && outsidePlay === followed && followed?.other) {
      cancelStallWatchdog();
      armStallWatchdog();
    }
  }
}

/** `adoptLoadedBook` itself, for its record in `adopting`. */
async function adoptNow(
  service: LoadedBook,
  reread: (() => Promise<LoadedBook | null>) | undefined,
  adoption: { ownLoad: boolean },
): Promise<boolean> {
  // The service's book can name an old connection id (a play spec from a car snapshot
  // written before the identity migration): the store keeps the new one.
  let loaded = { ...service, connectionId: resolveConnectionId(service.connectionId) };
  // Another person's book (a car play spec of an older snapshot, a receiver's book of a
  // Cast session resumed after a switch) is never adopted: nothing of it saves to their
  // account (`mayActFor`).
  if (!mayActFor(loaded.connectionId)) return false;
  const before = usePlayer.getState().nowPlaying;
  let source: Awaited<ReturnType<typeof bookSourceOf>>;
  let id: string;
  let svc: PlaybackService;
  try {
    [source, id, svc] = await Promise.all([bookSourceOf(loaded), getDeviceId(), ensureService()]);
  } catch (err) {
    console.warn('[player] could not adopt the loaded book', err);
    return false;
  }
  if (!source) return false;

  const { connectionId, libraryId } = loaded;
  const ref = bookRefOf(loaded);
  const { book, local } = source;
  let chapterData = source.chapters;
  // The service's own file order (fe#134), when it reports one: a start in the server's new
  // order that Android's JS lost while it loaded leaves the engine in that order while the
  // download keeps its own. Every later tick counts in the engine's order, so the queue must
  // be in it: the server's chapters when they come back in exactly that order (a download
  // asks them once, here), else the engine is reloaded in the queue's order below. A queue's
  // track ids are its chapters' files' (`bookFileSpecs`).
  const engineIds = loaded.files?.length
    ? loaded.files.map((path) => trackIdOf(libraryId, path))
    : null;
  const inEngineOrder = (chapters: ChaptersResponse | undefined) =>
    engineIds !== null && sameIds(specIds(bookFileSpecs(book, chapters), libraryId), engineIds);
  let otherOrder = engineIds !== null && !inEngineOrder(chapterData);
  // The connection's client read at each use, never one taken before an await: a re-pair
  // meanwhile changed the token.
  const paths = new Set(bookFileSpecs(book, chapterData).map((file) => file.path));
  const needChapters = loaded.currentFile
    ? [loaded.currentFile, ...(loaded.files ?? [])].some((path) => !paths.has(path))
    : otherOrder;
  const served =
    needChapters && local ? await serverChaptersOf(ref, resolveClient(connectionId)) : null;
  if (reread) {
    // The engine played on while the book was read: where it is, whether it plays and at what
    // speed now (a pause, a move or a speed change made meanwhile stands), and nothing to
    // adopt once it plays another book or file order.
    const again = await reread().catch(() => null);
    if (!again || !sameLoad(again, service)) return false;
    loaded = { ...again, connectionId: loaded.connectionId };
  }

  // Asked again: the person may have switched while the source was read.
  if (!mayActFor(loaded.connectionId)) return false;
  // Another book started (or the same one was adopted) while we read, or a start is still
  // on its way (it switches the book after its awaits): theirs stands. So does a reload of
  // the store's book asked meanwhile (`retry` keeps the same `nowPlaying`): the engine read
  // above, before that load landed, still held the book it replaces.
  const now = usePlayer.getState();
  if (now.nowPlaying !== before || now.loadingBook !== null || startsInFlight > 0) return false;
  if (adoption.ownLoad) return false;

  /** The track ids of the files `chapters` hold. */
  const idsIn = (chapters: ChaptersResponse | undefined) =>
    new Set(specIds(bookFileSpecs(book, chapters), libraryId));
  const servedIds = served ? idsIn(served) : null;
  if (served && loaded.currentFile && servedIds?.has(trackIdOf(libraryId, loaded.currentFile))) {
    chapterData = served;
  } else if (served && inEngineOrder(served)) {
    // The engine plays the server's order: the queue is built from those chapters, as the lost
    // start built it (the download's files, streaming any it lacks), and the download takes
    // them when it holds those files (`adoptStartedChapters`). Nothing is reloaded.
    adoptStartedChapters(ref, served);
    chapterData = served;
    otherOrder = false;
  } else if (served && servedIds && engineIds) {
    // Online, the engine played files the download lacks, in an order that is no longer the
    // server's: the queue streams the server's files the download lacks, as a start online
    // builds it, and the engine is reloaded into that order, so the book plays on past the
    // downloaded part (D3, fe#185). The download keeps its own chapters (it doesn't hold
    // those files).
    const own = idsIn(chapterData);
    if (engineIds.some((id) => servedIds.has(id) && !own.has(id))) chapterData = served;
  }
  // After the last await: the token the connection holds now.
  const api = resolveClient(connectionId);
  const queue = buildBookQueue(
    api,
    libraryId,
    book,
    chapterData,
    local,
    useSettings.getState().virtualChapterInterval,
    false,
    loaded.currentFile ? loaded.files : undefined,
  );
  const receiverIndex = loaded.currentFile
    ? trackIndexById(queue, trackIdOf(libraryId, loaded.currentFile))
    : null;
  if (loaded.currentFile && (!svc.isCasting?.() || receiverIndex === -1)) return false;

  // Still another order (offline, no answer, the server's in another order or with other
  // files than the engine's): the engine is reloaded in the queue's order at the same file
  // and in-file place, or, for a file the queue lacks, at the same whole-book place. Not
  // while casting: the receiver streams the book and a load would cut it (fe#145).
  const reload =
    engineIds && otherOrder && !svc.isCasting?.()
      ? landingOf(queue, engineIds, loaded, fileDurations(libraryId, book, chapterData, served))
      : null;
  // A download that lacks the book's last file as the engine played it, offline or with no
  // answer from the server: its end is the downloaded part's, not the book's (D3, fe#185).
  // One that lacks only an earlier file (an intro) still ends where the book does. With an
  // answer the queue holds every file the server has, and one it lacks is gone from the
  // book. The download keeps the fact for a later start of it (`noteDownloadEnd`), and an
  // engine loaded from the download's own copy (a cold offline Resume, then a JS restart)
  // ends early by the fact a server answer kept (`endsBefore`), as `playBook` reads it.
  let partial = false;
  if (local && !served) {
    if (loaded.files?.length && !loaded.currentFile) noteDownloadEnd(ref, loaded.files);
    const last = engineIds?.[engineIds.length - 1];
    partial =
      (last !== undefined && trackIndexById(queue, last) < 0) ||
      endsBeforeBook(queue, libraryId, downloadedEntryOf(ref)?.manifest.endsBefore);
    if (partial) queue.partial = { bookDuration: serverLengthOf(downloadedEntryOf(ref)?.manifest) };
  }
  // The engine's place is past the downloaded part: it stays paused at that part's end, and
  // the listener is told why (a play there would end at once).
  const pastPart = partial && !!reload?.beyond;
  // Played out at the downloaded part's end before the store took the book (Android: a headset's
  // Play of a book waiting there, after the app was killed, fe#748), its `ended` told to nobody.
  // One told while the read above was on its way counts too.
  const playedOutHere =
    partial &&
    !reload &&
    (!!loaded.ended || (loaded.playing && svc.getSnapshot().state === 'ended'));
  const playing = loaded.playing && !pastPart && !playedOutHere;
  // Asked to play and not playing yet (the car, a headset or a resumption started it a moment
  // ago, and it still loads): the asked play, followed as a press of this book's (`loading`,
  // the stall watchdog from here), not a `playing` with nothing heard and no watchdog. The
  // engine's own last report says so (none before JS listened: then as before).
  const asked = playing && !reload && svc.getSnapshot().state === 'loading';
  // Reloaded or asked: it plays from its next `playing`.
  const startsLoading = !!reload || asked;

  const { index: trackIndex, positionInTrack: position } = reload ?? {
    index: receiverIndex ?? Math.max(0, Math.min(loaded.trackIndex, queue.tracks.length - 1)),
    positionInTrack: Math.max(0, loaded.position),
  };
  const rate = clampRate(loaded.rate > 0 ? loaded.rate : now.rate);
  const snapshot: PlaybackSnapshot = {
    state: playing ? (startsLoading ? 'loading' : 'playing') : 'paused',
    trackIndex,
    position,
    duration: queue.tracks[trackIndex]?.duration ?? 0,
    rate,
  };

  const request = { connectionId, libraryId, book, chapterData };
  claimPlayer(request);
  switchBook(request);
  clearPlaybackIntent();
  deviceId = id;
  resumeFloor = { position: toBookPosition(queue.offsets, trackIndex, position), trackIndex };
  // The engine's place was never checked against the server (no resume lookup here), and it
  // can be old: a book the car started with no JS starts at the place its snapshot was built
  // with, and another device may have played on since. So the adopted book counts as picked
  // up again: a paused one on its next play (how long it has been paused is unknown), a
  // playing one at once, below (a reloaded one on its next `playing`).
  pausedAt = playing && !startsLoading ? null : 0;
  // The bridge keeps the engine's own word of an end the store shows as a pause (`atPartialEnd`):
  // told as `paused`, a speed set there read as the engine having left it.
  svc.adoptPlace?.(playedOutHere ? { ...snapshot, state: 'ended' } : snapshot);
  const nowPlaying = nowPlayingOf(loaded, book, queue, api, local);
  // A removal during the service read could not see this book yet. Reload its stream
  // once the adoption has set the place and play intent.
  if (local && !downloadedEntryOf(ref)) swapDue = contentKeyOf(nowPlaying);
  // Nor checked for the replay guard (fe#198): offline, a place the car started from an
  // old snapshot must not move another device's further one back. Its PUT saves are
  // guarded until one is PUT, as an unchecked resume's.
  placeGuard = guardFor(contentKeyOf(nowPlaying));
  playedOut = null;
  // A reload holds every save and remote move until it lands (`loadingBook`): until then a
  // tick still counts in the engine's old order.
  usePlayer.setState({
    nowPlaying,
    rate,
    loadingBook: reload ? contentKeyOf(nowPlaying) : null,
    snapshot,
  });
  restoreOutputGain(svc);
  if (pastPart) tellPartialEnd();
  if (reload) {
    await reloadAdopted(svc, nowPlaying, reload, rate, playing);
    return true;
  }
  // And its queue: a Cast session started later hands this book to the receiver (never
  // taking the route with the phone still playing it), and an ended one hands it back (a
  // reload's `load` records its own).
  svc.rememberLoad?.({ tracks: queue.tracks, chapters: queue.chapterClips, book: ref });
  // A speed outside the app's range (set by another controller while no JS listened) goes
  // back to the engine clamped, as `onRateChange` does: the store says what plays.
  if (rate !== loaded.rate) void svc.setRate(rate);
  if (playedOutHere) {
    // As the engine's own end there reads (`onReport`): a play pressed there is the store's, and
    // the one that ran to it goes on. The place was never checked against the server: nothing
    // saves it until then.
    standAtPartialEnd(true);
    quietAdopted = contentKeyOf(nowPlaying);
    quietAtPartialEnd = true;
    if (loaded.askedAtEnd || loaded.playing) quietly(playOnAdopted(nowPlaying));
  } else if (asked) {
    // Its `playing` opens the span and runs the pick-up check, as a press's does.
    beginPlaybackAttempt();
  } else if (playing) {
    wantsPlayback = true;
    // Played by the engine with no play asked here: a pause of an earlier book never holds
    // this one's end (`pausedSincePlay`), as no engine transition clears it.
    pausedSince = false;
    // Before the first save: the place reconcile holds the saves while it asks the server,
    // so this place can't overwrite another device's newer one (last-write-wins).
    void pickedUpAgainListener?.();
    startSaveLoop();
    beginHistory();
    // The store set this `playing` itself, so no engine transition opens its span.
    openListeningSpan();
  }
  runDueSwap();
  return true;
}

/** The same book in the same file order: the service's book read again against an earlier
 * read of it. */
function sameLoad(a: LoadedBook, b: LoadedBook): boolean {
  return resolvedKeyOf(a) === resolvedKeyOf(b) && sameIds(a.files ?? [], b.files ?? []);
}

/** How long an adoption waits for the server's chapters before it reloads the engine in the
 * download's order, as a downloaded book's start waits for its server (`FRESH_SOURCE_WAIT_MS`):
 * the store has no book meanwhile, and the car's snapshot and kept bookmarks wait on it. */
const SERVED_ORDER_WAIT_MS = 3_000;

/** The server's chapters for a book, asked afresh (a cached copy can be the download's own,
 * `seedQueryCache`), or null when it can't be asked (no connection, known unreachable), does
 * not answer, or is slower than `SERVED_ORDER_WAIT_MS`. */
async function serverChaptersOf(
  ref: BookRef,
  api: ApiClient | null,
  /** Ask even a server marked unreachable (a mark left from before the network came back). */
  evenMarkedDown = false,
): Promise<ChaptersResponse | null> {
  if (!api || (!evenMarkedDown && !isReachable(ref.connectionId))) return null;
  try {
    return await withTimeout(fetchChapters(ref, api, 0), SERVED_ORDER_WAIT_MS, 'slow server');
  } catch {
    return null;
  }
}

/** The longest `networkBack` waits. Android gives a press from outside the app about ten seconds of
 * network: the server's answer (`SERVED_ORDER_WAIT_MS`) and the start's own reads have to fit too. */
const NETWORK_BACK_WAIT_MS = 3_000;

/** True once the system no longer says the device has no network (a network still unknown counts
 * as one, `watchDeviceOnline`), false when it still does after `NETWORK_BACK_WAIT_MS` (with the
 * screen off too, `withTimeout`). Android blocks
 * the network of an app some ten minutes in the background and gives it back with a press on a
 * headset, the lock screen or the car, but tells of it only a moment after that press (0.6 s
 * measured), and until then the client sends no request (`ApiClient.send`). */
async function networkBack(): Promise<boolean> {
  let stop: (() => void) | undefined;
  const back = new Promise<void>((resolve) => {
    stop = watchDeviceOnline((online) => {
      if (online) resolve();
    });
  });
  try {
    await withTimeout(back, NETWORK_BACK_WAIT_MS, 'no network');
    return true;
  } catch {
    return false;
  } finally {
    stop?.();
  }
}

/**
 * The loaded book at the end of its downloaded part (a partial queue, D3, fe#185) plays on
 * from there, streaming the rest, when its server answers now: the device back online in the
 * same session (the queue was built offline, from the download's own copy). The book starts
 * again (`playBook`) with the server's chapters, at the place in them where the downloaded
 * part ends. False, with the book left as it is, when there is no network (a press with the app
 * away waits a moment for it first, `networkBack`), no server answer
 * (within `SERVED_ORDER_WAIT_MS`), or the server's book ends where the download does now:
 * the caller tells the listener why nothing plays. `evenMarkedDown`: a press asks a server
 * marked unreachable too (the mark can predate the network coming back); the engine's own
 * end does not.
 */
async function playOnPastPart(evenMarkedDown: boolean, askedAt = playAskedAt): Promise<boolean> {
  // One at a time: the engine re-reports its end while one asks (a press joins it). The
  // first caller alone tells the listener when it can't, so the notice comes once. A play
  // pressed after a pause ended it asks anew, as the last press wins. So does another load at its
  // own end: the one still out was for the book before it, and does nothing here.
  const np = usePlayer.getState().nowPlaying;
  if (playingOn && playingOn.np === np && (!evenMarkedDown || playingOn.due()))
    return playingOn.done.then(() => true);
  const own: PlayingOn = { np, due: playOnDue(), asking: false, done: Promise.resolve(false) };
  playingOn = own;
  own.done = playOnNow(own, evenMarkedDown, askedAt).finally(() => {
    if (playingOn === own) playingOn = null;
  });
  return own.done;
}

/** Whether the loaded book stands at the end of a partial download (D3, fe#185), where the
 * ended engine has nothing left to play. */
const standsAtPartialEnd = () => atPartialEnd && endsPartial(usePlayer.getState().nowPlaying);

/** A Play pressed there (`standsAtPartialEnd`), in the app, on the web's media controls or on the
 * phone's lock screen or headset (`holdPlayAtEnd`). No attempt is begun: the ended engine reports
 * no `playing`, and the stall watchdog would call it an error. Online again since the queue was
 * built offline, the book plays on, streaming the rest; else the listener is told again. */
async function playPastPartialEnd(askedAt?: number): Promise<void> {
  if (!(await playOnPastPart(true, askedAt))) tellPartialEnd();
}

/** A book adopted at that end with its play still asked (Android, `LoadedBook.askedAtEnd`) plays on
 * as a press there does. The app may only just have started for it: the device's first network
 * reading is waited for (`waitForDeviceOnline`), unless a press or another start came meanwhile. */
async function playOnAdopted(np: NowPlaying): Promise<void> {
  const askedAt = Date.now();
  const press = noPress();
  const due = playOnDue();
  adoptedPlayWaits = true;
  await waitForDeviceOnline().finally(() => (adoptedPlayWaits = false));
  if (usePlayer.getState().nowPlaying !== np || !standsAtPartialEnd()) return;
  if (due() && !overtaken(press)) await playPastPartialEnd(askedAt);
}

/** `playOnAdopted` waits for that reading: a pause from outside the app still ends its play
 * (`hearOutsidePresses`). */
let adoptedPlayWaits = false;

/** A `playOnPastPart`: the load it plays on, whether it still does, which a pause or a stop ends
 * (`playOnDue`), whether its network is still waited for or its server asked (the book not started
 * yet), and its answer. */
type PlayingOn = {
  np: NowPlaying | null;
  due: () => boolean;
  asking: boolean;
  done: Promise<boolean>;
};
/** The latest one on its way, if any. */
let playingOn: PlayingOn | null = null;

/** This device's own last record of a book's place; null when it keeps none, a finished one or
 * another device's (the pick-up check's to follow). */
async function ownRecordOf({ connectionId, libraryId, path }: BookRef) {
  const record = await readMirror(connectionId, libraryId, path).catch(() => null);
  return record && !record.finished && record.device_id === (deviceId || cachedDeviceId())
    ? record
    : null;
}

/** Where `saved` is in the server's `files`, when that is past file `last`, the end of the
 * downloaded part: the listener had streamed on, and a start of the download alone (the
 * service's with the app ended, fe#748, or an offline one) lands at that end instead. */
function savedPastPart(
  saved: ProgressSave,
  files: FileSpec[],
  last: number,
): { file: FilePlace; position: number } | null {
  const starts = fileStartsOf(files);
  const named = files.findIndex((f) => f.path === saved.file);
  const { index, positionInTrack } =
    named >= 0
      ? { index: named, positionInTrack: saved.file_pos ?? 0 }
      : locate(starts, saved.position);
  if (index <= last) return null;
  return {
    file: { path: files[index].path, pos: positionInTrack },
    position: starts[index] + positionInTrack,
  };
}

/** Where `saved` is in `queue`, a download of `np`'s book, when that is past `np`'s own last
 * file (`savedPastPart`): the place a partial download could not hold. */
function ownPlaceIn(
  np: NowPlaying,
  queue: BookQueue,
  saved: ProgressSave,
): { index: number; positionInTrack: number } | null {
  const manifest = downloadedEntryOf(np)?.manifest;
  if (!manifest) return null;
  const specs = bookFileSpecs(manifest.book, manifest.chapters ?? undefined);
  const end = np.queue.tracks[np.queue.tracks.length - 1]?.id ?? '';
  const last = specIds(specs, np.libraryId).indexOf(end);
  const past = last >= 0 ? savedPastPart(saved, specs, last) : null;
  const index = past ? trackIndexById(queue, trackIdOf(np.libraryId, past.file.path)) : -1;
  return past && index >= 0 ? { index, positionInTrack: past.file.pos } : null;
}

async function playOnNow(
  own: PlayingOn,
  evenMarkedDown: boolean,
  askedAt: number,
): Promise<boolean> {
  const np = usePlayer.getState().nowPlaying;
  if (!np || !endsPartial(np)) return false;
  // Only a press waits for the network, and only with the app away: in front it is never blocked.
  if (!isDeviceOnline() && !(evenMarkedDown && isAway())) return false;
  const bookSource = downloadedEntryOf(np)?.manifest.book ?? lastPlayRequestFor(np)?.book;
  if (!resolveClient(np.connectionId) || !bookSource) return false;
  const ref = bookRefOf(np);
  const press = noPress();
  const before = usePlayer.getState().snapshot;
  usePlayer.setState({ snapshot: { ...before, state: 'loading' } });
  own.asking = true;
  const online = isDeviceOnline() || (await networkBack());
  // The client read after the wait: its address can have moved with the network. Over a network
  // still unknown the server is asked all the same: its answer makes it known
  // (`deviceNetworkAnswered`).
  const served = online
    ? await serverChaptersOf(ref, resolveClient(np.connectionId), evenMarkedDown)
    : null;
  const saved = served && (await ownRecordOf(ref));
  own.asking = false;
  // Another book (or another start of this one) since: it stands.
  if (usePlayer.getState().nowPlaying !== np) return true;
  /** Back to the state before the spinner, unless the engine has reported since, or it is a
   * later play-on's. */
  const settle = () => {
    if (playingOn !== own) return;
    const now = usePlayer.getState().snapshot;
    if (now.state === 'loading') usePlayer.setState({ snapshot: { ...now, state: before.state } });
  };
  // Moved off the end meanwhile (a seek back), or paused on the spinner: that stands. So does
  // another start asked for since: it has the player, and its failing must not leave this spinner.
  // A play of this book pressed meanwhile asks for just this.
  if (!atPartialEnd || !own.due() || startedAfter(press)) {
    settle();
    return true;
  }
  const book =
    queryClient.getQueryData<Book>(qk.item(np.connectionId, np.libraryId, np.path)) ?? bookSource;
  const specs = served ? bookFileSpecs(book, served) : [];
  const ids = specs.map((f) => trackIdOf(np.libraryId, f.path));
  const last = np.queue.tracks[np.queue.tracks.length - 1]?.id;
  const at = ids.indexOf(last ?? '');
  // The server's book goes on past the queue's last file: start where that file ends. Not with
  // the network unknown again: that start would load the same short queue (`offlineShort`).
  if (!served || !isDeviceOnline() || at < 0 || at === ids.length - 1) {
    settle();
    return false;
  }
  // It answered: reachable, so the start streams the rest (`playBook`'s `offlineShort`).
  noteSuccess(np.connectionId);
  const past = saved && savedPastPart(saved, specs, at);
  // By the file, not a book position: a file the server has not measured yet (duration 0)
  // shares its offset with the next, and a position there would start past it. The next file's
  // start, or the place this device left further on (`savedPastPart`).
  let started: StartPress;
  do {
    started = noPress();
    await usePlayer
      .getState()
      .playBook(
        np.connectionId,
        np.libraryId,
        book,
        served,
        past?.position,
        past?.file ?? at + 1,
        // The speed it has: one set while it stood there unheard was saved nowhere (`quietAdopted`).
        usePlayer.getState().rate,
        undefined,
        undefined,
        askedAt,
        started,
        true, // `goesOn`: no place the listener chose
      )
      .catch((err: unknown) => console.warn('[player] could not play on past the download', err));
    // A play of this book pressed before it loaded ended it, and asks for the same: again.
  } while (
    usePlayer.getState().nowPlaying === np &&
    playedAfter(started) &&
    !startedAfter(started) &&
    atPartialEnd &&
    own.due()
  );
  // Ended by another start before it loaded.
  if (usePlayer.getState().nowPlaying === np && !wantsPlayback) settle();
  return true;
}

/** Each file's duration by track id: the queue's own files', and the server's for a file only
 * it knows (the engine's timeline can hold one the download lacks). */
function fileDurations(
  libraryId: number,
  book: Book,
  chapterData: ChaptersResponse | undefined,
  served: ChaptersResponse | null,
): Map<string, number> {
  const durations = new Map<string, number>();
  const specs = [
    ...(served ? bookFileSpecs(book, served) : []),
    ...bookFileSpecs(book, chapterData),
  ];
  for (const s of specs) durations.set(trackIdOf(libraryId, s.path), s.duration);
  return durations;
}

/** Where an adopted engine's place lands in its queue (`landingOf`); `beyond` when the place
 * was past the queue's end, so it lands short of it. */
type Landing = { index: number; positionInTrack: number; beyond: boolean };

/** Where the engine's place lands in `queue`: the same file (by track id) at the same place
 * in it, else (a file the queue lacks) the same whole-book seconds, read on the engine's own
 * timeline (`durations`), short of the queue's end (a place there would finish the book). When
 * an earlier file's length is not known (a streamed book whose files were renamed since it
 * loaded, a download whose server can't be asked), the seconds can't be read: the engine's
 * file index, at the same place in the file, within that file's length (fe#185), and short of
 * the queue's end too; where that index shares its start with earlier files, the first of
 * them (`locate`, fe#348). */
export function landingOf(
  queue: Pick<BookQueue, 'tracks' | 'offsets' | 'total'>,
  engineIds: string[],
  loaded: Pick<LoadedBook, 'trackIndex' | 'position'>,
  durations: Map<string, number>,
): Landing {
  const inFile = Math.max(0, loaded.position);
  const same = trackIndexById(queue, engineIds[loaded.trackIndex]);
  if (same >= 0) return { index: same, positionInTrack: inFile, beyond: false };
  const lastPlace = Math.max(0, queue.total - FINISHED_TOLERANCE - 1);
  const shortOfEnd = (seconds: number): Landing =>
    queue.total > 0 && seconds > lastPlace
      ? { ...locate(queue.offsets, lastPlace), beyond: true }
      : { ...locate(queue.offsets, seconds), beyond: false };
  let seconds = inFile;
  const before = Math.max(0, Math.min(loaded.trackIndex, engineIds.length));
  for (let i = 0; i < before; i++) {
    const duration = durations.get(engineIds[i]);
    if (!(duration && duration > 0)) {
      const index = Math.max(0, Math.min(loaded.trackIndex, queue.tracks.length - 1));
      // That index can be another file, shorter than the place in the engine's.
      const length = queue.tracks[index]?.duration ?? 0;
      const positionInTrack = length > 0 ? Math.min(inFile, length) : inFile;
      return shortOfEnd(toBookPosition(queue.offsets, index, positionInTrack));
    }
    seconds += duration;
  }
  return shortOfEnd(seconds);
}

/**
 * The engine reloaded in the adopted queue's order (`adoptLoaded`, fe#134), at `landing`. Its
 * place is the engine's and was never checked against the server, so nothing saves it until
 * it plays (`quietAdopted`: the play's pick-up check holds the saves first) or the listener
 * moves it. A playing book starts as `playBook` starts one (the spinner and the stall
 * watchdog, then the save loop and the pick-up check from its `playing`), unless the listener
 * paused it while it loaded. A paused one is paused again once loaded: an engine that ended
 * or failed still wants to play, and Android's load keeps that, so it would play by itself;
 * unless the listener pressed play while it loaded, which then starts it the same way.
 * Gives the engine back to whoever took the store meanwhile (a stop).
 */
async function reloadAdopted(
  svc: PlaybackService,
  nowPlaying: NowPlaying,
  landing: { index: number; positionInTrack: number },
  rate: number,
  playing: boolean,
): Promise<void> {
  const current = () => usePlayer.getState().nowPlaying === nowPlaying;
  const key = contentKeyOf(nowPlaying);
  quietAdopted = key;
  if (playing) beginPlaybackAttempt();
  const attempts = playAttempts;
  // The adopted play, or one the listener asked for meanwhile and still wants.
  const stillWanted = () => playing || (playAttempts !== attempts && wantsPlayback);
  try {
    await engineMove(nowPlaying, landing.index, landing.positionInTrack, () =>
      svc.load(
        nowPlaying.queue.tracks,
        landing.index,
        landing.positionInTrack,
        nowPlaying.queue.chapterClips,
        bookRefOf(nowPlaying),
      ),
    );
    // Android may have kept playWhenReady. Clear that engine-only play and apply the
    // pause before releasing a waiting download to load the queue again. The load landed:
    // a pause refused is no failed reload (the book is not shown errored for it).
    if (current() && !stillWanted()) {
      if (wantsPlayback) pauseFenceUntil = Date.now() + STALL_PAUSE_FENCE_MS;
      clearPlaybackIntent();
      await svc.pause().catch((err: unknown) => {
        console.warn('[player] could not pause the reloaded adopted book', err);
      });
    }
  } catch (err) {
    console.warn('[player] could not reload the adopted book in its order', err);
    if (swapDue === key) swapDue = null; // no place landed to swap from
    if (current()) {
      clearPlaybackIntent();
      const { snapshot } = usePlayer.getState();
      usePlayer.setState({ snapshot: { ...snapshot, state: 'error' } });
    }
    return;
  } finally {
    // The hold is this load's, unless a start of the same book took the store while it ran:
    // `playBook` keeps the hold it finds on its book, and releases it once its own load lands.
    const s = usePlayer.getState();
    if (
      s.loadingBook === key &&
      (s.nowPlaying === nowPlaying || s.nowPlaying === null || startsInFlight === 0)
    ) {
      usePlayer.setState({ loadingBook: null });
    }
  }
  if (!current()) {
    // Stopped while it loaded: the stop's reset ran before this load landed in the engine.
    if (!usePlayer.getState().nowPlaying) await svc.reset();
    return;
  }
  // Never before the load: a start made while it was out could load first, and this load
  // would then replace that start's book in the engine.
  // A play the listener asked for meanwhile (still wanted) stands like the adopted one.
  const wanted = stillWanted();
  await svc.setRate(rate);
  // Paused while it loaded (or given up by the stall watchdog): that stands.
  if (wanted && current() && wantsPlayback) {
    await startLoadedEngine(svc);
    // A `playing` reported while the load held the store left `quietAdopted` set, and no
    // transition may follow now: the play stands from here.
    if (current() && quietAdopted === key && usePlayer.getState().snapshot.state === 'playing') {
      quietAdopted = null;
      openListeningSpan();
    }
  }
}

// A pick-up check due while a load held the store (`pickUpDue`) runs once that hold is
// released, synchronously, so its save hold is in place before the book's first save. A book
// no longer playing then (paused or stalled meanwhile) checks on its next play instead.
usePlayer.subscribe((state, prev) => {
  if (pickUpDue === null || !prev.loadingBook || state.loadingBook) return;
  const due = pickUpDue;
  pickUpDue = null;
  if (!state.nowPlaying || contentKeyOf(state.nowPlaying) !== due) return;
  if (state.snapshot.state === 'playing') void pickedUpAgainListener?.();
  else pausedAt = 0;
});

/**
 * The loaded book's streams on its connection as it is now (a re-pair's token), in the
 * store's queue, which a Retry, a reload and the download hot-swap load from, and in the
 * engine (`PlaybackService.restream`). Run on each change of the connection list.
 */
function restreamLoaded(): void {
  const np = usePlayer.getState().nowPlaying;
  if (!np) return;
  const api = resolveClient(np.connectionId);
  const tracks = restreamQueue(np.queue, api, np.libraryId, np.path);
  if (tracks) service?.restream?.(tracks);
  // The book's server cover too (`nowPlayingOf`; the widget and the end of the book read
  // it), in place as the queue (a start's and an adoption's checks compare `nowPlaying` by
  // identity): its old token may be revoked.
  const cover = api?.coverUrl(np.libraryId, np.path);
  if (cover && np.cover !== cover && np.cover.split('?')[0] === cover.split('?')[0]) {
    np.cover = cover;
  }
}
useSession.subscribe((state, prev) => {
  if (state.connections !== prev.connections) restreamLoaded();
});

/** Whether `np`'s queue streams a file its download holds (a download that landed and was
 * not swapped in). */
function streamsDownloadedFile(np: NowPlaying): boolean {
  const files = downloadedEntryOf(np)?.manifest.files;
  if (!files?.length) return false;
  const held = new Set(files.map((f) => trackIdOf(np.libraryId, f.relPath)));
  return np.queue.tracks.some((t) => !t.local && held.has(t.id));
}

function syncLoadedDownload() {
  switchCurrentBookSource().catch((err) =>
    console.warn('[player] could not switch the audio source', err),
  );
}

/** The last start on its way is over, and the engine holds a book the store does not: an adoption
 * asked meanwhile stood back for that start (`startsInFlight`), so the car sync is told of that
 * book again. */
function tellUnadopted() {
  const { nowPlaying, loadingBook } = usePlayer.getState();
  const held = service?.reportedBook?.();
  if (startsInFlight > 0 || loadingBook || !held) return;
  if (nowPlaying && contentKeyOf(nowPlaying) === resolvedKeyOf(held)) return;
  otherBookListener?.('moved');
}

/** Run the hot-swap that waited (`swapDue`) once no load holds the store and no start is on
 * its way, on the book it waited for (its own place in the snapshot by then). Asked at the
 * hold's release (below), a start's end (`playBook`) and each report naming the store's book
 * taken as its place while one waits (`createService`). */
function runDueSwap() {
  if (swapDue === null || startsInFlight > 0) return;
  const { nowPlaying, loadingBook } = usePlayer.getState();
  if (loadingBook) return;
  const due = swapDue;
  swapDue = null;
  if (nowPlaying && contentKeyOf(nowPlaying) === due) syncLoadedDownload();
}
usePlayer.subscribe((state, prev) => {
  if (prev.loadingBook && !state.loadingBook) runDueSwap();
});

/**
 * The system's network reading stays watched while a book is loaded (fe#468). The screens
 * and the query wiring watch it only while the app's UI is up: with it gone and playback
 * going on (Android, the activity closed, the book in its service), the last watcher left
 * and the reading went back to unknown (`isDeviceOnline`), so a start made then (the car's,
 * the next book) waited for a first reading again, and a partial download's end took the
 * unknown as no network and never played on. It goes `NETWORK_WATCH_LINGER_MS` after the
 * book is unloaded, not at once: a book's end unloads it before the next one starts in place
 * (`finishBook`, then Up next's lookup), as does a stop before the car's next pick, and that
 * start reads the network. The web reads `navigator.onLine` each time.
 */
export const NETWORK_WATCH_LINGER_MS = 30_000;
let networkWatch: (() => void) | null = null;
let networkRelease: ReturnType<typeof setTimeout> | null = null;
function watchNetworkWhileLoaded(loaded: boolean, wasLoaded: boolean) {
  if (Platform.OS === 'web') return;
  if (loaded) {
    if (networkRelease !== null) clearTimeout(networkRelease);
    networkRelease = null;
    if (!networkWatch) networkWatch = watchDeviceOnline(() => {});
  } else if (wasLoaded && networkWatch) {
    if (networkRelease !== null) clearTimeout(networkRelease);
    networkRelease = setTimeout(() => {
      networkRelease = null;
      networkWatch?.();
      networkWatch = null;
    }, NETWORK_WATCH_LINGER_MS);
  }
}
usePlayer.subscribe((state, prev) =>
  watchNetworkWhileLoaded(!!state.nowPlaying, !!prev.nowPlaying),
);

// A completed or removed download changes the loaded book's source on every platform.
useDownloads.subscribe((state, prev) => {
  const np = usePlayer.getState().nowPlaying;
  if (!np) return;
  // Scope by the playing book's own connection so a completing download on ANOTHER
  // server with the same (libraryId, path) can't hot-swap this book to its files.
  const key = downloadKey(np.connectionId, np.libraryId, np.path);
  if (
    (state.entries[key]?.status === 'downloaded') !==
    (prev.entries[key]?.status === 'downloaded')
  ) {
    syncLoadedDownload();
  } else if (state.entries[key] !== prev.entries[key]) {
    // The server may have told where the book ends (`DownloadManifest.endsBefore`) after its queue
    // was built from the download (started offline, the network back since): partial from now, as a
    // start would build it. In place: the fault, the asks and the engine's lengths are kept by
    // this very `np`.
    markPartial(np.queue, np.libraryId, downloadedEntryOf(np)?.manifest);
  }
});

// --- selectors -------------------------------------------------------------
export const selectBookPosition = (s: PlayerState): number =>
  s.nowPlaying
    ? toBookPosition(s.nowPlaying.queue.offsets, s.snapshot.trackIndex, s.snapshot.position)
    : 0;

/** Memo for `selectCurrentChapter`: the last answer and what it was read from. */
let currentChapterMemo: {
  nowPlaying: NowPlaying;
  trackIndex: number;
  position: number;
  chapter: Chapter | null;
} | null = null;

/** The chapter playing. Chapters that share a start (files of unknown length) are told
 * apart by the file playing (`chapterAt`). Memoised on the book (its queue never changes in
 * place) and the place: a dozen subscribers read it on every tick, and each read is two
 * scans of the chapters. */
export const selectCurrentChapter = (s: PlayerState): Chapter | null => {
  const np = s.nowPlaying;
  if (!np) return null;
  const { trackIndex, position } = s.snapshot;
  const memo = currentChapterMemo;
  if (
    memo?.nowPlaying === np &&
    memo.trackIndex === trackIndex &&
    Object.is(memo.position, position)
  ) {
    return memo.chapter;
  }
  const playing = fileOf(np, trackIndex);
  const chapter = chapterAt(
    np.queue.chapters,
    selectBookPosition(s),
    (filePath) => filePath === playing,
  );
  currentChapterMemo = { nowPlaying: np, trackIndex, position, chapter };
  return chapter;
};

/** The playing chapter's place in the queue's chapter list (`selectCurrentChapter`), -1 with
 * none: a timeline or list position, which a chapter's own `index` need not be. */
export const selectCurrentChapterIndex = (s: PlayerState): number => {
  const chapter = selectCurrentChapter(s);
  return chapter ? (s.nowPlaying?.queue.chapters.indexOf(chapter) ?? -1) : -1;
};

/** Memo for `selectBookKey`, keyed on the `nowPlaying` OBJECT. */
let bookKeyMemo: { nowPlaying: NowPlaying; key: string } | null = null;

/**
 * Identity of the book playing right now (`contentKey`, so two servers that each have a
 * "library 1 / Book" can never look like the same book), or null when nothing is loaded.
 *
 * The ONE definition of that identity for playback: the sleep timer scopes its timer to
 * it and auto sleep keys its per-book anti-nag sets on it, and those two must agree -
 * a second hand-rolled copy drifting would break "never re-arm what you cancelled" with
 * no type error and no failing test.
 *
 * Memoized on the `nowPlaying` object identity, which is exactly the right key: the
 * store replaces that object when the book changes (and when a book hot-swaps to its
 * local files), and never mutates it in place. Building the template string fresh
 * instead would run several times a second for the whole life of a timer, and would
 * make every `===` against the result a full character walk.
 */
export const selectBookKey = (s: PlayerState): string | null => {
  const np = s.nowPlaying;
  if (!np) return null;
  if (bookKeyMemo?.nowPlaying !== np) {
    bookKeyMemo = { nowPlaying: np, key: contentKey(np.connectionId, np.libraryId, np.path) };
  }
  return bookKeyMemo.key;
};

/** Is audio coming out of the speaker? The strict reading - see `isPlayingState`, and
 * `selectIsTransportLive` for the looser one. Drives the play/pause glyph. */
export const selectIsPlaying = (s: PlayerState): boolean => isPlayingState(s.snapshot.state);

/** Is the transport running, counting a book that is buffering with playback intended?
 * The looser reading - see `isTransportLiveState` for which to use when. */
export const selectIsTransportLive = (s: PlayerState): boolean =>
  isTransportLiveState(s.snapshot.state);

/** The current book has reached its natural end (its files finished). Drives the
 * UI-layer end-of-book flow; nowPlaying stays populated in this state. */
export const selectIsEnded = (s: PlayerState): boolean => s.snapshot.state === 'ended';

/** The loaded book's length for a percent heard: the queue's, but a partial queue's is the
 * book's on its server when known, as its saves send. Home and the lists count on the
 * download's own length while the server is away, so their percent can be higher then. */
export const selectBookLength = (s: PlayerState): number =>
  s.nowPlaying ? bookLengthOf(s.nowPlaying.queue) : 0;

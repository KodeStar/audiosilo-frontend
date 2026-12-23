import { resolveConnectionId } from '@/lib/connection-id';
import { contentKeyOf } from '@/lib/content-key';
import { EARLY_END_SLACK_S, isEarlyTranscodeEnd } from '@/playback/transcode';
import {
  type BookRef,
  INITIAL_SNAPSHOT,
  type PlaybackChapter,
  type PlaybackConfig,
  type PlaybackService,
  type PlaybackSnapshot,
  type PlaybackState,
  type PlaybackTrack,
} from '@/playback/types';

import {
  castStreamOffset,
  receiverContentId,
  castTrackIndex,
  castUrlIndex,
  isUnaskedJump,
  castStartPlace,
  itemStartingAt,
  type SeenPlace,
  streamIdentity,
} from './cast-media';
import type { PrepareCast } from './cast-prepare';
import { CastTrail } from './cast-trail';
import type { CastItem, CastMediaStatus, CastRemote, CastStatusRead } from './types';

/** How long (ms) a move the JS asked for may take to show in the receiver's status before
 * a different place counts as someone else's move again. */
const ASKED_MOVE_MS = 8_000;

/** How far (seconds) before where the receiver was when a move was asked a status on that file
 * may be and still be the replaced media playing on there (`skippedPast`). */
const JUMP_SLACK_S = 1;

/** How recent (ms) the last sighting of the receiver playing must be for an early `finished`
 * to reload there and play on: an older one (an iPhone that suspended the sender) is a
 * place the listener may long have passed, so the book comes back paused there instead. Also
 * how recent one must be for the phone to count as watching the receiver (`watching`). */
const EARLY_END_FRESH_MS = 15_000;
/** How long a play asked for while a queue of ours (or its mint) is on its way is held back
 * (`play`): past a mint's request timeout (15 s) and a load's answer, so a load the receiver
 * never answers keeps no play from it for good. Also how long after a queue was asked its
 * paused landing still has a standing play sent again (`pausedLanding`). */
const PLAY_HOLD_MS = 25_000;
/** How long after a pause not sent (`pause`) the receiver's `playing` reads as a word that crossed
 * it. */
const PAUSE_CROSS_MS = 2_000;
/** How long after the receiver began to buffer a file a skip on to a later one still reads as
 * the stall's end (`stalledPlace`): the Default Media Receiver retries a refused range for about
 * half a minute; a stall older than this is no word on where the book is. */
const STALL_MS = 60_000;
/** How long (ms) after the receiver first went on from a stalled file its hold can stand at all,
 * on the monotonic clock (`holdExpired`): the hold's window at its longest (`STALL_MS` +
 * `ASKED_MOVE_MS`) and a reload of the held file on its way (`PLAY_HOLD_MS`, past a mint's
 * timeout), so a hold the app acted on in time is never cut short. Past it (an iPhone suspended
 * through the window, its timers late) the phone cannot have watched what the receiver did since:
 * its status settled on a later file is the book's place (`holdExpiredBy`), and real listening
 * is never undone by a stale hold. */
const HOLD_LIMIT_MS = STALL_MS + ASKED_MOVE_MS + PLAY_HOLD_MS;
/** How late (ms) past its time the hold's timer may still be unfired before the JS is taken to
 * have been frozen (an iPhone suspended the app): a status then is read again before the hold
 * acts on it (`holdOverdue`). A busy JS thread is late by far less; one read too many is cheap. */
const TIMER_LATE_MS = 2_000;
/** How long (ms) a receiver can show playing, buffering or between items without advancing
 * its reported time before a read confirms the stall and the book shows `loading` there
 * (`stuckLapsed`). `STALL_MS`: by then no hold can take the stall any more (`stalledPlace`) and the
 * Default Media Receiver's own retry of a refused range (about half a minute) is over. Shorter,
 * the watchdog's pause would reach a receiver still retrying, or about to skip on to the later file
 * whose hold loads the stalled file again with a new token, and the Retry would play the same
 * refused range. */
const STUCK_MS = STALL_MS;
/** How long (ms) the receiver's answer to a queue load is waited for: an SDK promise that never
 * settles must not keep a load in flight for good (`answered`). Below `PLAY_HOLD_MS`, so a play
 * held for the load still has its landing to wait for (`unlandedQueue`). */
const LOAD_ANSWER_MS = 20_000;
/** How close (seconds) to a file's end the receiver was last seen for a reload after its error
 * to go on to the next file (`refusedPlace`, `ranOut`): ticks come about once a second, and a
 * reload just short of the end only plays it out. A file left with no error is told by
 * `EARLY_END_SLACK_S` instead (`endedThere`). */
const END_SLACK_S = 2;
/** How long (ms) the receiver's "no media" (a null status) waits before it counts as a stop from
 * elsewhere (`heldStop`). The Android SDK reports the last word of a queue the receiver was
 * refused to its end (IDLE ERROR, no media) first as no status, then as that idle error 20 to
 * 105 ms later (FE-CAST-4 R1, R2): taken as a stop at once, it dropped the play intent the
 * error's reload plays on by (`reloadFresh`), and the reload landed paused. */
const NULL_SETTLE_MS = 1_000;

/** How often (ms) at most the receiver's queue is loaded again with a newly minted cast token
 * after the receiver was refused (`freshToken`), for each book, while the last token minted
 * has not played yet: a load that fails for another reason (a codec the receiver can't play)
 * must not mint a token on every try, a Retry that loads the book again included, since each
 * one minted can end another receiver's (the server keeps the 20 most recently used per device
 * and 100 per person). A minted token the receiver went on to play at the place this phone
 * meant is a good one, and its own refusal later (the server ended it in turn) mints at once,
 * though never a third time within this long: a receiver that plays each new token a while
 * and then errs for another reason (a network that drops) would otherwise mint on every
 * error. */
export const REMINT_EVERY_MS = 60_000;

/** The receiver took a queue but reported an error while its load was in flight: the Default
 * Media Receiver skips an item it is refused and tries the next, so the load can still
 * resolve, on a later file than the one asked for. Handled as a refused load (`sendQueue`).
 * `queue` is the refused queue's number (`queueSeq`). `rejected`: the SDK rejected the load as
 * well, with `err` (a load that resolved, or was never answered, has none). `where`: the
 * receiver's status read once the load failed for good (`onRefused`): null when the receiver
 * has no media, undefined when the read got no answer (no word either way, so the book stays on
 * the receiver, `holdsBook`). */
class ReceiverRefused extends Error {
  where?: Promise<CastStatusRead>;
  stoppedOn: number | null = null;

  constructor(
    readonly queue: number,
    readonly rejected: { err: unknown } | null = null,
  ) {
    super('LOAD_REFUSED');
  }
}

/** The receiver exhausted a book on the fresh-token attempt. Hand it back paused. */
export class UnplayableCastBook extends Error {}

/** Where this phone means the receiver to be (`intended`): the place a load, seek or file
 * jump it sent asked for, or the start of the next file once one ended. `landed` once the
 * receiver reported playing or paused on that file; until then a refused file's reload goes
 * back there, not to the later file the receiver skipped on to. `elsewhere`: before it
 * landed, the receiver reported playing or paused on another file (`followIntent`). */
type Intent = {
  trackIndex: number;
  position: number;
  at: number;
  landed: boolean;
  elsewhere?: boolean;
  /** Where the receiver was when the move was asked (the snapshot's place): the media a queue
   * in flight replaces can still report playing on there (`skippedPast`). Null for a book's
   * first load on this session (a cast started or recast): the snapshot is the phone's place,
   * not the receiver's, whose media can be on any file of the book, playing or paused. */
  from: { trackIndex: number; position: number } | null;
  /** With `from` unknown: the receiver has said that the media it had before is gone (its
   * stop, any idle, or a status naming the meant file). Until then a status on another file
   * is that media, never a refusal (`replacedMedia`). */
  replacedGone?: boolean;
  /** Asked by a queue this phone sent: the status that lands it carries the play state the
   * queue was sent with, not a word from the receiver (`settleLanding`). */
  queued?: boolean;
  /** Asked by a queue (`queued`) whose load the receiver never answered (`answered`): until it
   * lands, no play of it is sent (`unlandedQueue`). How that queue was sent: to play or paused. */
  unanswered?: 'playing' | 'paused';
  /** Followed (`followIntent`) off the place of such a queue, to the media it replaces: the place
   * it asked for, which the receiver can still take (`queueMayLand`). */
  late?: { trackIndex: number; position: number };
  /** The receiver's own move on to this file's start from the file before it (`followIntent`),
   * no move this phone asked for: a stall there before it lands is held as one on a landed file
   * is (`stalledPlace`). `short`: where it was last seen on the file before, when that was short
   * of that file's end (`shortOf`): an error before this file lands is the file before's,
   * refused mid-way, and loads it again there (`refusedPlace`). Null when the file before ended
   * there (`endedThere`): the error is this file's, reloaded from its start. */
  ranOn?: { short: { trackIndex: number; position: number } | null };
};

/** The book loaded on the receiver: what was sent, so a seek into a transcoded file or a
 * jump to another file can reload it, and a status can be mapped back. */
type Loaded = {
  tracks: PlaybackTrack[];
  /** The book's chapters as `load` was given them: a session that ends hands them back with
   * the queue (`loadedQueue`). None for a queue adopted (`adoptQueue`). */
  chapters?: PlaybackChapter[];
  book: BookRef;
  items: CastItem[];
  /** The URLs sent, by track index (a transcoded item's `&t=` included). */
  urls: string[];
  adopted?: Pick<CastMediaStatus, 'queueItemIds' | 'queueContentIds'>;
  /** Per track: the file position the receiver's time 0 stands for (a transcoded item
   * requested mid-file; 0 otherwise). */
  offsets: number[];
};

/** How the receiver's statuses map onto the loaded book: the adopted order, or the URLs and
 * offsets sent (a transcoded file's `&t=`). */
type Mapping = Pick<Loaded, 'adopted' | 'urls' | 'offsets'>;

/** A play a queue's paused landing sent (`CastPlaybackService.landingPlay`). */
type LandingPlay = { queue: number; ask: number; answered?: boolean };

const mappingOf = (loaded: Loaded): Mapping => ({
  adopted: loaded.adopted,
  urls: loaded.urls,
  offsets: loaded.offsets,
});

/**
 * Map the receiver's player state onto the store's. The receiver's `buffering` while it was
 * playing stays `playing`: the receiver owns its buffer (a seek on a LAN, a Wi-Fi blip) and
 * the store's 3 s stall watchdog would otherwise call a normal buffer a dead stream, and so does
 * an idle with no reason (between items); the service bounds both (`STUCK_MS`, `stuckLapsed`). Idle is otherwise by reason: `finished` on the last file is the book's end (on an earlier file the receiver
 * is moving on to the next: `loading`; one well before the last file's end is a stream that
 * died, which the service checks before taking it: `endedEarly`), `error` an error, and a stop from elsewhere
 * (`cancelled`, `interrupted`: the TV remote's stop, another sender) a pause, which the next
 * play reloads at the same place.
 */
export function castState(
  status: CastMediaStatus,
  ctx: { prev: PlaybackState; lastTrack: boolean; loading: boolean },
): PlaybackState {
  switch (status.playerState) {
    case 'playing':
      return 'playing';
    case 'paused':
      return 'paused';
    case 'buffering':
      return ctx.prev === 'playing' ? 'playing' : 'loading';
    case 'loading':
      // Between items as the idle shape below reads it: a load of ours in flight is loading.
      return loadingOn(status) && !ctx.loading && ctx.prev === 'playing' ? 'playing' : 'loading';
    case 'idle':
    default:
      switch (status.idleReason) {
        case 'finished':
          return ctx.lastTrack ? 'ended' : 'loading';
        case 'error':
          return 'error';
        case 'cancelled':
        case 'interrupted':
          return 'paused';
        default:
          // Between items (the Android SDK reports the receiver loading the next one so): a
          // book that was playing stays `playing`, as through a buffer, never a play button.
          if (ctx.loading || ctx.prev === 'loading') return 'loading';
          return ctx.prev === 'playing' ? 'playing' : 'idle';
      }
  }
}

/** A book's key with its connection id resolved (a receiver's `customData` can name a legacy
 * connection id, from a load before the identity migration). */
function castBookKey(book: BookRef): string {
  return contentKeyOf({ ...book, connectionId: resolveConnectionId(book.connectionId) });
}

/** Whether the receiver settled on its media: playing or paused (not buffering, loading or
 * idle). */
function isSettled(status: CastMediaStatus): boolean {
  return status.playerState === 'playing' || status.playerState === 'paused';
}

/** Where the receiver was before a move asked while `chained` had not landed: where that one
 * left from (`Intent.from`), from the earlier of the two places when `chained` moved within that
 * file (a seek), which the receiver may have taken unseen. */
function chainedFrom(chained: Intent): Intent['from'] {
  const from = chained.from;
  if (!from || chained.trackIndex !== from.trackIndex) return from;
  return { trackIndex: from.trackIndex, position: Math.min(from.position, chained.position) };
}

/** Whether `status` says the receiver is stuck on its file: it buffers or loads, or went idle
 * with no reason (between items, after a refused request), and not on its way past it. */
function isStuck(status: CastMediaStatus): boolean {
  return status.playerState === 'idle' ? !status.idleReason : !isSettled(status);
}

/** Whether the receiver still has media of this book (`loaded`) to play: it is not idle with
 * nothing loading, and its media is not another sender's. */
function holdsMediaOf(status: CastMediaStatus | null, loaded: Loaded | null): boolean {
  return (
    !!status &&
    !!loaded &&
    (status.playerState !== 'idle' || !!status.loadingItemId) &&
    !isForeign(status, loaded)
  );
}

/** Whether `status` says the receiver is between items, loading the next: `loading`, or idle with
 * no reason (the Android SDK's report of a refused item mid-queue). */
function loadingOn(status: CastMediaStatus): boolean {
  return (
    !!status.loadingItemId &&
    (status.playerState === 'loading' || (status.playerState === 'idle' && !status.idleReason))
  );
}

/** Whether `status` is idle, or loading the next item (`loadingOn`). */
function idleOrLoadingOn(status: CastMediaStatus): boolean {
  return status.playerState === 'idle' || loadingOn(status);
}

/** Whether `status` names no item and no media: the Android SDK's last status of a queue that
 * ended, which can belong to the queue before as well as to the one sent. */
function namesNoItem(status: CastMediaStatus): boolean {
  return !status.currentItemId && !status.loadingItemId && !status.contentId;
}

/** When the hold on a stalled file a receiver went on from ends (`skippingStalled`):
 * `ASKED_MOVE_MS` after the last later file it had not settled on, or, while it is still
 * unsettled there, `STALL_MS` after the first (`STALL_MS` + `ASKED_MOVE_MS` at most, in all). */
function holdEnd(skip: { at: number; first: number; stuck: boolean }): number {
  return Math.max(skip.at + ASKED_MOVE_MS, skip.stuck ? skip.first + STALL_MS : 0);
}

/** The same book of the same person (`castBookKey`). */
function sameBook(a: BookRef, b: BookRef): boolean {
  return castBookKey(a) === castBookKey(b);
}

/** Whether the receiver plays media that is not this loaded book: another AudioSilo
 * sender's book (its items name it), or any other app's media on the same Default Media
 * Receiver (its items name nothing of ours, and its URL is not one of our streams). A
 * status naming no URL can't be told apart, and counts as ours. */
function isForeign(status: CastMediaStatus, loaded: Loaded): boolean {
  if (status.book) return !sameBook(status.book, loaded.book);
  if (!status.contentId) return false;
  const id = streamIdentity(status.contentId);
  return !loaded.urls.some((u) => streamIdentity(u) === id);
}

/** Whether `status` on file `index` names another URL than the one sent for it: the media a queue
 * replaces on the same file (a transcoded item asked from another `&t=`, another token). */
function otherStream(status: CastMediaStatus, index: number, loaded: Loaded): boolean {
  return !!status.contentId && status.contentId !== loaded.urls[index];
}

/** A place for the trail: seconds, one decimal. */
const at1 = (seconds: number) => (Number.isFinite(seconds) ? seconds.toFixed(1) : '?');

/** A receiver status for the trail (`CastTrail`): its state and reason, file and queue item ids,
 * then its time, never its URL. `read`: a status read, not one the receiver sent. The `key`
 * leaves out the time and whether it was read, so a playing status on every tick (and the
 * read after it) is counted, not repeated. */
function trailStatus(
  status: CastMediaStatus | null,
  index: number | null,
  read: boolean,
): { event: string; key: string } {
  const by = read ? 'read' : 'status';
  if (!status) return { event: `${by} none`, key: 'none' };
  const reason = status.idleReason ? `/${status.idleReason}` : '';
  const loading = status.loadingItemId ? `>${status.loadingItemId}` : '';
  const key = `${status.playerState}${reason} f${index ?? '?'} i${status.currentItemId ?? '?'}${loading}`;
  return { event: `${by} ${key} @${at1(status.position)}`, key };
}

/** How long (ms) after a written trail line a stop is written out too: what follows a refusal
 * (a reload stopped soon after it landed) is part of its story; a healthy cast's stops are not. */
const STOP_WRITTEN_MS = 120_000;

/** `remote`, each command sent to the receiver noted in `trail`; a stop soon after a written
 * line is written out at once (the receiver's media ended by this phone, the end of the trail
 * of whatever led to it). */
function tracedRemote(remote: CastRemote, trail: CastTrail): CastRemote {
  return {
    ...remote,
    load: (request) => {
      trail.note(
        `send load f${request.startIndex}@${at1(request.startTime)} autoplay=${request.autoplay}`,
      );
      return remote.load(request);
    },
    play: () => {
      trail.note('send play');
      return remote.play();
    },
    pause: () => {
      trail.note('send pause');
      return remote.pause();
    },
    seek: (position) => {
      trail.note(`send seek @${at1(position)}`);
      return remote.seek(position);
    },
    stop: () => {
      // Not a line of its own to keep the window open: only what led to the stop does.
      if (trail.wroteWithin(STOP_WRITTEN_MS)) trail.flush('send stop', false);
      else trail.note('send stop');
      return remote.stop();
    },
  };
}

/**
 * Casting as a playback route (decision 7: not a second player). Implements the same
 * `PlaybackService` the local engines do, over one connected session's `CastRemote`, so the
 * store drives the receiver exactly as it drives the phone: its saves, resume floor, stall
 * watchdog and chapter UI read the snapshot this emits, in the same per-track coordinates
 * (the receiver's queue has one item per track, in track order).
 *
 * Not while casting: Smart speed, Voice boost and auto-rewind (`configure` keeps the config
 * but the receiver plays plain audio), and the volume (`setVolume` is a no-op: the only
 * caller is the sleep timer's fade, and the receiver's volume is the TV's own, which a fade
 * and its restore to full must never touch; the timer still pauses the cast).
 *
 * Moves nobody here asked for (the TV remote, Google Home, the Cast notification, a
 * suspended iPhone coming back to a receiver that played on) are reported through
 * `onRemoteMove` once seen, as the native engines report the lock screen's, so the store
 * lowers its resume floor to them and saves.
 */
export class CastPlaybackService implements PlaybackService {
  private snapshot: PlaybackSnapshot = { ...INITIAL_SNAPSHOT };
  private listeners = new Set<(s: PlaybackSnapshot) => void>();
  private unsubs: (() => void)[] = [];
  private loaded: Loaded | null = null;
  private loadsInFlight = 0;
  /** When the last load, mint or send of ours began (`PLAY_HOLD_MS`). */
  private flightAt = 0;
  /** Bumped by every `load` and `reset`: a load whose number moved on while it prepared (a
   * newer book was started, or the route was reset) stands back, never sending its queue
   * over the newer one or taking `loaded` from it. */
  private loadSeq = 0;
  /** Bumped by every queue sent: the receiver answers a LOAD a newer one replaced with a
   * rejection (both SDKs), which is that newer one's business, not a failure. */
  private queueSeq = 0;
  /** The receiver has no media of ours (stopped from elsewhere): the next play reloads. */
  private needsReload = false;
  /** The queue (`queueSeq`) a stuck window's last read found no media for (`stuckLapsed`): the
   * `needsReload` it set ends with a settled status of the book's on that queue, the receiver's
   * word that it holds the media after all (as an error shown ends with one, `erredQueue`). */
  private emptyReadQueue: number | null = null;
  /** The mapping the receiver plays while queues of ours are on their way (#490, fe#537): what it
   * had before them, else that of the newest send it took (`queue`), with the place this phone
   * meant then (`meant`: `intended` as it was before them, else that send's; undefined before the
   * book's first queue, which has no place on the receiver to go back to); the sends not answered
   * yet, each with the place it asked for (`flying`); and whether the latest send was rejected
   * outright (`restored`: the book reads by `map`, and an older send taken late is applied then).
   * Only a send newer than `queue` moves it, so sends answered out of order never restore the
   * wrong one. The service's, never a `Loaded`'s: a mint replaces that while a send is out
   * (`mintFresh`). Gone once no send is out, and with the book (`load`, `adoptQueue`, `reset`). */
  private sending: {
    queue: number;
    map: Mapping;
    meant: Intent | null | undefined;
    flying: Map<number, Intent | null>;
    restored: boolean;
  } | null = null;
  /** Whether the receiver has had a queue of the loaded book (one sent, or the one taken over,
   * `adoptQueue`): until then a send rejected outright has no place of the book to go back to
   * (`sending.meant`). */
  private bookQueued = false;
  /** The latest send (`queueSeq`) rejected outright and the place meant with the mapping it
   * restored (`settleSend`): once that send fails for good (`sendFailed`), the place this phone
   * means is that one, so a later file's status or error never reads as the receiver skipping
   * past the place it was refused. Until the next send, which keeps it with the mapping (a resend
   * with a fresh token asks the rejected place again first). */
  private restoredMeant: { queue: number; meant: Intent | null } | null = null;
  /** A null status's stop, held `NULL_SETTLE_MS` for a word of ours that says what ended
   * (`holdStop`). */
  private heldStop: { timer: ReturnType<typeof setTimeout>; queue: number } | null = null;
  /** The receiver has played some of this book since load. A failed first load goes back
   * to the phone once the receiver has exhausted its queue and its one fresh token. */
  private bookPlayed = false;
  private unplayable: (() => void) | null = null;
  private checkingUnplayable: number | null = null;
  /** The receiver plays another sender's book (another person's phone loaded theirs): its
   * statuses and progress are not this book's place, so they are ignored until this phone
   * loads (`sendQueue`) or adopts (`adoptQueue`) a book again. */
  private foreignMedia = false;
  /** The books loaded since one last landed (`load`): the media of one of them, still there while
   * a queue never answered has not landed (`unlandedQueue`), is no other sender's (`onStatus`). */
  private replaced: Loaded[] = [];
  private seen: SeenPlace | null = null;
  /** The place the last early-end reload started from (`isEarlyTranscodeEnd`): a stream that
   * ends again without real progress past it is the book's end after all. */
  private earlyEndRetryAt: number | null = null;
  private askedMove: { until: number } | null = null;
  private remoteMove: ((trackIndex: number, positionInTrack: number) => void) | null = null;
  private rateChange: ((rate: number) => void) | null = null;
  /** When the JS last set the speed: a status still carrying the old one is not the
   * receiver changing it. */
  private rateAskedAt = -Infinity;
  /** By book (`castBookKey`): when a cast token was last minted again for a refused receiver
   * (`freshToken`), whether the receiver has played with that token since (`notePlayed`), and
   * when the mint before it was (`prev`). Kept across loads and resets, so a book loaded again
   * mints no sooner than `REMINT_EVERY_MS` later unless its token played, and never a third
   * time within it; another book may mint at once, and two books refused in turn each keep
   * their own limit. A record older than `REMINT_EVERY_MS` limits nothing and is dropped. */
  private reminted = new Map<string, { at: number; played: boolean; prev?: number }>();
  /** The last play or pause this phone sent (`play`, `pause`) and when, until the receiver said
   * that state (then null): until it has, for at most `ASKED_MOVE_MS`, its status saying the
   * other state is one from before the command, no word on the play intent (`intentWord`). */
  private commanded: { playing: boolean; at: number } | null = null;
  /** A status of another book was taken for the media a queue of ours replaces while that queue
   * was on its way or its place had not landed (`onStatus`): the first tick after reads the
   * receiver's status again (`onProgress`), so another sender's load at the same time is seen. */
  private foreignHeld = false;
  /** When the last queue of ours was sent (`sendQueueOnce`): an `interrupted` stop within
   * `ASKED_MOVE_MS` of it is that load's own stop of the media it replaced (`replacedStop`). */
  private queuedAt = -Infinity;
  /** The mint on its way (`freshToken`) and the queue it is for, which a second refused send
   * of that queue waits on too. */
  private minting: { loaded: Loaded; done: Promise<boolean> } | null = null;
  /** The highest receiver queue item id a status named (`currentItemId`, `loadingItemId`), 0
   * before any: the receiver numbers each queue's items above every earlier one. */
  private topItem = 0;
  /** The highest item id a status named as current or listed (`queueItemIds`): the items of the
   * queue the receiver is on, which it can still go on through after a queue of ours replaces
   * it. Not a `loadingItemId` alone: an item the receiver has yet to play, whose media no status
   * has named. */
  private listedItem = 0;
  /** The queue last sent (`queueSeq`) and the highest item id named or listed before it went
   * out (`top`; `listed`: `listedItem` then), until its load answers: while no status since
   * named an item above it, the statuses are the queue it replaces still ending
   * (`ofEarlierQueue`). `terminalError`: an error naming no item, no media and nothing loading
   * was heard meanwhile (a queue's last), which may be this queue's refusal. Null when no item id
   * was known as it went out. */
  private earlierItems: {
    queue: number;
    top: number;
    listed: number;
    terminalError?: boolean;
  } | null = null;
  /** Whether the book should be playing: the latest settled word from either side, this
   * phone's command (`play`; `pause` or a `load`, which is sent paused) or the receiver's
   * own `playing`, `paused` or stop (the TV remote, Google Home) or the book's end, read when
   * no load of ours is in flight (`onStatus`, `stopped`); for a session it did not load and no
   * word came since, the play state it was taken over in (`adoptQueue`); null when none is
   * known. A queue sent again plays by it (`playOn`): the receiver's status reads
   * `buffering` or `loading` while it takes a seek or a load, whichever play state it ends
   * in. */
  private intentValue: boolean | null = null;
  /** Bumped by every play or pause this phone asks for (`play`, `pause`): a refused queue meant
   * paused pauses the later file the receiver went on to only when none came since
   * (`pauseIfPlaysOn`), as does a pause owed (`pauseOwed`). */
  private asks = 0;
  /** A pause this phone sent that the receiver rejected (idle on an error, between files), or that
   * a queue never answered (`queueMayLand`) had not landed for, by the queue (`queueSeq`) and ask
   * (`asks`) it was asked at: the receiver's own autoplay of a later file, or that queue's, would
   * play through it, and its `playing` is paused again (`resendPause`). `over`: the file of the
   * media such a queue replaces, when another than the one it asked for: what the receiver says
   * there is no word on that queue. */
  private pauseOwed: { queue: number; ask: number; over?: number } | null = null;
  /** The play a queue's paused landing sent (`settleLanding`), by the queue (`queueSeq`) and ask
   * (`asks`) it was sent at: the answer to that queue's load, coming later, sends no second one
   * (`sendQueueOnce`) unless a play or pause was asked since. `answered`: that answer sent none
   * for it, so a rejection of it coming after the answer sends the play then. */
  private landingPlay: LandingPlay | null = null;
  /** Where this phone means the receiver to be (`Intent`); null when nothing was asked (an
   * adopted session the receiver named no file for, or after a reset). */
  private intended: Intent | null = null;
  /** The queue (`queueSeq`) the receiver reported an error for while a load of ours was in
   * flight, and when: that load is a refused one (`ReceiverRefused`), and the receiver's
   * statuses while it is sent again (the later files it skips on to) are not the book's
   * place, for at most `ASKED_MOVE_MS` after the error (a load the receiver never answers
   * must not hide its statuses for good). */
  private refusedQueue: { seq: number; at: number; played?: CastMediaStatus } | null = null;
  /** The queue (`queueSeq`) the receiver's error was last shown for (`showError`, a reload that
   * failed): the receiver says that error again on every status read, which is no new one. An
   * error of a queue sent since (a play or seek that loaded the book again) is, though the
   * snapshot still reads `error` until a status of that queue places it. */
  private erredQueue: number | null = null;
  /** The file the book is on (the snapshot's, its place landed, or run on to by the receiver
   * itself: `Intent.ranOn`) while the receiver's last status there said it buffers, loads or
   * went idle with no reason (`isStuck`) before the file's end, since `at`;
   * `skip`: the place it held when the receiver then went on to a later file without playing
   * it, and when (`first`, then `at` for the latest later file still not settled), and whether
   * its latest status there was still not settled (`stuck`). A receiver refused the file it
   * plays retries it for half a minute, then skips on through the later files it is refused
   * too and says the error on the last (`stalledPlace`). `atEnd`: it began within
   * `EARLY_END_SLACK_S` of the file's end (`endedThere`), where a receiver buffers on its way to
   * the next file.
   * `fromStart`: the receiver ran on to this file and never played it (the stall began with the
   * status that moved the book on to it), so going past it is its refusal (`stalledPlace`).
   * `skip.ranOn`: held from the receiver's own run-on to the next file while the phone saw it
   * short of this one's end (`holdRunOn`). `skip.later`: the later file it is on and since when;
   * `skip.played`: it was seen playing there for real (`playsThere`); `skip.carried`: its only
   * `playing` there carried the time of the file it left, so its going on again to a further file
   * is its refusal there too. */
  private stall: {
    trackIndex: number;
    at: number;
    atEnd?: boolean;
    fromStart?: boolean;
    skip?: {
      position: number;
      at: number;
      first: number;
      stuck: boolean;
      ranOn?: boolean;
      later: { index: number; at: number };
      played?: boolean;
      carried?: boolean;
    };
  } | null = null;
  /** Fires when the hold on a stalled file ends (`holdLapsed`), at `holdTimerEnd`. */
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private holdTimerEnd: number | null = null;
  /** Bumped by each status event. A reload uses it to tell whether the receiver answered. */
  private heard = 0;
  private lastReceived: CastMediaStatus | null = null;
  /** The receiver's last status this phone took, sent or read (`onStatus`): a stuck window
   * whose read finds nothing ends on it alone (`stuckLapsed`). */
  private lastWord: CastMediaStatus | null = null;
  /** A play went to the receiver (`sendPlay`), and since then neither a pause (`pause`) nor a word
   * from it other than `paused`, which can be from before that play. */
  private playSent = false;
  /** The pause not sent last, as the receiver's word was that nothing plays (`pause`), by its ask
   * (`asks`), and when. */
  private pauseSkipped: { ask: number; at: number } | null = null;
  private polling = false;
  /** The wait for a word from the receiver after a reload it answered (`reload`). */
  private answerTimer: ReturnType<typeof setTimeout> | null = null;
  /** The reload whose token is being minted or whose queue is on its way (`reload`), by its
   * number (`reloads`): a play meanwhile shows it `playing` (`play`). */
  private reloading: number | null = null;
  private reloads = 0;
  /** The reload of a stalled file, paused (`pauseStalled`) or by the play intent (`reloadHeld`),
   * by its number (`reloads`): the receiver's own play or pause while its token is minted is the
   * book's (`stalledReloadWord`). */
  private heldReload: number | null = null;
  /** Bumped by every status that named a file of the loaded book and placed the snapshot
   * there: a book's load refused to the end reads it to tell whether the receiver has said
   * where it is in that book (`load`). A progress tick names no file and does not count. */
  private statusPlaces = 0;
  /** Receiver sample at the start of the no-progress window. An expired sample keeps
   * frozen PLAYING reports in loading until the receiver moves or stops. */
  private stuck: {
    trackIndex: number;
    position: number;
    since: number;
    expired?: boolean;
    checking?: boolean;
    replay?: CastMediaStatus;
  } | null = null;
  private stuckTimer: ReturnType<typeof setTimeout> | null = null;
  /** The session is ending (`refresh`'s `final` read): no status read from then on mints a token
   * or loads a queue (`reload`, `endedEarly`); the book goes back to the phone where it is. */
  private ending = false;
  /** What this session heard and did lately, written out around a refusal (`CastTrail`). */
  private readonly trail: CastTrail;
  /** A reload sent with a new token (`reload`: its queue's `queueSeq` and the file it asked
   * for) whose landing the trail has not written yet. */
  private trailedReload: { queue: number; trackIndex: number } | null = null;
  private readonly remote: CastRemote;

  constructor(
    remote: CastRemote,
    private readonly prepare: PrepareCast,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.trail = new CastTrail(now);
    this.remote = tracedRemote(remote, this.trail);
    this.unsubs.push(
      remote.onStatus((s) => this.onStatus(s)),
      remote.onProgress(() => this.onProgress()),
    );
  }

  private get playIntent(): boolean | null {
    return this.intentValue;
  }

  private set playIntent(value: boolean | null) {
    if (value !== this.intentValue) this.trail.note(`intent ${value}`);
    this.intentValue = value;
  }

  /** Note a status in the trail; the first settled one of a reload sent with a new token
   * (`trailedReload`) on the file it asked for writes the trail out: how the reload landed. A
   * settled status on another file (the replaced queue's later file the receiver skipped on to,
   * another sender's media) is no landing of it. */
  private traceStatus(status: CastMediaStatus | null, index: number | null, read: boolean) {
    const { event, key } = trailStatus(status, index, read);
    this.trail.note(event, key);
    const reload = this.trailedReload;
    if (reload?.queue !== this.queueSeq || !status || !isSettled(status)) return;
    if (index !== reload.trackIndex) return;
    this.trailedReload = null;
    this.trail.flush(`reload landed ${status.playerState}, intent ${this.playIntent}`);
  }

  /** Stop listening to the remote (the session ended). */
  detach() {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    // As the session's last read does (`ending`): a read, mint or load still on its way neither
    // loads a queue nor arms a timer for a session that is no longer the route.
    this.ending = true;
    this.clearTimers();
  }

  /** Read the receiver's status now (bounded) and fold it in, so the place handed back to
   * the phone or saved before iOS suspends the app is the receiver's latest. Not one read
   * while a queue was sent (or the route was reset): that is the receiver before it took the
   * queue, and an error it still says would count as that queue's refusal (`refusedQueue`).
   * `final`: the last read as the session ends (`ending`): what it says (an error, a hold's
   * refusal, a pause there, an early end) never mints a token nor loads a queue, and the place
   * it leaves is the one handed back (a held file's where it was held), nor does a timer act
   * after it. */
  async refresh(opts: { final?: boolean } = {}): Promise<void> {
    if (opts.final) {
      this.ending = true;
      this.clearTimers();
    }
    await this.read(false);
  }

  /** `refresh`, resolving the status folded in (null for no media, undefined for a failed
   * or superseded read). `refusal`: read for where the receiver went once a queue of ours failed
   * (`onRefused`). */
  private async read(
    refusal: boolean,
    confirming?: NonNullable<typeof this.stuck>,
  ): Promise<CastStatusRead> {
    const queue = this.queueSeq;
    const load = this.loadSeq;
    const ending = this.ending;
    const heard = this.heard;
    const reply = await this.remote.readStatus().catch(() => undefined);
    if (queue !== this.queueSeq || load !== this.loadSeq || ending !== this.ending)
      return undefined;
    // An older poll must not play over a stop or move pushed while the poll was in flight.
    // A frozen sample deliberately held for this read is still unconfirmed, even if
    // the SDK pushed it again while the receiver was answering.
    const replayed =
      confirming && confirming === this.stuck && confirming.replay === this.lastReceived;
    const received = heard !== this.heard && !replayed;
    const status = received ? this.lastReceived : reply;
    if (status && (!received || refusal)) this.onStatus(status, true, refusal);
    return status;
  }

  /**
   * Give a session the app did not load (it was relaunched mid-cast) its queue, so seeks
   * and file jumps can reload it: the tracks the store built for the receiver's book.
   */
  async adoptQueue(
    tracks: PlaybackTrack[],
    book: BookRef,
    status?: CastMediaStatus,
  ): Promise<void> {
    const seq = this.loadSeq;
    const loaded = await this.prepareLoaded(tracks, book);
    // A book loaded (or a reset) while this one prepared owns the receiver now.
    if (seq !== this.loadSeq) return;
    // The adopted queue's item ids, read before any was pushed: the first queue of ours fences
    // that queue's last statuses by them (`earlierItems`, `ofEarlierQueue`).
    if (status) this.noteItems(status);
    // A transcoded item the receiver was given mid-file counts from its `&t=`: without that
    // offset every place read from the receiver would be that far early (and saved so).
    loaded.adopted = {
      queueItemIds: status?.queueItemIds,
      queueContentIds: status?.queueContentIds,
    };
    const index = status ? castTrackIndex(status, loaded.urls, loaded.adopted) : null;
    this.intended = null;
    if (status && index !== null) {
      loaded.offsets[index] = castStreamOffset(receiverContentId(status));
      const position = Number.isFinite(status.position) ? status.position : 0;
      this.intend(index, position + loaded.offsets[index], { landed: true });
    }
    this.foreignMedia = false;
    this.earlyEndRetryAt = null;
    // Taken over playing or paused, as the store adopted it (`adoptReceiverBook`), unless a
    // play or pause from this phone came since that status was read: the command stands.
    this.playIntent ??= status
      ? status.playerState === 'playing' || status.playerState === 'buffering'
      : null;
    this.loaded = loaded;
    this.replaced = [];
    this.sending = null;
    this.restoredMeant = null;
    this.bookQueued = true;
    this.bookPlayed = true;
  }

  // --- PlaybackService ----------------------------------------------------

  async setup() {}

  async configure(_config: PlaybackConfig) {
    // Auto-rewind, Smart speed and Voice boost are the phone engine's: the receiver plays
    // plain audio. The skip lengths are applied by the store itself.
  }

  async load(
    tracks: PlaybackTrack[],
    startIndex: number,
    positionInTrack: number,
    chapters?: PlaybackChapter[],
    book?: BookRef,
  ) {
    if (!book) throw new Error('A cast needs the book it is loading');
    this.trail.note(`ask load f${startIndex}@${at1(positionInTrack)}`);
    const seq = ++this.loadSeq;
    this.earlyEndRetryAt = null;
    // A load of the book loaded (the store's Retry of it) keeps the receiver's having played it:
    // refused then, it is the listener's to retry, never handed back as unplayable.
    if (!this.loaded || !sameBook(this.loaded.book, book)) this.bookPlayed = false;
    this.playIntent = false;
    // The session's first book (a cast started or recast, or one after a reset): where the
    // receiver is, and what it plays, is not known yet (`Intent.from`).
    const fresh = !this.loaded;
    this.loadsInFlight++;
    this.flightAt = this.now();
    try {
      const loaded = await this.prepareLoaded(tracks, book);
      // A newer load (or a reset) came while this one prepared (its cast token can take a
      // round trip a cached one doesn't): it owns the receiver, this one stands back.
      if (seq !== this.loadSeq) return;
      loaded.chapters = chapters;
      if (this.loaded && !sameBook(this.loaded.book, book)) this.replaced.push(this.loaded);
      this.loaded = loaded;
      // The book before it goes with its sends: a place one of them restored included (a skip
      // rejected outright whose token is still minted), never this book's first queue's.
      this.sending = null;
      this.restoredMeant = null;
      this.bookQueued = false;
      // Where the queue starts: a transcoded start in a file's last seconds goes on to the next
      // file's start (`castStartPlace`, as `sendQueueOnce` sends it).
      const begin = castStartPlace(loaded.items, startIndex, positionInTrack);
      const ready = () => {
        this.update({
          state: 'ready',
          trackIndex: begin.index,
          position: begin.position,
          duration: tracks[begin.index]?.duration ?? 0,
        });
        // The place last seen is the book's before it: the queue landing late is no jump from there.
        this.see();
      };
      const placed = this.statusPlaces;
      let sent: boolean;
      try {
        sent = await this.sendQueue(startIndex, positionInTrack, false, fresh);
      } catch (err) {
        // The receiver took the queue but was refused a file of it and went on to a later
        // one (`ReceiverRefused`; its status, read again, shows where): it holds this book, so
        // the load stands. A failed load hands the book back to the phone
        // (`RoutedPlaybackService`), which would leave the receiver playing out of reach.
        if (!(err instanceof ReceiverRefused)) throw err;
        // Both sends failed. Android can acknowledge either queue before it tries the
        // URL, so the receiver's remaining media decides whether to hand the book back.
        if (seq !== this.loadSeq) return;
        const held = await this.holdsBook(err);
        // The session ending meanwhile (`ending`) hands the book back itself, and its read is
        // no word on what the receiver holds (`read` answers none across it): no failure of
        // this book to tell.
        if (seq !== this.loadSeq || this.ending) return;
        if (held === false) {
          // A book the receiver played: an error shown for the listener's Retry (`failedState`).
          if (this.bookPlayed) return this.showError(startIndex, positionInTrack, false);
          const cause = err.rejected?.err ?? err;
          throw new UnplayableCastBook(cause instanceof Error ? cause.message : 'LOAD_REFUSED', {
            cause,
          });
        }
        if (placed === this.statusPlaces) ready();
        if (held === undefined) return;
        // A play asked for while the queue was on its way (`play` holds it back) still
        // reaches the receiver, which holds this book: no queue sent again plays it here
        // (`playOn`: the play intent, a load's own boolean since it set it). Stopped there
        // meanwhile (`needsReload`), it has no media a play reaches: the place is loaded again,
        // unless a newer queue (a seek, a skip, a play's own reload) went out since the refusal
        // (`holdsBook` counts that as held): it carries the place and the play intent. Not while
        // another load of ours (or its mint) is still on its way besides this one: it goes out
        // by the play intent, or is played once it answers (`sendQueueOnce`), and a play now
        // would reach the media it replaces, as `play` holds one back.
        if (seq === this.loadSeq && this.playOn() && this.loadsInFlight === 1) {
          if (this.needsReload && err.queue === this.queueSeq) {
            void this.reloadPlaying().catch(() => undefined);
          } else {
            void this.sendPlay().catch(() => undefined);
          }
        }
        return;
      }
      if (!sent || seq !== this.loadSeq) return;
      // The receiver already said where it is in this book (its landing before an answer that
      // came late, or never: `answered`): its word stands, a `ready` would undo the play it took.
      if (placed !== this.statusPlaces && this.intended?.landed) return;
      ready();
    } finally {
      this.loadsInFlight--;
    }
  }

  async play() {
    this.trail.note('ask play');
    const ask = ++this.asks;
    this.playIntent = true;
    this.command(true);
    // A queue of ours on its way (or the token minted for it): it goes out playing, or is
    // played once the receiver has it (`sendQueueOnce`, `settleLanding`). A play now would reach
    // the media it replaces, or a receiver still taking it, and be lost or refused; nor is a
    // second queue sent for a stop that queue's answer clears (the replaced media's
    // `interrupted` sets `needsReload` while it is on its way). For at most `PLAY_HOLD_MS`.
    if (this.loadsInFlight > 0 && this.now() - this.flightAt < PLAY_HOLD_MS) {
      // A reload's token being minted (`reload`, a paused one included: `pauseStalled`): the
      // book is meant to play from now and is shown `playing` while the receiver takes it, as a
      // reload meant to play is (`reloadFresh`), or the store's 3 s stall watchdog would call
      // the mint and the load a dead stream.
      if (this.reloading !== null && this.snapshot.state !== 'playing') {
        this.update({ state: 'playing' });
      } else if (this.queueOut() && this.snapshot.state === 'paused') {
        // Turned on again: shown on its way, or the next press would be another play.
        this.update({ state: 'loading' });
      }
      return;
    }
    if (this.needsReload && this.loaded) {
      await this.reloadPlaying();
      return;
    }
    // The queue last sent was never answered nor landed (`unlandedQueue`): a play now would play
    // the media it replaces. Held as one on its way is (its paused landing plays, `settleLanding`),
    // nothing sent so no command's echo to wait for; past the hold the queue goes again, playing,
    // where it asked (the snapshot can show the media it replaces: `holdingAsked` is bounded).
    const unlanded = this.unlandedQueue();
    if (unlanded) {
      this.commanded = null;
      // Shown on its way, for the next press to turn off and the store's stall watchdog to end.
      if (this.snapshot.state !== 'playing') this.update({ state: 'loading' });
      if (this.now() - unlanded.at >= PLAY_HOLD_MS) await this.reloadPlaying();
      return;
    }
    // The receiver is on a later file it went on to from a stalled one (`skippingStalled`): a play
    // would play that file, not the one the book is on, which is loaded again there instead.
    if (this.skippingStalled()) {
      this.reloadHeld();
      return;
    }
    const queue = this.queueSeq;
    const seq = this.loadSeq;
    const starting = !this.bookPlayed && !!this.pendingIntent()?.queued;
    try {
      await this.sendPlay();
    } catch (err) {
      // Android can acknowledge the queue before the receiver tries its URL. A Play on
      // that media may reject while its refusal and replacement load are in flight.
      if (!starting) throw err;
      const superseded = () =>
        seq !== this.loadSeq || queue !== this.queueSeq || this.reloading !== null || this.ending;
      if (superseded()) return;
      const status = await this.read(false);
      if (superseded()) return;
      if (status === undefined) {
        // No word on what the receiver holds (a refused first load whose read got no answer
        // either, `load`'s `holdsBook`): the route stays, and the play is shown on its way,
        // `playing` then `loading` as a refused reload with no answer goes (`reloadFresh`), so
        // the store's stall watchdog offers Retry rather than a plain Play. Not once a play or
        // pause was asked since, nor once the receiver landed the place.
        if (ask === this.asks && !this.intended?.landed) this.showPlayComing();
        return;
      }
      if (status === null && this.remintDue()) {
        // This play stands over the receiver's pushed `null` the read can answer with (its
        // stop, `holdStop`): the fresh token's load goes out playing, unless a play or pause
        // was asked since.
        if (ask === this.asks) this.playIntent = true;
        this.reloadFresh(this.snapshot.trackIndex, this.snapshot.position);
        return;
      }
      if (!status || (status.playerState === 'idle' && status.idleReason && !status.loadingItemId))
        throw err;
    }
  }

  /** A handover's play held for a queue never answered (`unlandedQueue`) is shown on its way,
   * never a plain Play (the route's `ready`). */
  showHeldPlay() {
    if (this.playIntent && this.unlandedQueue()) this.showPlayComing();
  }

  /** A play the receiver said nothing of, shown on its way: `playing` (the phone's word) then
   * `loading`, for the store's stall watchdog to end with a Retry. */
  private showPlayComing() {
    if (this.snapshot.state !== 'playing') this.update({ state: 'playing' });
    this.update({ state: 'loading' });
  }

  async pause() {
    this.trail.note('ask pause');
    const ask = ++this.asks;
    this.playIntent = false;
    this.command(false);
    // Another sender's book is on the receiver: ours is already paused, theirs is theirs.
    if (this.foreignMedia) return;
    // The receiver is on a later file it went on to from a stalled one (`skippingStalled`): the
    // stalled file is loaded again there, paused (`pauseStalled`), the later file paused at once
    // meanwhile.
    if (this.skippingStalled()) {
      this.pauseStalled(true);
      return;
    }
    const queue = this.queueSeq;
    const out = this.queueOut();
    const silent = !this.lastPlaying();
    // Shown paused at once where a queue not landed is shown on its way: what the receiver says of
    // the media it replaces need not be this book's (`replaced`), and nothing else ends a spinner.
    // So too shown playing, once the receiver's last word is that this media does not.
    if (out && (silent || this.snapshot.state !== 'playing')) this.update({ state: 'paused' });
    // Sent all the same (it stops what the receiver still plays), and owed to a queue never
    // answered that lands playing. Not to media the receiver last said is paused (its answer would
    // be followed, and the next play sent there), nor again once one owed went there, unless the
    // receiver last said that media plays or a play went there since: the queue's answer or its
    // landing takes the pause, and that media's `playing` crossing it gets one (`crossesPause`).
    const owed = this.queueMayLand();
    const paused = this.lastWord?.playerState === 'paused';
    const needless = silent && !this.playSent && !!out && (paused || !!this.pauseOwed);
    if (owed) this.owePause(queue, ask);
    if (needless) {
      this.pauseSkipped = { ask, at: this.now() };
      return;
    }
    this.playSent = false;
    try {
      await this.remote.pause();
    } catch (err) {
      // Rejected (the receiver idle on an error, on its way to a later file): owed until it plays.
      // One owed already may be settled by now (the queue landed as it was out).
      if (!owed) this.owePause(queue, ask);
      // Nothing there to pause (a handover's receiver has no media yet): the queue is, as it lands.
      if (!out) throw err;
    }
  }

  async seekTo(positionInTrack: number, trackIndex = this.snapshot.trackIndex) {
    if (trackIndex !== this.snapshot.trackIndex)
      return this.skipToTrack(trackIndex, positionInTrack);
    this.trail.note(`ask seek @${at1(positionInTrack)}`);
    this.earlyEndRetryAt = null;
    if (this.foreignMedia) {
      // Ours waits for the next play, which loads it back at this place (`needsReload`).
      this.intended = null;
      this.update({ position: positionInTrack });
      this.see();
      return;
    }
    const item = this.loaded?.items[trackIndex];
    if (item?.transcoded || this.needsReload || this.skippingStalled() || this.unlandedQueue()) {
      // The receiver can't seek a transcoded stream: ask for it from there. Nor while it is on a
      // later file it went on to from a stalled one (`skippingStalled`), or plays the media a queue
      // never answered replaces (`unlandedQueue`): a seek would move that, not the file the book
      // is on.
      return this.skipToTrack(trackIndex, positionInTrack);
    }
    this.askMove();
    this.intend(trackIndex, positionInTrack);
    await this.remote.seek(positionInTrack);
    this.update({ position: positionInTrack });
    this.see();
  }

  async skipToTrack(index: number, positionInTrack = 0) {
    this.trail.note(`ask skip f${index}@${at1(positionInTrack)}`);
    if (!this.loaded) return;
    this.earlyEndRetryAt = null;
    if (this.foreignMedia) {
      // As `seekTo`: the next play loads ours back there.
      this.intended = null;
      this.update({
        trackIndex: index,
        position: positionInTrack,
        duration: this.loaded.tracks[index]?.duration ?? 0,
      });
      this.see();
      return;
    }
    this.askMove();
    const placed = this.statusPlaces;
    // The v4 native SDK has no "jump to item": reload the queue from there (it keeps the
    // speed and the play state). A newer queue (or a reset) that replaced it wins.
    if (!(await this.sendQueue(index, positionInTrack, this.playOn()))) return;
    // Landed before an answer that came late, or never: the receiver's word since stands (`load`).
    if (placed !== this.statusPlaces && this.intended?.landed) return;
    // Where the queue started (a transcoded file's last seconds go on: `castStartPlace`).
    const begin = castStartPlace(this.loaded.items, index, positionInTrack);
    this.update({
      trackIndex: begin.index,
      position: begin.position,
      duration: this.loaded.tracks[begin.index]?.duration ?? 0,
    });
    this.see();
  }

  async setRate(rate: number) {
    // Held at once (emitted once the receiver took it): a status or a reload meanwhile
    // already reads the asked speed.
    this.snapshot = { ...this.snapshot, rate };
    this.rateAskedAt = this.now();
    // Another sender's book keeps its own speed: ours goes with our next load. So does the media
    // a queue never answered replaces: ours goes as that queue lands (`settleLanding`).
    if (!this.foreignMedia && !this.unlandedQueue())
      await this.remote.setRate(rate).catch(() => undefined);
    this.update({ rate });
  }

  async setVolume() {
    // Deliberately nothing: see the class comment (the receiver's volume is the TV's).
  }

  async reset() {
    this.trail.note('ask reset');
    this.clearTimers();
    this.reloading = null;
    this.loadSeq++;
    this.queueSeq++;
    this.loaded = null;
    this.sending = null;
    this.bookQueued = false;
    this.restoredMeant = null;
    this.seen = null;
    this.earlyEndRetryAt = null;
    this.needsReload = false;
    this.intended = null;
    this.refusedQueue = null;
    this.erredQueue = null;
    this.replaced = [];
    this.stall = null;
    this.commanded = null;
    this.pauseOwed = null;
    this.playSent = false;
    this.pauseSkipped = null;
    this.landingPlay = null;
    this.foreignHeld = false;
    // The next book's play state is its own (`adoptQueue` takes the one it is taken over in).
    this.playIntent = null;
    // Another sender's book on the receiver is theirs: only ours is ever stopped (and
    // theirs stays ignored until this phone loads a book again, `sendQueue`).
    if (!this.foreignMedia) await this.remote.stop().catch(() => undefined);
    this.update({ ...INITIAL_SNAPSHOT, rate: this.snapshot.rate });
  }

  onRemoteMove(handler: ((trackIndex: number, positionInTrack: number) => void) | null) {
    this.remoteMove = handler;
  }

  onRateChange(handler: ((rate: number) => void) | null) {
    this.rateChange = handler;
  }

  /** Called when a book that never played here has nothing left the receiver can play: the
   * route hands it back to the phone. */
  onUnplayable(handler: (() => void) | null) {
    this.unplayable = handler;
  }

  adoptPlace(snapshot: PlaybackSnapshot) {
    this.snapshot = { ...snapshot };
    this.see();
  }

  getSnapshot() {
    return this.snapshot;
  }

  /** The book this service gave the receiver (`load`, `adoptQueue`), else null (none yet, or
   * a reset): what its reports are of. Set as its queue is sent, so not yet landed there while
   * a load is on its way (the route switch names nothing then). */
  loadedBook(): BookRef | null {
    return this.loaded?.book ?? null;
  }

  /** The queue of the book this service gave the receiver (`loadedBook`), with its chapters,
   * else null: the book a session that ends hands back to the phone
   * (`RoutedPlaybackService.endCast`). */
  loadedQueue(): { tracks: PlaybackTrack[]; chapters?: PlaybackChapter[]; book: BookRef } | null {
    const loaded = this.loaded;
    return loaded ? { tracks: loaded.tracks, chapters: loaded.chapters, book: loaded.book } : null;
  }

  subscribe(listener: (s: PlaybackSnapshot) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // --- internals ------------------------------------------------------------

  /** Whether a queue sent again (a seek into a transcoded file, a file jump, a refused
   * receiver's reload) should play: the play intent, else (an adopted session no word came
   * for yet) whether the book plays now, a receiver that buffers included (`adoptQueue` takes
   * one so). */
  private playOn(): boolean {
    return (
      this.playIntent ?? (this.snapshot.state === 'playing' || this.snapshot.state === 'loading')
    );
  }

  /** Whether `status` is the media a queue not landed replaces (`queueOut`), playing after all just
   * after a pause was not sent there (`pauseSkipped`), no play or pause asked since: resumed by the
   * TV remote before that pause, its word on the way. Never another sender's media. */
  private crossesPause(status: CastMediaStatus, index: number | null): boolean {
    const skipped = this.pauseSkipped;
    const loaded = this.loaded;
    if (!skipped || !loaded || status.playerState !== 'playing') return false;
    this.pauseSkipped = null;
    const want = this.queueOut();
    if (!want || this.foreignMedia || skipped.ask !== this.asks) return false;
    if (this.now() - skipped.at >= PAUSE_CROSS_MS) return false;
    if (isForeign(status, loaded)) return this.replaced.some((r) => !isForeign(status, r));
    if (index === null) return false;
    return index !== want.trackIndex || otherStream(status, index, loaded);
  }

  private sendPlay(): Promise<void> {
    this.playSent = true;
    return this.remote.play();
  }

  /** A play or pause this phone sent (`commanded`). One the snapshot already shows (a play
   * while the receiver plays) brings no status to clear it, so the receiver's next word (the
   * TV remote's pause) is its own. */
  private command(playing: boolean) {
    const shown = this.snapshot.state === (playing ? 'playing' : 'paused');
    this.commanded = shown ? null : { playing, at: this.now() };
  }

  /** Whether the receiver's `playing` (or, `false`, its `paused`) is a word on the play intent:
   * not a status saying the other state than this phone's command just sent, before the
   * receiver said the commanded one (`commanded`): that is the receiver from before it. */
  private intentWord(playing: boolean): boolean {
    const cmd = this.commanded;
    if (!cmd || this.now() - cmd.at >= ASKED_MOVE_MS) return true;
    if (cmd.playing !== playing) return false;
    this.commanded = null;
    return true;
  }

  /** Where a play that loads the book again starts (`needsReload`): the place this phone asked
   * for while the receiver has not landed it, less than `ASKED_MOVE_MS` after the move (a file
   * the receiver went on to after being refused it, which the snapshot shows, is not where the
   * book is: `refusedPlace`), or however long after by a queue it never answered
   * (`unlandedQueue`), else the snapshot's. */
  private reloadPlace(): { trackIndex: number; position: number } {
    return this.pendingIntent() ?? this.unlandedQueue() ?? this.snapshot;
  }

  /** Load the queue again at `reloadPlace`, playing: a play to a receiver stopped there
   * (`needsReload`) would reach no media, and one to a receiver that never took the queue
   * (`unlandedQueue`) the media that replaces. */
  private async reloadPlaying() {
    const at = this.reloadPlace();
    await this.sendQueue(at.trackIndex, at.position, true);
  }

  /** Our book is off the receiver (stopped from elsewhere, an early end not reloaded, an error
   * shown, or paused while the receiver skipped on from a stalled file with no new token to load
   * it again: `pauseStalled`): it waits paused, and the next play loads it again. */
  private stopped() {
    this.trail.note('stopped');
    this.needsReload = true;
    this.playIntent = false;
  }

  /** A null status with our book loaded: the stop from elsewhere it reads as (`stopped`, the
   * book shown paused) is taken `NULL_SETTLE_MS` later, unless a status of our book came
   * meanwhile (`onStatus`), or this phone asked for a play or sent a queue since: each says what
   * the book does from then on. A pause asked meanwhile reaches no media (the receiver rejects
   * it), so the stop still lands and shows the book paused. A null after a queue sent since the
   * hold began holds afresh, for that queue. */
  private holdStop() {
    if (this.heldStop?.queue === this.queueSeq) return;
    this.clearHeldStop();
    const ask = this.asks;
    const queue = this.queueSeq;
    const timer = setTimeout(() => {
      this.heldStop = null;
      if (
        !this.loaded ||
        this.loadsInFlight > 0 ||
        queue !== this.queueSeq ||
        (ask !== this.asks && this.playIntent !== false)
      ) {
        return;
      }
      this.stopped();
      if (this.snapshot.state !== 'idle' && this.snapshot.state !== 'ended') {
        this.update({ state: 'paused' });
      }
    }, NULL_SETTLE_MS);
    this.heldStop = { timer, queue };
  }

  private clearHeldStop() {
    if (this.heldStop) clearTimeout(this.heldStop.timer);
    this.heldStop = null;
  }

  private askMove() {
    this.askedMove = { until: this.now() + ASKED_MOVE_MS };
  }

  /** Mean the receiver to be at `(trackIndex, position)` from now on (`landed`: it is). Where
   * it was (`from`) is the snapshot's place, unless the last move has not landed and was asked
   * less than `ASKED_MOVE_MS` ago: the snapshot then holds that move's asked place
   * (`sendQueueOnce`, `holdingAsked`), and the receiver is still where that one left from.
   * Later, the receiver's statuses moved the snapshot again (a move that landed
   * unseen), and that one's `from` is long gone. `fresh`: a book's first load on this session,
   * whose `from` is unknown (`Intent.from`). `queued`: asked by a queue sent (`Intent.queued`),
   * or a move made while that queue's place has not landed (a seek right after a load: the
   * queue's paused landing is still no word from the receiver). Such a queue's place is chained
   * on however long ago it was asked, while its load is out or was never answered (`queueOut`).
   * Any other place taken while that queue has not landed keeps the file it asked for (`late`). */
  private intend(
    trackIndex: number,
    position: number,
    opts: {
      landed?: boolean;
      fresh?: boolean;
      queued?: boolean;
      ranOn?: Intent['ranOn'];
      elsewhere?: boolean;
      unanswered?: Intent['unanswered'];
    } = {},
  ) {
    const chained = this.pendingIntent() ?? (opts.landed || opts.ranOn ? null : this.queueOut());
    const late = opts.queued ? undefined : (this.unlandedQueue() ?? this.intended?.late);
    this.intended = {
      trackIndex,
      position: Math.max(0, position),
      at: this.now(),
      landed: opts.landed ?? false,
      from: chained
        ? chainedFrom(chained)
        : opts.fresh
          ? null
          : { trackIndex: this.snapshot.trackIndex, position: this.snapshot.position },
      replacedGone: chained?.replacedGone ?? false,
      queued: opts.queued || chained?.queued,
      ranOn: opts.ranOn,
      elsewhere: opts.elsewhere,
      unanswered: opts.unanswered ?? (late ? this.intended?.unanswered : undefined),
      late:
        late && late.trackIndex !== trackIndex
          ? { trackIndex: late.trackIndex, position: late.position }
          : undefined,
    };
  }

  /**
   * Follow the receiver's own moves in `intended` (no load of ours in flight). A file that
   * ended (`finished`), or a status already naming the next file after the one the receiver
   * played (idle with no reason between the two included), means the start of that next file,
   * the receiver's own run-on while it has not played there (`Intent.ranOn`). Playing or paused
   * on the meant file lands it.
   * Playing or paused on another file is followed (the TV remote, Google Home, a run-on) once
   * the meant file landed or `ASKED_MOVE_MS` went by; before that it is a file the receiver
   * skipped on to after being refused the meant one, which the error reloads from, and is
   * noted (`elsewhere`) for `refusedPlace`. A status with no position of its own (`position`
   * is then the snapshot's, maybe another file's) moves no place. Returns where the receiver was
   * seen on the file before when it ran on, unsettled, from short of that file's end
   * (`Intent.ranOn`, `short`), for `holdRunOn`; else null.
   */
  private followIntent(
    status: CastMediaStatus,
    index: number,
    position: number,
    last: number,
  ): { trackIndex: number; position: number } | null {
    const want = this.intended;
    const settled = isSettled(status);
    const next = !!want?.landed && index === want.trackIndex + 1;
    if (want?.late && isStuck(status) && this.takesLate(status, index)) {
      // Not landed yet (`unlandedQueue`), so a pause is owed to it and the replaced file's stop is
      // none.
      this.intend(index, want.late.position, { queued: true, unanswered: want.unanswered });
      return null;
    }
    const runOn = (reported = 0) => {
      const short = this.shortOf(index - 1, reported);
      this.intend(index, 0, { ranOn: { short } });
      return short;
    };
    if (idleOrLoadingOn(status)) {
      if (status.idleReason === 'finished') {
        // The receiver's own word that the file ended.
        if (index < last) this.intend(index + 1, 0, { ranOn: { short: null } });
      } else if (!status.idleReason && next) {
        // Between items, already naming the next file, at the time of the file it left (the
        // Android SDK names the item the receiver loads, with the time of the one it erred on).
        return runOn(status.position);
      }
      return null;
    }
    const at = Number.isFinite(status.position) ? position : 0;
    if (want && index === want.trackIndex) {
      // A buffering receiver can report 0 before it reaches the asked place.
      if (at > 0) want.position = at;
      if (settled && !want.landed) {
        want.landed = true;
        this.settleLanding(status);
      }
    } else if (next) {
      if (!settled) return runOn();
      this.intend(index, at, { landed: true });
    } else if (settled) {
      if (!want || want.landed || this.now() - want.at >= ASKED_MOVE_MS) {
        this.intend(index, at, { landed: true });
      } else {
        want.elsewhere = true;
      }
    }
    return null;
  }

  /** Whether the receiver's statuses and progress are the files it skips on to after being
   * refused the queue that is being sent again (`refusedQueue`), not the book's place: bounded
   * by `ASKED_MOVE_MS` after the error, so a load the receiver never answers hides nothing for
   * good. */
  private skippingRefused(): boolean {
    const refused = this.refusedQueue;
    return (
      this.loadsInFlight > 0 &&
      refused?.seq === this.queueSeq &&
      this.now() - refused.at < ASKED_MOVE_MS
    );
  }

  /** The queue being sent is a refused one (`ReceiverRefused`), from the first sign of it. */
  private refuseQueue(played: CastMediaStatus) {
    if (this.refusedQueue?.seq !== this.queueSeq) {
      this.refusedQueue = { seq: this.queueSeq, at: this.now() };
    }
    this.refusedQueue.played = played;
  }

  /** The queue being sent is refused as of now, keeping the later file it played meanwhile
   * (`refuseQueue`): a stop there is its place. */
  private noteRefused() {
    const played = this.refusedQueue?.seq === this.queueSeq ? this.refusedQueue.played : undefined;
    this.refusedQueue = { seq: this.queueSeq, at: this.now(), played };
  }

  /** Whether a status on file `index` says the receiver went past the file this phone means
   * (`intended`) before it ever played or paused there: playing or paused on a later file
   * (`within`: less than that long after the move). The Default Media Receiver goes on to the
   * next file it can play when it is refused one, from that file's start; not the media the
   * queue replaces playing or paused on (`replacedMedia`). A buffering or loading one is no sign:
   * a new media session's first status can still name the media it replaces, and the native
   * SDK's status carries no session id to tell them apart. */
  private skippedPast(status: CastMediaStatus, index: number, within = Infinity): boolean {
    return (
      isSettled(status) && this.laterUnlanded(index, within) && !this.replacedMedia(status, index)
    );
  }

  /** Whether file `index` is a later one than the file this phone means (`intended`) while that
   * has not landed, less than `within` after the move. */
  private laterUnlanded(index: number, within: number): boolean {
    const want = this.pendingIntent(within);
    return !!want && index > want.trackIndex;
  }

  /** The move this phone means (`intended`) while it has not landed, less than `within` after
   * it was asked; null otherwise. */
  private pendingIntent(within = ASKED_MOVE_MS): Intent | null {
    const want = this.intended;
    return want && !want.landed && this.now() - want.at < within ? want : null;
  }

  /**
   * Whether a status on file `index` is the media the queue in flight replaces, still playing
   * or paused where it was, never a sign that the queue was refused. With the receiver's place
   * known (`Intent.from`, the snapshot following it): the file it was on, at or past where it
   * was then. Unknown (a cast started or recast, `from` null: the receiver's media from before
   * this session can be on any file, playing or paused, and its first status can reach the
   * phone only once the queue is on its way): anything before the receiver said that media is
   * gone (`replacedGone`), as the replaced media's `interrupted` stop comes before any status of
   * the new media session.
   */
  private replacedMedia(status: CastMediaStatus, index: number): boolean {
    const want = this.intended;
    if (!want) return false;
    const from = want.from;
    if (!from) return !want.replacedGone;
    const at = Number.isFinite(status.position) ? status.position : 0;
    return index === from.trackIndex && at > 0 && at >= from.position - JUMP_SLACK_S;
  }

  /** The place asked by the queue last sent while the receiver neither answered that queue
   * (`Intent.unanswered`) nor landed it: it may still hold the media the queue replaces, which no
   * play, seek or speed of this book is sent to. Null otherwise. */
  private unlandedQueue(): Intent | null {
    const want = this.intended;
    return want?.queued && want.unanswered && !want.landed ? want : null;
  }

  /** Whether the receiver's last word was of media that plays, or is on its way to. */
  private lastPlaying(): boolean {
    const word = this.lastWord;
    return !!word && (word.playerState === 'playing' || isStuck(word) || !!word.loadingItemId);
  }

  /** Whether the queue last sent, never answered, has yet to land: its place is still the one meant
   * (`unlandedQueue`), or the receiver was followed off it (`Intent.late`). */
  private queueMayLand(): boolean {
    return !!this.unlandedQueue() || !!this.intended?.late;
  }

  /** Whether `status` on file `index` is a queue never answered, taken at last while the file it
   * replaces was followed (`Intent.late`). */
  private takesLate(status: CastMediaStatus, index: number): boolean {
    return this.intended?.late?.trackIndex === index && !this.namesEarlierItem(status);
  }

  /** Whether `status` on file `index` is the media a queue never answered replaces
   * (`unlandedQueue`), paused while a play is held for that queue (`play`), no place nor word of
   * this book's: on the very file asked for, from another URL (`otherStream`), its landing would
   * send the play there; on another file where it was (`replacedMedia`), its state all along or its
   * answer to a pause pressed before that play (the queue sent paused, or the pause owed to it),
   * it would drop the play. For as long as a paused landing plays (`pausedLanding`): no word from
   * the receiver is hidden for good. */
  private underUnlanded(status: CastMediaStatus, index: number, loaded: Loaded): boolean {
    const want = this.unlandedQueue();
    if (
      !want ||
      status.playerState !== 'paused' ||
      this.playIntent !== true ||
      this.now() - want.at >= PLAY_HOLD_MS
    ) {
      return false;
    }
    if (index === want.trackIndex) return otherStream(status, index, loaded);
    const own = want.unanswered === 'paused' || this.pauseOwed?.queue === this.queueSeq;
    return own && this.replacedMedia(status, index);
  }

  /** The place asked by the queue last sent, not landed, while its load is still out or was never
   * answered: the receiver has what it had before it however long ago it was asked (`intend`). */
  private queueOut(): Intent | null {
    const want = this.intended;
    if (!want?.queued || want.landed) return null;
    return want.unanswered || this.sending?.flying.has(this.queueSeq) ? want : null;
  }

  /** Whether file `index` is another file than the one this phone means (`intended`) while
   * that has not landed, less than `ASKED_MOVE_MS` after the move. */
  private unlandedOther(index: number | null): boolean {
    const want = this.pendingIntent();
    return index !== null && !!want && index !== want.trackIndex;
  }

  /** Whether stop `status` naming file `index` is the media a queue of ours replaced
   * (`onStatus`): an `interrupted` one on any file less than `ASKED_MOVE_MS` after the queue
   * was sent, landed or not (a new load's own stop of what it replaces, a recast onto the same
   * file included, which can reach the phone after the new media's first status) or before a
   * queue never answered landed (`queueMayLand`: the receiver takes it at last), or, before
   * the queue's place landed, one on a file other than the one it asked for (`unlandedOther`). */
  private replacedStop(status: CastMediaStatus, index: number | null): boolean {
    if (status.idleReason === 'interrupted') {
      return this.now() - this.queuedAt < ASKED_MOVE_MS || this.queueMayLand();
    }
    return !!this.intended?.queued && this.unlandedOther(index);
  }

  /** Whether idle `status`, on another file than the one a queue of ours asked for while that
   * has not landed (`unlandedOther`), is the media that queue replaced ending a file: no file of
   * the queue's can end before the one it starts on played. Followed (`followIntent`), it would
   * move the place this phone means to the file after it, and the queue's own landing would
   * then be the one taken for the replaced media. */
  private replacedEnd(status: CastMediaStatus): boolean {
    return status.idleReason === 'finished' && !!this.intended?.queued;
  }

  /** Whether `status` on file `index` is the receiver on its way while a move this phone asked
   * for has not landed on another file (`pendingIntent`), stuck there (`isStuck`) and so no
   * place: buffering or loading on a later file (no refusal either, `skippedPast`: the new
   * media's first status can name the media it replaces, or a file it skips on to), or idle with
   * no reason on any other file (between items, on its way to the asked file or on to a later
   * one after being refused it; its error follows). The Android SDK answers a queue load before
   * the receiver has tried its file, so these come once the load answered, and the store would
   * read a later file as the engine running off the asked one (`engineFault`), which stops the
   * book. */
  private onItsWay(status: CastMediaStatus, index: number): boolean {
    return (
      isStuck(status) &&
      (this.laterUnlanded(index, ASKED_MOVE_MS) ||
        (idleOrLoadingOn(status) && this.unlandedOther(index)))
    );
  }

  /** The place a status on file `index` (no load in flight) is not, as the receiver went on to
   * that later file from the file the book is on while it stalled there (`stall`, less than
   * `STALL_MS` before): the place it held. Each later file it goes on through without settling
   * (it is refused those too) holds it on, for as long as it stays there unsettled (a refused
   * file can be retried a while too), counted for `STALL_MS` after the first; one it plays or
   * pauses for `ASKED_MOVE_MS` after the last that was not (so about 68 s after the first at
   * most). Its error, a stop or a pause there is the stalled file's, at that place, by the rules
   * of `onStatus`, as is one after the hold ran out while the later file never played.
   * `refuse`: the receiver's word that it was refused the stalled file and went on, which loads
   * that file again there (`reloadHeld`): a later file it settles on playing when it never
   * played the stalled one (`fromStart`), one whose `playing` there is no real play
   * (`playsThere`: at the time of the file it left, carried over by the receiver), and any
   * other status on a later file once the hold ran out with that file never seen playing.
   * Null for any other status, which ends the hold: a move of the receiver's own (the TV
   * remote's next) is followed once it plays there for real, at once after a run-on
   * (`holdRunOn`), else once the hold's window ends with no error in it. Nor is the next file
   * held when the stall began within `EARLY_END_SLACK_S` of the file's end (`atEnd`,
   * `endedThere`) and the receiver reached it with no error: that is a file's normal end,
   * followed at once. */
  private stalledPlace(
    status: CastMediaStatus,
    index: number,
  ): { trackIndex: number; position: number } | 'refuse' | null {
    const on = this.snapshot.trackIndex;
    const now = this.now();
    // A hold past its elapsed time limit is no word on where the book is: this status is,
    // once the receiver settled on a file (`holdExpiredBy`). Its error, stop or buffer there
    // says nothing of having played on, and the hold still decides (it reloads the held file).
    if (this.holdExpiredBy(status)) this.dropHold();
    const stall = this.stall;
    if (index <= on) {
      // Idle at the file's end is the receiver going on to the next, no stall.
      const stuck = isStuck(status) && !(idleOrLoadingOn(status) && this.endedThere(on));
      if (!stuck || index < on) this.stall = null;
      else if (stall?.trackIndex !== on || stall.skip) {
        this.stall = { trackIndex: on, at: now, atEnd: this.endedThere(on) };
      }
      return null;
    }
    const want = this.intended;
    const ended = status.playerState === 'idle' && status.idleReason === 'finished';
    // Whether the hold was on as this status came (its error is the stalled file's).
    let held = this.skippingStalled();
    if (stall?.trackIndex === on && !ended) {
      let skip = stall.skip;
      if (!skip) {
        // On the file the phone means, landed, or run on to by the receiver itself and stuck
        // there since (a token that ended as the file before did): never a move this phone
        // asked for that has not landed, whose own rules tell a refusal (`skippedPast`).
        const meant = want?.trackIndex === on && (want.landed || !!want.ranOn);
        // Buffering in the file's last 10 s, then the next file with no error: the receiver
        // went on as at any file's end (`endedThere`).
        const wentOn = stall.atEnd && index === on + 1 && status.idleReason !== 'error';
        if (now - stall.at < STALL_MS && meant && !wentOn) {
          const stuck = isStuck(status);
          const later = { index, at: now };
          skip = stall.skip = {
            position: this.snapshot.position,
            at: now,
            first: now,
            stuck,
            later,
          };
          held = true;
          this.armHold();
        }
      } else {
        if (skip.later.index !== index) {
          // Gone on from a later file whose `playing` carried the time of the file it left: it
          // was refused that one as well, as a refused receiver skips on through the queue.
          if (skip.carried && !skip.played && index > skip.later.index) {
            // Within the hold, still walking the queue (idle, loading the file after this one:
            // the Android SDK's shape, no reason): its last error is the refusal (`onStatus`),
            // so the reload goes out once that queue has ended, as after any refusal, never
            // with its last statuses still to come.
            if (held && loadingOn(status)) return this.heldPlace();
            return 'refuse';
          }
          skip.later = { index, at: now };
          skip.carried = false;
        }
        if (held) {
          skip.stuck = isStuck(status) && now - skip.first < STALL_MS;
          if (skip.stuck) skip.at = now;
        }
      }
      if (skip && (held || !skip.played)) {
        if (status.playerState === 'playing') {
          const there = this.playsThere(status, skip.later.at);
          // At the later file's start, or still at the time of the file it left, once the hold
          // ran out: it never got past the refusal. Within the hold a carried time alone is no
          // refusal after a run-on (the TV remote's next, a file whose audio ends short says one
          // too): its
          // going on again says so, as does the hold running out with it never playing there.
          if (stall.fromStart || (there !== 'plays' && !held)) return 'refuse';
          // Seen stuck on the stalled file before it went on (not a run-on that names the next
          // file at once, `holdRunOn`): a carried time there is its refusal.
          if (there === 'carried' && !skip.ranOn) return 'refuse';
          if (there === 'carried') skip.carried = true;
          if (there === 'plays') {
            // After a run-on (`holdRunOn`) or the hold's window, a real play there is followed
            // at once; within another hold, once the window ends (`onProgress`).
            if (skip.ranOn || !held) {
              this.stall = null;
              return null;
            }
            skip.played = true;
          }
        } else if (!held && isStuck(status)) {
          return 'refuse';
        }
        // The timer runs to the hold's end as it stands (`holdLapsed` arms it again while it
        // lasts); after the window, this status decides.
        if (held && this.holdTimerEnd !== holdEnd(skip)) this.armHold();
        return this.heldPlace();
      }
    }
    if (held && stall?.skip) return this.heldPlace();
    this.stall = null;
    return null;
  }

  /** The place a hold on a stalled file keeps (`stall.skip`): that file, where it was held. */
  private heldPlace(): { trackIndex: number; position: number } | null {
    const stall = this.stall;
    return stall?.skip ? { trackIndex: stall.trackIndex, position: stall.skip.position } : null;
  }

  /** What playing status `status` on a later file the receiver reached at `since` says: it plays
   * there for real (`plays`: more than `END_SLACK_S` in, and no further than the time since lets
   * it be), it carries the time of the file it left (`carried`: further than that, as the
   * Default Media Receiver says its `currentTime` before it starts the next item), or it is at
   * that file's start (`start`, which can be followed by a buffer it never leaves). */
  private playsThere(status: CastMediaStatus, since: number): 'plays' | 'carried' | 'start' {
    const p = Number.isFinite(status.position) ? status.position : 0;
    if (!(p > END_SLACK_S)) return 'start';
    const elapsed = ((this.now() - since) / 1000) * (status.rate || 1);
    return p <= elapsed + END_SLACK_S ? 'plays' : 'carried';
  }

  /** Whether the receiver is on a later file it went on to from a stalled one (`stall.skip`):
   * before the hold's end (`holdEnd`). */
  private skippingStalled(): boolean {
    const skip = this.stall?.skip;
    return !!skip && this.now() < holdEnd(skip);
  }

  /** Whether the hold on a stalled file (`stall.skip`) is past its absolute limit, on the monotonic
   * clock (`HOLD_LIMIT_MS` after the receiver first went on from that file). */
  private holdExpired(): boolean {
    const skip = this.stall?.skip;
    return !!skip && this.now() - skip.first >= HOLD_LIMIT_MS;
  }

  /** Whether `status` ends a hold past its limit (`holdExpired`): the receiver settled, playing
   * or paused, on the file it names. An error, a stop or a buffer there (an iPhone suspended
   * while the receiver skipped on through files it was refused and erred on the last) is no word
   * that it played on: taken as the place, it would move the book past the held file's rest. */
  private holdExpiredBy(status: CastMediaStatus): boolean {
    return isSettled(status) && this.holdExpired();
  }

  /** Whether the hold's timer (`armHold`) is overdue by more than `TIMER_LATE_MS`: the JS was
   * frozen past the time it was due (an iPhone suspended the app), so the receiver may have done
   * anything since, unseen. */
  private holdOverdue(): boolean {
    return this.holdTimerEnd !== null && this.now() - this.holdTimerEnd > TIMER_LATE_MS;
  }

  /** End the hold on a stalled file without acting on it: the receiver's statuses are the book's
   * place again. */
  private dropHold() {
    this.stall = null;
    this.clearHoldTimer();
  }

  /** Whether idle `status` on file `trackIndex` reports no place of its own: an idle receiver
   * can say 0 (between items, refused, stopped), never where the book is on the file the snapshot
   * holds, and taken so a reload after its error would start the file over, or a file's end
   * (`finished`) would read as a move back to its start. A time it says there is where it
   * stopped, its own word. */
  private idleAtZero(status: CastMediaStatus, trackIndex: number): boolean {
    return (
      idleOrLoadingOn(status) && !(status.position > 0) && trackIndex === this.snapshot.trackIndex
    );
  }

  /** Note when a status says the media from before a move whose `from` is unknown is gone
   * (`replacedMedia`): any idle but a file's end (the replaced media's stop, the new media's
   * start, an error; a `finished` is that media going on to its next file), or a status naming
   * the meant file. */
  private noteReplacedGone(status: CastMediaStatus, index: number | null) {
    const want = this.intended;
    if (!want || want.from || want.replacedGone) return;
    const gone = idleOrLoadingOn(status) && status.idleReason !== 'finished';
    if (gone || index === want.trackIndex) want.replacedGone = true;
  }

  /** The receiver found a playable file after the last attempt at the refused one. Its
   * state, controls and next Play after a stop all belong to the file it reached. */
  private takeSkippedFile(
    status: CastMediaStatus,
    index: number,
    loaded: Loaded,
    refusal: boolean,
  ): boolean {
    const want = this.intended;
    if (
      !want ||
      this.stall?.skip ||
      index <= want.trackIndex ||
      idleOrLoadingOn(status) ||
      this.ofReplacedQueue(status, loaded)
    )
      return false;
    const skipped =
      want.queued && !this.remintDue() && this.skippedPast(status, index, ASKED_MOVE_MS);
    if (!refusal && this.erredQueue !== this.queueSeq && !skipped) return false;
    this.intended = null;
    this.intend(index, 0, { landed: isSettled(status), elsewhere: true });
    this.askedMove = null;
    this.needsReload = false;
    this.erredQueue = null;
    this.dropHold();
    return true;
  }

  /** Whether a status in flight names a URL none of the loaded queue's: the queue it replaces,
   * sent with the token before a mint, whose files the receiver can still be going through.
   * Not while the mint is on its way (`loaded` is still that queue). */
  private ofReplacedQueue(status: CastMediaStatus, loaded: Loaded): boolean {
    return !this.minting && !!status.contentId && castUrlIndex(status.contentId, loaded.urls) < 0;
  }

  /** Whether the status just sent (`noteItems` took its ids), while the last queue's load is in
   * flight, is of the queue it replaces, still ending: no status since that queue went out named
   * an item above the highest known before (`earlierItems`; the Android SDK's last error of a
   * queue names item 0 and no media), so none of the queue's own has come yet. The receiver
   * sends a queue's first status before its refusal in every trail so far; an anonymous error
   * heard here (`terminalError`) is read again once the load answers (`sendQueueOnce`), so a
   * refusal sent before any status of the new queue still counts. */
  private ofEarlierQueue(): boolean {
    const earlier = this.earlierItems;
    return earlier?.queue === this.queueSeq && this.topItem <= earlier.top;
  }

  /** Whether `status` names, as loading or current, an item known before the queue last sent, never
   * answered, went out (`earlierItems`): the queue it replaces, running on. */
  private namesEarlierItem(status: CastMediaStatus): boolean {
    const earlier = this.earlierItems;
    const item = status.loadingItemId || status.currentItemId;
    return !!item && earlier?.queue === this.queueSeq && item <= earlier.top;
  }

  /** Note the receiver's item ids in a status it sent (`topItem`, `listedItem`). */
  private noteItems(status: CastMediaStatus) {
    this.topItem = Math.max(this.topItem, status.currentItemId ?? 0, status.loadingItemId ?? 0);
    let listed = Math.max(this.listedItem, status.currentItemId ?? 0);
    for (const id of status.queueItemIds ?? []) if (id !== null && id > listed) listed = id;
    this.listedItem = listed;
  }

  /** A status while a load of ours is in flight that names the meant file playing or paused
   * lands it (`followIntent` reads none in flight, and the receiver sends no more once it
   * simply plays). */
  private landInFlight(status: CastMediaStatus, index: number, loaded: Loaded) {
    const want = this.intended;
    if (!want || want.landed || index !== want.trackIndex || !isSettled(status)) return;
    if (otherStream(status, index, loaded)) return;
    want.landed = true;
    // The receiver plays the latest queue: its mapping stands, whatever an older send says. Not
    // while the book reads by the mapping a rejected latest send restored (`restored`): that
    // landing is the media the receiver had, and an older send it takes later still moves it.
    if (this.sending && !this.sending.restored) {
      this.sending.queue = this.queueSeq;
      this.sending.map = mappingOf(loaded);
      this.sending.meant = want;
    }
    const at = Number.isFinite(status.position) ? status.position + loaded.offsets[index] : 0;
    if (at > 0) want.position = at;
    this.settleLanding(status);
  }

  /**
   * The receiver landed the place a queue this phone sent asked for (`Intent.queued`). Landed
   * paused while this phone means it to play (`pausedLanding`), the play is sent again: a queue
   * sent paused (a load, or a reload sent before the store's play came) lands paused whatever
   * play reached the receiver while it still took the queue (the store's play once a load
   * answered, before the receiver had loaded the file), and the book would sit paused where a
   * play was asked. That landing is no word from the receiver on the play state (`onStatus`).
   * A queue never answered takes the speed set since it was sent (`setRate`). Nothing is sent as
   * the session ends (`ending`): the phone takes the book back.
   */
  private settleLanding(status: CastMediaStatus) {
    const want = this.intended;
    if (!want?.queued) return;
    want.queued = false;
    this.replaced = [];
    if (this.ending) return;
    if (want.unanswered && this.rateAskedAt > this.queuedAt) {
      void this.setRate(this.snapshot.rate);
    }
    if (status.playerState === 'paused' && this.playIntent === true) {
      const sent: LandingPlay = { queue: this.queueSeq, ask: this.asks };
      this.landingPlay = sent;
      // Rejected: no play went, so the load's answer still sends one, or, once that answer sent
      // none for it (`answered`), the play goes now: still meant, no play or pause asked and no
      // queue sent since.
      void this.sendPlay().catch(() => {
        if (this.landingPlay !== sent) return;
        this.landingPlay = null;
        if (
          sent.answered &&
          this.playIntent === true &&
          sent.ask === this.asks &&
          sent.queue === this.queueSeq &&
          !this.ending
        ) {
          void this.sendPlay().catch(() => undefined);
        }
      });
    }
  }

  /** Whether status `status` on file `index` lands the place a queue of ours asked for paused
   * while this phone means the book to play (`settleLanding`). Less than `PLAY_HOLD_MS` after
   * the move: a landing nobody saw (an iPhone suspended as the cast began) leaves the queue
   * unlanded, and a pause from the TV remote read when the app comes back, long after, is the
   * receiver's word, never played over. */
  private pausedLanding(status: CastMediaStatus, index: number | null): boolean {
    const want = this.intended;
    return (
      !!want?.queued &&
      !want.landed &&
      index === want.trackIndex &&
      status.playerState === 'paused' &&
      this.playIntent === true &&
      this.now() - want.at < PLAY_HOLD_MS
    );
  }

  /** Whether the snapshot holds the place a queue in flight asked for (`sendQueueOnce`) against
   * the receiver: until the receiver plays or pauses there (`landInFlight`), its statuses and
   * ticks are the media the queue replaces (its stop, its file, its place), a file it skips on
   * to, or name no file, and are never the book's place. For at most `ASKED_MOVE_MS` after the
   * move: a load the receiver never answers must not hide them for good. */
  private holdingAsked(): boolean {
    return this.loadsInFlight > 0 && !!this.pendingIntent();
  }

  /** Whether the phone has been following the receiver just now (a status or a progress tick
   * within `EARLY_END_FRESH_MS`): it would have seen the receiver play any file it did. */
  private watching(): boolean {
    return !!this.seen && this.now() - this.seen.at <= EARLY_END_FRESH_MS;
  }

  /**
   * Where to load the queue again after the receiver stopped on an error naming file `index`
   * at `reported`, and where that error shows when it is not (`showError`). The meant place
   * while it has not landed (a move, or the next file after one that ended: the receiver skips
   * a file it is refused and errs on a later one). Past the meant file it landed on, while the
   * phone was watching (the receiver could not have played a later one unseen): the next file
   * after it, from its start, when it was seen at that file's end (`ranOut`), else the meant
   * file where it was last seen, refused mid-way and skipped on from. Otherwise the
   * error's own file, where the receiver said it stopped there, else (it can say 0 once idle)
   * where it was last seen on it: so too when the meant place never landed but the receiver played
   * or paused on another file (`elsewhere`) and the error came `ASKED_MOVE_MS` or more after
   * the move, as `followIntent` would have followed it had another status come (the receiver
   * sends none while it simply plays). For the same reason a move can land unseen (its
   * `playing` came while the load that asked was in flight, and no status since): that long
   * after the move, the meant file is reloaded where the statuses since last put it. A file the
   * receiver ran on to by itself from one it was seen short of the end of (`Intent.ranOn`,
   * `short`, more than `EARLY_END_SLACK_S` short), and never played: that file where it was,
   * when the receiver `erred` (the refusal cut it short). One it left within that of its end
   * ended there (`endedThere`): the error is the next file's, reloaded from its start.
   */
  private refusedPlace(
    index: number,
    reported: number,
    erred = true,
  ): { trackIndex: number; position: number } {
    const want = this.intended;
    if (want && !want.landed) {
      const late = this.now() - want.at >= ASKED_MOVE_MS;
      if (!want.elsewhere || !late) {
        if (erred && want.ranOn?.short) return want.ranOn.short;
        const seen = late ? this.seenOn(want.trackIndex) : 0;
        return { trackIndex: want.trackIndex, position: Math.max(want.position, seen) };
      }
    } else if (want && index > want.trackIndex && this.watching()) {
      if (this.ranOut(want.trackIndex)) return { trackIndex: want.trackIndex + 1, position: 0 };
      const seen = this.seenOn(want.trackIndex);
      return { trackIndex: want.trackIndex, position: Math.max(want.position, seen) };
    }
    // A time the receiver said there is its own word; 0 is none (it says so once idle).
    return { trackIndex: index, position: reported > 0 ? reported : this.seenOn(index) };
  }

  /** Where the receiver was last seen on file `trackIndex` (`seen`), 0 when not there. */
  private seenOn(trackIndex: number): number {
    return this.seen?.trackIndex === trackIndex ? this.seen.position : 0;
  }

  /** Where the receiver was on file `trackIndex` as it leaves it, when that is short of the
   * file's end (more than `EARLY_END_SLACK_S`, `endedThere`): the time its status leaving it
   * said (`reported`, the receiver's own word), else where the phone last saw it, while it was
   * watching (`watching`: it could not have played on to the end unseen); null otherwise. */
  private shortOf(
    trackIndex: number,
    reported = 0,
  ): { trackIndex: number; position: number } | null {
    if (reported > 0) {
      const at = reported + (this.loaded?.offsets[trackIndex] ?? 0);
      return this.atFileEnd(trackIndex, at, EARLY_END_SLACK_S)
        ? null
        : { trackIndex, position: at };
    }
    const seen = this.seen;
    if (!seen || seen.trackIndex !== trackIndex || !this.watching()) return null;
    return this.endedThere(trackIndex) ? null : { trackIndex, position: seen.position };
  }

  /** File `at.trackIndex` with its duration (`fallback` when unknown), `at.position` kept
   * within it. */
  private onFile(
    at: { trackIndex: number; position: number },
    fallback = 0,
  ): { trackIndex: number; position: number; duration: number } {
    const duration = this.loaded?.tracks[at.trackIndex]?.duration ?? fallback;
    return {
      trackIndex: at.trackIndex,
      position: Math.min(at.position, duration || Infinity),
      duration,
    };
  }

  /** Whether the receiver leaving file `trackIndex` with no error is that file's normal end: it
   * was last seen within `EARLY_END_SLACK_S` of it (`ranOut`), as an early end is told, since a
   * file's real audio can end that much short of its probed duration. The one end-of-file rule
   * for the receiver's own move on: such a file holds no stall (`stalledPlace`) and keeps no
   * place short of its end (`shortOf`), so the next file is followed at once. Only an error says
   * it was refused there (`refusedPlace`). */
  private endedThere(trackIndex: number): boolean {
    return this.ranOut(trackIndex, EARLY_END_SLACK_S);
  }

  /** Whether the receiver was last seen on file `trackIndex` at its end (within `slack` seconds
   * of the server's length): it may have ended
   * that file and gone on. A file of no known length may have ended anywhere. */
  private ranOut(trackIndex: number, slack = END_SLACK_S): boolean {
    const seen = this.seen;
    const at = seen?.trackIndex === trackIndex ? seen.position : -Infinity;
    return this.atFileEnd(trackIndex, at, slack);
  }

  /** Whether `position` on file `trackIndex` is within `slack` seconds of its end (the server's
   * length); a file of no known length may have ended anywhere. */
  private atFileEnd(trackIndex: number, position: number, slack: number): boolean {
    const duration = this.loaded?.tracks[trackIndex]?.duration ?? 0;
    return !(duration > 0) || position >= duration - slack;
  }

  /** The receiver's queue for a book, as sent from its start (no item requested mid-file). */
  private async prepareLoaded(
    tracks: PlaybackTrack[],
    book: BookRef,
    opts?: { freshToken?: boolean },
  ): Promise<Loaded> {
    const { items } = await this.prepare(tracks, book, opts);
    return { tracks, book, items, urls: items.map((i) => i.url), offsets: items.map(() => 0) };
  }

  /** Whether a refused receiver may be given a newly minted token for the loaded book now:
   * once per token minted, a token that never played once per `REMINT_EVERY_MS`, and never
   * more than two within it. */
  private remintDue(): boolean {
    const loaded = this.loaded;
    if (!loaded) return false;
    const last = this.reminted.get(castBookKey(loaded.book));
    if (!last) return true;
    const now = this.now();
    if (now - last.at >= REMINT_EVERY_MS) return true;
    return last.played && (last.prev === undefined || now - last.prev >= REMINT_EVERY_MS);
  }

  /**
   * The loaded queue again, its URLs carrying a newly minted cast token (fe#158): the server
   * caps the cast tokens of a device and of a person and ends the least recently used, which a
   * receiver may still be playing with, so its next file, seek or load is refused while the
   * cache still holds that token. Resolves whether the queue was swapped (false: not due, the
   * mint failed, or another book or a reset took the receiver meanwhile). One mint at a time
   * for a loaded queue: sent again and refused while one is on its way (a second seek, sent
   * with the token being replaced), it waits on that one and is sent again after the first, so
   * the later move is the one the receiver ends on. Another book loaded meanwhile asks for its
   * own.
   */
  private freshToken(): Promise<boolean> {
    const loaded = this.loaded;
    if (!loaded) return Promise.resolve(false);
    if (this.minting?.loaded === loaded) return this.minting.done;
    const done = this.mintFresh().finally(() => {
      if (this.minting?.done === done) this.minting = null;
    });
    this.minting = { loaded, done };
    return done;
  }

  private async mintFresh(): Promise<boolean> {
    const loaded = this.loaded;
    if (!loaded || this.ending || !this.remintDue()) {
      this.trail.note('mint not due');
      return false;
    }
    this.trail.note('mint');
    const book = castBookKey(loaded.book);
    const now = this.now();
    for (const [key, r] of this.reminted)
      if (now - r.at >= REMINT_EVERY_MS) this.reminted.delete(key);
    this.reminted.set(book, { at: now, played: false, prev: this.reminted.get(book)?.at });
    const seq = this.loadSeq;
    this.loadsInFlight++;
    this.flightAt = this.now();
    try {
      const fresh = await this.prepareLoaded(loaded.tracks, loaded.book, {
        freshToken: true,
      }).catch(() => null);
      this.trail.note(fresh ? 'minted' : 'mint failed');
      if (!fresh || seq !== this.loadSeq || this.loaded !== loaded) return false;
      fresh.chapters = loaded.chapters;
      // Nothing of the new token is sent yet: the receiver still plays what was (the adopted
      // queue, read by file; a transcoded file from its `&t=`) until the reload sends this one
      // (`sendQueueOnce` replaces the mapping then, and restores it should that send be
      // rejected outright). A send still on its way (a seek while a reload minted) restores
      // onto this one (`sending`).
      Object.assign(fresh, mappingOf(loaded));
      this.loaded = fresh;
      return true;
    } finally {
      this.loadsInFlight--;
    }
  }

  /** Load the queue on the receiver starting at `(index, position)`; a load the receiver
   * refuses (it rejects the load, or errs while it is in flight: `ReceiverRefused`) is sent
   * once more with a newly minted token (`freshToken`) before it fails. A refused load that
   * fails reads the receiver's status, so the place shown is the file it went on to.
   * Resolves whether this is still the latest queue sent (false: a newer one replaced it,
   * and the receiver's rejection of this one was that one's doing). `fresh`: the session's first
   * book, the receiver's place not known (`Intent.from`). */
  private async sendQueue(
    index: number,
    position: number,
    autoplay: boolean,
    fresh = false,
  ): Promise<boolean> {
    try {
      return await this.sendQueueOnce(index, position, autoplay, fresh);
    } catch (err) {
      // Not sent again once the session ends (`ending`): a mint on its way as it did still answers.
      if (!(await this.freshToken()) || this.ending) throw this.sendFailed(err, autoplay);
      // Still the session's first book: a mint slower than a move's window chains on nothing
      // (`intend`), and the receiver's place is no better known than before.
      return this.sendQueueOnce(index, position, autoplay, fresh).catch((again: unknown) => {
        throw this.sendFailed(again, autoplay);
      });
    }
  }

  /** `onRefused` for a queue `sendQueue` gave up on, meant paused or playing by the play intent as
   * it stood then (`autoplay` for a session no word came for): a paused one the receiver refused
   * on its way to a later file it plays is paused there (`pauseIfPlaysOn`). Returns `err`. */
  private sendFailed(err: unknown, autoplay: boolean): unknown {
    // Before the refusal's reads, which can take the later file's autoplay for a play.
    const wanted = this.playIntent ?? autoplay;
    // Rejected outright for good: the receiver plays on what it had, the place meant with it.
    const restored = this.restoredMeant;
    if (restored?.queue === this.queueSeq) this.restoreMeant(restored.meant);
    this.onRefused(err);
    if (!wanted && err instanceof ReceiverRefused) void this.pauseIfPlaysOn(err, false);
    return err;
  }

  /** Whether the receiver holds the book after refusing queue `refused` (`holdsBook`). When it
   * does on a later file it went on to, that file's own autoplay starts it whatever the queue
   * asked: a queue meant paused (`wanted` false: this phone's pause, a pause on the TV, a load)
   * pauses it there, never left playing through that pause. Not once a play was asked since
   * (`asks`), nor for a newer queue or book. Resolves `holdsBook`'s word (undefined: no answer). */
  private async pauseIfPlaysOn(
    refused: ReceiverRefused,
    wanted: boolean,
  ): Promise<boolean | undefined> {
    const seq = this.loadSeq;
    const asks = this.asks;
    const held = await this.holdsBook(refused);
    if (
      held &&
      !wanted &&
      asks === this.asks &&
      seq === this.loadSeq &&
      refused.queue === this.queueSeq &&
      !this.ending
    ) {
      this.playIntent = false;
      this.command(false);
      void this.remote.pause().catch(() => undefined);
    }
    return held;
  }

  /** A pause is owed (`pauseOwed`) from now, asked at `ask` with queue `queue` the last sent. */
  private owePause(queue: number, ask: number) {
    const want = this.unlandedQueue();
    const followed = this.intended?.late && this.intended.trackIndex;
    const over = want ? want.from?.trackIndex : followed;
    this.pauseOwed = { queue, ask, over: over === want?.trackIndex ? undefined : over };
  }

  /** The receiver settled `playing` or not on file `index` with a pause owed (`pauseOwed`), no
   * play, pause or queue of this phone's since, nor a play of the TV remote's (the play intent):
   * its `playing` (a later file it autoplayed, a queue never answered landing) is paused again, no
   * word on the play intent. Settled either way, nothing is owed from then on, but for the media
   * such a queue replaces (`over`): its `paused` is that very pause's, and the debt is the queue's.
   * Returns whether the pause was sent. */
  private resendPause(playing: boolean, index: number | null): boolean {
    const owed = this.pauseOwed;
    if (!owed) return false;
    const due = owed.queue === this.queueSeq && owed.ask === this.asks && this.playIntent === false;
    if (due && owed.over !== undefined && index === owed.over) return false;
    this.pauseOwed = null;
    if (!playing || !due || this.ending) return false;
    this.playIntent = false;
    this.commanded = { playing: false, at: this.now() };
    void this.remote.pause().catch(() => undefined);
    return true;
  }

  /** A load that failed: when the receiver erred on it (`ReceiverRefused`) it may have gone on
   * to a later file, so its statuses count again (`refusedQueue`) and its status is read again
   * for the place shown (`ReceiverRefused.where`). Returns `err`. */
  private onRefused(err: unknown): unknown {
    if (err instanceof ReceiverRefused && err.queue === this.queueSeq) {
      this.erredQueue = err.queue;
      const played = this.refusedQueue?.seq === err.queue ? this.refusedQueue.played : null;
      this.refusedQueue = null;
      const stop = this.lastReceived;
      if (played && this.loaded && stop?.idleReason === 'cancelled') {
        const index = castTrackIndex(played, this.loaded.urls);
        if (
          index !== null &&
          (castTrackIndex(stop, this.loaded.urls) === index ||
            (played.currentItemId != null && played.currentItemId === stop.currentItemId))
        ) {
          // The receiver reached this file and stopped before the SDK answered the load.
          // The final idle can name only its receiver item ID and carry a zero time.
          this.onStatus(played, true, true);
          this.onStatus(stop, true, true);
          err.stoppedOn = index;
        }
      }
      err.where = this.read(true);
    }
    return err;
  }

  /** Whether the receiver holds media of the loaded book after refusing queue `refused` (its
   * status read then, `ReceiverRefused.where`): playing, paused or on its way on a file of it,
   * not idle, nothing, or another sender's media. A newer queue sent meanwhile has the receiver
   * now, and counts as holding it. */
  private async holdsBook(refused: ReceiverRefused): Promise<boolean | undefined> {
    const status = await refused.where;
    if (refused.queue !== this.queueSeq) return true;
    if (
      refused.stoppedOn === this.snapshot.trackIndex &&
      this.snapshot.state === 'paused' &&
      (!status || status.idleReason === 'cancelled')
    )
      return true;
    return status === undefined ? undefined : holdsMediaOf(status, this.loaded);
  }

  private async sendQueueOnce(
    index: number,
    askedPosition: number,
    autoplay: boolean,
    fresh = false,
  ): Promise<boolean> {
    const loaded = this.loaded;
    if (!loaded) return false;
    this.foreignMedia = false;
    // A transcoded start in its file's last seconds starts the next file instead (fe#594): the
    // place meant and the snapshot follow that file.
    const { index: i, position } = castStartPlace(
      loaded.items,
      Math.max(0, Math.min(index, loaded.items.length - 1)),
      askedPosition,
    );
    const start = itemStartingAt(loaded.items[i], position);
    const items = loaded.items.map((it, n) => (n === i ? start.item : it));
    // The receiver plays what it had until it takes this queue: kept to restore should the
    // latest send be rejected outright (`sending`; the first of overlapping sends keeps it,
    // moved on by a newer send the receiver takes, `settleSend`), with the place meant there:
    // the one a rejected send restored (its resend, or a move made while its token was minted),
    // else the place meant now.
    const restored = this.restoredMeant;
    this.restoredMeant = null;
    const sending = (this.sending ??= {
      queue: 0,
      map: mappingOf(loaded),
      meant: restored ? restored.meant : this.bookQueued ? this.intended : undefined,
      flying: new Map(),
      restored: false,
    });
    sending.restored = false;
    this.bookQueued = true;
    loaded.adopted = undefined;
    loaded.urls = items.map((it) => it.url);
    loaded.offsets = items.map((_, n) => (n === i ? start.offset : 0));
    const sent = mappingOf(loaded);
    this.askMove();
    // Before this queue has its number: chained on the one last sent while that is out (`queueOut`).
    this.intend(i, position, { fresh, queued: true });
    const q = ++this.queueSeq;
    const top = Math.max(this.listedItem, this.topItem);
    this.earlierItems = top > 0 ? { queue: q, top, listed: this.listedItem } : null;
    sending.flying.set(q, this.intended);
    // A queue of ours is the book's place from now: no stall from before it holds a later file,
    // nor does a wait on a stuck receiver from before it run on (`watchStuck`): the receiver's
    // buffer of this queue is a new one.
    this.stall = null;
    this.clearStuck();
    // The place asked for is the book's from now, as a local engine's file load shows it: until
    // the receiver lands it, its statuses and ticks are the media this queue replaces
    // (`holdingAsked`), whose place must never be saved or end a listening span.
    const at = Math.max(0, position);
    if (this.snapshot.trackIndex !== i || this.snapshot.position !== at) {
      this.update({ trackIndex: i, position: at, duration: loaded.tracks[i]?.duration ?? 0 });
    }
    // By the play intent as it is now (`autoplay` for a session no word came for): a play or
    // pause may have come while the caller minted a token.
    const play = this.playIntent ?? autoplay;
    this.queuedAt = this.now();
    this.loadsInFlight++;
    this.flightAt = this.now();
    try {
      let heard: boolean;
      try {
        heard = await this.answered(
          this.remote.load({
            items,
            startIndex: i,
            startTime: start.offset > 0 ? 0 : Math.max(0, position),
            rate: this.snapshot.rate,
            autoplay: play,
            book: loaded.book,
            title: loaded.tracks[0]?.album || loaded.tracks[0]?.title || '',
          }),
        );
      } catch (err) {
        // Rejected after the receiver erred on it: refused, as one that resolves so is (the
        // receiver took it).
        const refused = q === this.queueSeq && this.refusedQueue?.seq === q;
        this.settleSend(q, refused ? sent : null);
        if (q !== this.queueSeq) return false;
        if (refused) throw new ReceiverRefused(q, { err });
        // Rejected outright: the receiver plays on what it had (`settleSend` restored it), no
        // earlier queue of this one's (`earlierItems`).
        this.earlierItems = null;
        throw err;
      }
      // Taken, though a newer send may have replaced it: should that one be rejected outright,
      // this is the queue the receiver plays on, unless a send newer than this one was taken
      // (or this one's answer never came: `settleSend`).
      this.settleSend(q, sent, heard);
      if (q !== this.queueSeq) return false;
      // A terminal error with no item can belong to either queue. Once the send settles, ask
      // whether the receiver still reports that end before retrying (not for one already
      // refused, which is sent again as it is).
      if (
        this.refusedQueue?.seq !== q &&
        this.earlierItems?.terminalError &&
        this.ofEarlierQueue()
      ) {
        const status = await this.read(false);
        if (q !== this.queueSeq) return false;
        if (this.ending) return false;
        if (
          this.ofEarlierQueue() &&
          ((heard && status === null) ||
            (status?.playerState === 'idle' &&
              status.idleReason === 'error' &&
              namesNoItem(status)))
        ) {
          this.noteRefused();
        }
      }
      // The receiver answers a load with the queue's own status: none after it is an earlier one's.
      if (heard) this.earlierItems = null;
      // Its statuses stay ignored while it is sent again with a new token (the mint is a round
      // trip, while the receiver plays on into later files): `onRefused` lifts it on a failure.
      if (this.refusedQueue?.seq === q) throw new ReceiverRefused(q);
      this.needsReload = false;
      if (!heard && this.intended) this.intended.unanswered = play ? 'playing' : 'paused';
      // A play or pause asked for while the queue was on its way went to the media it replaced.
      // Not a play its paused landing sent before this answer, with no play or pause asked since
      // (`landingPlay`): the same play twice. Nor one for a load never answered whose landing
      // already had it sent (`settleLanding`): the receiver took that one, and a pause from the
      // TV remote in the time since would be played over.
      const landing =
        this.landingPlay?.queue === q && this.landingPlay.ask === this.asks
          ? this.landingPlay
          : null;
      const played = !!landing || (!heard && !!this.intended?.landed && !this.intended.queued);
      if (this.playIntent !== null && this.playIntent !== play) {
        // Never answered nor landed: either would reach the media it replaces. Its paused landing
        // plays (`settleLanding`), and its playing one is paused (`resendPause`).
        if (this.unlandedQueue()) {
          if (!this.playIntent) {
            this.owePause(q, this.asks);
            // The media it replaces paused since, while the place asked hid its word
            // (`holdingAsked`): the receiver sends no other.
            if (!this.lastPlaying() && this.snapshot.state === 'playing') {
              this.update({ state: 'paused' });
            }
          }
        } else if (!(this.playIntent && played)) {
          void (this.playIntent ? this.sendPlay() : this.remote.pause()).catch(() => undefined);
        } else if (landing) {
          landing.answered = true;
        }
      }
      return true;
    } finally {
      this.loadsInFlight--;
    }
  }

  /** Send `q` was answered: taken (`took`, its mapping; a refusal after the receiver took it
   * included) or rejected outright (null). A send newer than the mapping kept is the receiver's
   * from now (`sending.queue`), applied at once when the latest send was rejected outright, the
   * place it asked for the place meant from then; the latest rejected outright restores the
   * mapping kept, and its place once that send fails for good (`restoredMeant`). A send of a book
   * since replaced, or one already answered, is no word here, nor is an earlier send never
   * answered (`heard` false, `answered`), whether the latest was rejected outright before or
   * after it timed out: the receiver plays on what it had. */
  private settleSend(q: number, took: Mapping | null, heard = true) {
    const sending = this.sending;
    const asked = sending?.flying.get(q);
    if (!sending || asked === undefined) return;
    sending.flying.delete(q);
    // While the latest was rejected outright (`restored`) every send out is an earlier one.
    if (took && q > sending.queue && (heard || q === this.queueSeq)) {
      sending.queue = q;
      sending.map = took;
      sending.meant = asked;
      if (sending.restored) {
        this.applyMapping(took);
        this.restoreMeant(asked);
      }
    } else if (!took && q === this.queueSeq) {
      sending.restored = true;
      this.applyMapping(sending.map);
      if (sending.meant !== undefined) this.restoredMeant = { queue: q, meant: sending.meant };
    }
    if (sending.flying.size === 0) this.sending = null;
  }

  /** The place a restored mapping stands for is the one this phone means from now (`intended`),
   * never the rejected send's: the receiver's statuses there are no file it skipped on to, and an
   * error there reloads it, never the place it was refused. An adopted mapping is read by file
   * (`applyMapping` clears the place). */
  private restoreMeant(meant: Intent | null) {
    this.restoredMeant = null;
    if (!this.loaded?.adopted) this.intended = meant;
  }

  /** The book loaded reads the receiver's statuses by `map` from now. */
  private applyMapping(map: Mapping) {
    const loaded = this.loaded;
    if (!loaded) return;
    Object.assign(loaded, map);
    // Read by file again (`adopted`): its statuses are the place, not a queue's.
    if (map.adopted) {
      this.intended = null;
      this.askedMove = null;
    }
  }

  /** The receiver's answer to a queue's load (`load`), waited for at most `LOAD_ANSWER_MS`: one
   * that never comes (an SDK promise can hang) is taken as the load answered, so the receiver's
   * error while it was out (`refusedQueue`) makes it a refusal (`sendQueueOnce`), whose error
   * would otherwise never show, and its statuses tell the rest. Resolves whether the answer
   * came (false: never, `Intent.unanswered`). */
  private answered(load: Promise<void>): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => resolve(false), LOAD_ANSWER_MS);
      void load.then(() => resolve(true), reject).finally(() => clearTimeout(timer));
    });
  }

  /** A status the receiver sent, or one read (`read`, `refresh`): the SDK's last, which can be
   * the media a queue in flight replaces, so it never makes that queue a refused one, nor, while
   * the snapshot holds the queue's asked place (`holdingAsked`), a place, unless it was read for
   * where the receiver went after refusing the queue (`refusal`). */
  private onStatus(status: CastMediaStatus | null, read = false, refusal = false) {
    if (!read) {
      this.heard++;
      this.lastReceived = status;
      if (status?.playerState !== 'paused') this.playSent = false;
      if (status) this.noteItems(status);
    }
    this.lastWord = status;
    const loaded = this.loaded;
    const index = status && loaded ? castTrackIndex(status, loaded.urls, loaded.adopted) : null;
    this.traceStatus(status, index, read);
    if (status && !read && this.crossesPause(status, index)) {
      void this.remote.pause().catch(() => undefined);
    }
    if (!status) {
      // No media on the receiver: a play reaches none from now. Whatever was playing was
      // stopped from elsewhere, unless a word of ours follows (`holdStop`).
      if (this.loaded && this.loadsInFlight === 0) {
        this.needsReload = true;
        this.holdStop();
      }
      return;
    }
    if (this.foreignMedia) return;
    if (loaded && isForeign(status, loaded)) {
      // Our own load's earlier statuses can still name the book it replaces: while it is in
      // flight, and once it answered until its place lands (`pendingIntent`; a recast of
      // another book: the session's first statuses reach the phone late), or, never answered,
      // until it lands (`unlandedQueue`), when they are of a book it replaced (`replaced`: its
      // answer to a pause sent there). Taken as another sender's, they would have this book's own
      // statuses ignored from then on.
      const before = !!this.unlandedQueue() && this.replaced.some((r) => !isForeign(status, r));
      if (this.loadsInFlight > 0 || this.pendingIntent()?.queued || before) {
        // The media from before is another book: no status of this one is it (`replacedMedia`).
        if (this.intended && !this.intended.from) this.intended.replacedGone = true;
        this.foreignHeld = true;
        return;
      }
      // Another book's media stopped by a load (`interrupted`): the last word of the media
      // session a queue replaced, ours when this phone cast another book over it, which can
      // reach the phone long after that queue landed (the native status has no session id to
      // tell it by). Nothing of another sender's plays by it: theirs would say so itself.
      if (status.playerState === 'idle' && status.idleReason === 'interrupted') return;
      this.foreignMedia = true;
      this.needsReload = true; // a play here puts this book back on the receiver
      this.update({ state: 'paused' });
      return;
    }
    // A settled item of the queue a load in flight replaces (`ofEarlierQueue`) can name the very
    // URL the load asks for (a resend with the same token): neither its landing nor the receiver
    // skipping past it (`landInFlight`, `skippedPast`). Only an id from before the send: a read
    // takes no ids (`noteItems`), and one naming an item above them is the new queue's. A status
    // naming no media counts only with an id that was current or listed before the send: one
    // only ever seen loading did not say whose media it is.
    const earlier = this.earlierItems;
    if (
      this.loadsInFlight > 0 &&
      isSettled(status) &&
      status.currentItemId &&
      earlier &&
      this.ofEarlierQueue() &&
      status.currentItemId <= (status.contentId ? earlier.top : earlier.listed)
    )
      return;
    if (!read) {
      // A status of our book after a null one: the receiver's own word on what ended (a refused
      // queue's last error), not a stop from elsewhere.
      if (this.heldStop) {
        this.clearHeldStop();
        this.trail.note('stop not taken');
      }
      this.noteReplacedGone(status, index);
      this.stalledReloadWord(status);
    }
    // An identified file absent from the rebuilt book has no place on its timeline: the book
    // keeps the place last read. A pause or a stop there (the TV's, or this phone's) still
    // shows, and the book waits paused at its place: the receiver's media is not the book's,
    // so the next play or seek loads it again there (`stopped`). Not its error on the way to the
    // next file (`loadingItemId`, the Android SDK's refusal mid-queue): the receiver walks on.
    if (loaded?.adopted && index === null && receiverContentId(status, loaded.adopted)) {
      const stops =
        this.loadsInFlight === 0 &&
        (status.playerState === 'idle'
          ? !!status.idleReason && !status.loadingItemId
          : status.playerState === 'paused' && this.intentWord(false));
      if (stops) {
        this.stopped();
        if (this.snapshot.state !== 'paused') this.update({ state: 'paused' });
      }
      return;
    }
    if (status.playerState === 'idle' && status.idleReason === 'error' && this.loadsInFlight > 0) {
      // Refused while a load of ours is in flight (or a mint for one): that load is sent again
      // with a new token (`sendQueue`), whatever later file the receiver skips on to meanwhile.
      // Not, once the mint is done, an error of the queue it replaces (`ofReplacedQueue`, or
      // `ofEarlierQueue`: the Android SDK's last error of a queue names no media), nor one read
      // (the SDK's last, maybe that queue's). Each error while it skips on keeps its statuses
      // hidden a while longer (`skippingRefused`).
      if (read) return;
      if (this.ofEarlierQueue()) {
        if (this.earlierItems && namesNoItem(status)) this.earlierItems.terminalError = true;
        this.trail.note('of the queue before');
      } else if (loaded && !this.ofReplacedQueue(status, loaded)) {
        this.noteRefused();
      }
      return;
    }
    if (
      loaded &&
      index !== null &&
      this.loadsInFlight > 0 &&
      !read &&
      !this.ofReplacedQueue(status, loaded)
    ) {
      if (this.skippedPast(status, index)) {
        // The receiver plays or pauses a later file than the one this load asked for, which
        // it never played: it was refused that file and skipped on (to one in its cache too),
        // whether or not its errors reached the phone. The load is a refused one, as an error
        // makes it, and that later file is not the book's place.
        this.refuseQueue(status);
      } else {
        this.landInFlight(status, index, loaded);
        this.notePlayed(status, loaded, index);
      }
    }
    if (this.skippingRefused()) return;
    // The receiver settled playing, paused or stopped, whoever asked: the play intent from
    // now on. A status while a load of ours is in flight (a `paused` before it takes a play's
    // queue, the replaced item's `interrupted`; as the foreign check above) is not a word on
    // that load, though a stop still means the next play reloads. A stop with no book of ours
    // loaded (a reset's own, `reset` cleared the intent) is no word on a book either.
    const stoppedElsewhere =
      status.playerState === 'idle' &&
      (status.idleReason === 'cancelled' || status.idleReason === 'interrupted');
    // Once a queue of ours answered, the stop of the media it replaced can still come (a
    // recast: the session's first statuses reach the phone late): neither a place nor a stop
    // of the book that the next play would have to reload (`replacedStop`).
    if (stoppedElsewhere && !read && this.loadsInFlight === 0 && this.replacedStop(status, index)) {
      return;
    }
    if (stoppedElsewhere) this.needsReload = true;
    if (!refusal && this.holdingAsked()) return;
    // A status naming a file of our book with no load of ours in flight (the queue answered).
    const settledOurs = !!loaded && index !== null && this.loadsInFlight === 0;
    // Sent while the hold's timer is overdue (the app was frozen, an iPhone suspended: the SDK can
    // replay what it had before): the receiver's status is read again, and the hold acts on that
    // (`holdLapsed`), never on this one. Past the hold's limit, a status settled there is the
    // place (`stalledPlace` drops the hold, `holdExpiredBy`).
    if (
      settledOurs &&
      !read &&
      this.stall?.skip &&
      this.holdOverdue() &&
      !this.holdExpiredBy(status)
    ) {
      this.clearHoldTimer();
      this.holdLapsed();
      return;
    }
    // Once a refused queue has had its retry, the next file belongs to the receiver.
    // Release the failed move before interpreting the next file's state or controls.
    const askedAt = this.intended?.at;
    const afterRefusal =
      loaded && index !== null && this.takeSkippedFile(status, index, loaded, refusal);
    const wasBuffering = !!this.stall && !this.stall.skip;
    // A later file the receiver went on to from one it stalled on: no place nor play state (the
    // store would read it as the engine running off the book's place), read or sent (a read as
    // the session ends hands that place back to the phone); its error is the stalled file's,
    // reloaded where it was, a stop there (the TV remote's) stops the book there, a pause there
    // (the TV remote's) loads the stalled file again paused (`pauseStalled`), and its word that
    // it went on refused loads it again there by the play intent (`reloadHeld`).
    const stalled = settledOurs ? this.stalledPlace(status, index) : null;
    if (stalled === 'refuse') {
      this.reloadHeld();
      return;
    }
    if (stalled) {
      if (status.playerState === 'paused') {
        this.pauseStalled();
        return;
      }
      const ends = status.idleReason === 'error' || stoppedElsewhere;
      if (status.playerState !== 'idle' || !ends) return;
      this.stall = null;
    }
    // Once a queue of ours answered, the media it replaced playing or paused on, on another
    // file (`replacedMedia`), or ending a file there (`replacedEnd`), or any status naming the
    // URLs that queue replaced (the token before a mint) while its place has not landed
    // (`ofReplacedQueue`), or what a queue never answered replaces (`underUnlanded`): no place
    // (below), and no word on this book's play state either (its `playing` would have the queue's
    // paused landing played, its `paused` drop a play).
    const ofReplacedMedia =
      settledOurs &&
      ((this.unlandedOther(index) &&
        (idleOrLoadingOn(status) ? this.replacedEnd(status) : this.replacedMedia(status, index))) ||
        this.underUnlanded(status, index, loaded) ||
        (!!this.pendingIntent()?.queued && this.ofReplacedQueue(status, loaded)));
    // A queue of ours landing paused while a play stands: the queue's own state, no word on
    // the play intent (`settleLanding`, from `followIntent` below), read or sent. Nor is any
    // status before a book of ours is loaded or adopted (`adoptQueue` takes the play state the
    // session is taken over in), nor one from before this phone's play or pause (`intentWord`).
    if (
      loaded &&
      !this.pausedLanding(status, index) &&
      !ofReplacedMedia &&
      this.loadsInFlight === 0
    ) {
      if (isSettled(status)) {
        const playing = status.playerState === 'playing';
        if (!this.resendPause(playing, index) && this.intentWord(playing)) {
          this.playIntent = playing;
        }
      } else if (stoppedElsewhere) {
        this.playIntent = false;
      }
    }
    const trackIndex = stalled?.trackIndex ?? index ?? this.snapshot.trackIndex;
    const lastTrack = !loaded || trackIndex >= loaded.items.length - 1;
    let state = castState(status, {
      prev: this.snapshot.state,
      lastTrack,
      loading: this.loadsInFlight > 0,
    });
    const offset = loaded?.offsets[trackIndex] ?? 0;
    const duration = loaded?.tracks[trackIndex]?.duration ?? this.snapshot.duration;
    let position = stalled
      ? stalled.position
      : Number.isFinite(status.position) && !this.idleAtZero(status, trackIndex)
        ? status.position + offset
        : this.snapshot.position;
    // The file a refused receiver went on to can first say the time of the file it left
    // (`playsThere`), further in than it could have played since the move: its start.
    if (afterRefusal && askedAt !== undefined && this.playsThere(status, askedAt) === 'carried') {
      position = 0;
    }
    let took = false;
    if (settledOurs && !stalled) {
      if (ofReplacedMedia) return;
      // As in flight (`skippedPast`), once the load answered: only just after the move, as a
      // file the receiver played unseen may have run on into the next by now.
      if (this.skippedPast(status, index, ASKED_MOVE_MS) && this.remintDue()) {
        this.reloadFresh(index, position, false);
        return;
      }
      if (this.onItsWay(status, index)) return;
      const late = this.takesLate(status, index);
      const short = this.followIntent(status, index, position, loaded.items.length - 1);
      this.notePlayed(status, loaded, index);
      if (short) {
        this.holdRunOn(short, index);
        return;
      }
      if (
        idleOrLoadingOn(status) &&
        !status.idleReason &&
        this.intended?.ranOn &&
        !this.intended.landed &&
        this.intended.trackIndex === index
      ) {
        // The item being loaded has no position yet. The SDK can carry the previous time.
        position = 0;
      }
      // Nor has a queue never answered as the receiver takes it: 0, or the time of the media it
      // replaces, read as the place, would make its landing a jump from there.
      const taking = isStuck(status) ? this.unlandedQueue() : null;
      if (taking?.trackIndex === index) position = taking.position;
      // That queue taken at last, the file before followed meanwhile: the move this phone asked
      // for, made only now, so told as one. Its next file would read as that file running on
      // (`isUnaskedJump`), and the store would drop it as a report from before the follow.
      took = late && index === this.intended?.trackIndex && index !== this.snapshot.trackIndex;
    }
    const stuck = this.stuck;
    if (
      state === 'playing' &&
      stuck &&
      !this.stuckOwned() &&
      this.sameStuckSample(trackIndex, position) &&
      (stuck.expired || this.now() - Math.max(stuck.since, this.stall?.at ?? -Infinity) >= STUCK_MS)
    ) {
      if (!stuck.expired && !read && status.playerState === 'playing') {
        stuck.replay = status;
        void this.stuckLapsed();
        return;
      }
      stuck.expired = true;
      state = 'loading';
    }
    if (state === 'ended' && loaded && this.endedEarly(trackIndex, position, duration)) return;
    // The book's real end settles it as a pause does (the store reads it so): a seek or a file
    // jump after it loads the place paused.
    if (state === 'ended' && this.loadsInFlight === 0) this.playIntent = false;
    // The file a refused receiver went on to, buffering: `playing` for a book meant to play, as
    // through any buffer (`castState`), or the store's 3 s stall watchdog would pause a cast
    // about to play on a slow network; the stuck window bounds it (`watchStuck`).
    if (afterRefusal && status.playerState === 'buffering') {
      state = this.playOn() ? 'playing' : 'loading';
    }
    if (state === 'error' && loaded) {
      // Only as the error arrives: one already shown is the listener's to retry (the receiver
      // says it again on every status read, as when the app comes back, and each would mint).
      // Shown for this queue (`erredQueue`): the error of one sent since is a new one, while the
      // snapshot still reads `error` from the last.
      if (!refusal && this.erredQueue !== this.queueSeq && this.remintDue()) {
        this.reloadFresh(trackIndex, position);
      } else if (status.loadingItemId) {
        this.erredQueue = this.queueSeq;
        this.update({ state: 'loading' });
      } else {
        this.showError(trackIndex, position, index !== null);
        if (!refusal) this.checkUnplayable();
      }
      return;
    }
    if (state === 'ended' && duration > 0) position = duration; // the book's end reads as finished
    if (loaded && index !== null && isSettled(status) && !stalled) {
      if (status.playerState === 'playing') this.bookPlayed = true;
      if (this.erredQueue === this.queueSeq) {
        this.erredQueue = null;
        this.needsReload = false;
      }
      // Not a frozen `playing` at the stuck window's time (`loading` above): a replay of the
      // SDK's last, no word that the media is back.
      if (this.emptyReadQueue === this.queueSeq && state !== 'loading') {
        this.emptyReadQueue = null;
        this.needsReload = false;
      }
    }
    const patch: Partial<PlaybackSnapshot> = { state, trackIndex, position, duration };
    // The receiver's speed, when it changed by itself (not one we just set).
    if (
      status.rate > 0 &&
      Math.abs(status.rate - this.snapshot.rate) > 0.01 &&
      state === 'playing' &&
      !this.askedMove &&
      this.now() - this.rateAskedAt > ASKED_MOVE_MS
    ) {
      patch.rate = status.rate;
      this.rateChange?.(status.rate);
    }
    if (index !== null) this.statusPlaces++;
    const before = this.snapshot.trackIndex;
    // An idle on the book's file or the next is the receiver's own: the time it says is where it
    // stopped (`idleAtZero`), or the time of the file it left as it names the next, never a jump
    // of the listener's to report. One on another file is a move (the TV remote's previous).
    this.place(
      patch,
      index !== null && (!idleOrLoadingOn(status) || index < before || index > before + 1),
      !!afterRefusal || took,
    );
    // Coming out of a buffer with fresh progress starts a new no-progress window.
    if (
      wasBuffering &&
      status.playerState === 'playing' &&
      this.stuck &&
      !this.stuck.expired &&
      position > this.stuck.position
    )
      this.clearStuck();
    this.watchStuck(state === 'playing' && !this.stuckOwned());
    // The book went on to this file on a status that says the receiver is stuck there: a stall
    // on it from now (`stalledPlace` read this status against the file before), so a file the
    // receiver is refused from its start (a token that ended as the file before did) holds the
    // later ones it skips on to as well.
    if (settledOurs && !stalled && index !== before && isStuck(status)) {
      this.stall = { trackIndex: index, at: this.now(), fromStart: true };
    }
  }

  /**
   * The receiver says the last file `finished`, but the place is well before its end
   * (`isEarlyTranscodeEnd`: a transcoded stream the server or a proxy closed reads as a
   * normal end; so does a dropped direct one): that is not the end of the book, and reading
   * it so would mark the book finished and save its end. The place is the receiver's, else
   * (it reports 0 once idle) where it was last seen playing.
   * Seen playing just now: the queue is loaded again there and plays on. Seen long ago (an
   * iPhone suspended the sender, and the receiver may have played on to the real end): the
   * book comes back paused at that place, and the next play loads it there. A stream that
   * ends again without real progress past the reload is the end after all. Returns whether
   * it handled the status (false: the book's real end).
   */
  private endedEarly(trackIndex: number, reported: number, duration: number): boolean {
    if (this.loadsInFlight > 0) return false;
    const seen = this.seen?.trackIndex === trackIndex ? this.seen : null;
    const age = seen ? this.now() - seen.at : Infinity;
    const place = Math.min(reported > 0 ? reported : (seen?.position ?? 0), duration);
    // Seen playing long enough ago to have played on to the end unseen (an iPhone suspended
    // through it): its `finished` is the book's end. The time since only decides that; an
    // early end keeps the receiver's own last place.
    const reach = seen?.playing ? seen.position + (age / 1000) * seen.rate : place;
    const ended = Math.min(Math.max(place, reach), duration);
    if (!isEarlyTranscodeEnd(ended, duration, this.earlyEndRetryAt)) return false;
    this.earlyEndRetryAt = place;
    // Played on by the play intent (a book seen buffering may be meant to play); not seen
    // just now, the place may long be passed.
    // Nor as the session ends (`ending`): the phone takes the place back.
    if (!(this.playIntent ?? seen?.playing) || age > EARLY_END_FRESH_MS || this.ending) {
      this.parkPaused(trackIndex, place, duration);
      return true;
    }
    this.place({ state: 'loading', trackIndex, position: place, duration }, false);
    void this.sendQueue(trackIndex, place, true).catch(() => {
      // Could not load it again: paused there, and the next play tries again.
      this.stopped();
      this.update({ state: 'paused' });
    });
    return true;
  }

  /**
   * The receiver stopped on an error with our book loaded (a later file, a seek or a reload
   * it was refused): the queue is loaded again with a newly minted cast token (`freshToken`)
   * at the place this phone means (`refusedPlace`: the file the receiver was refused, not a
   * later one it skipped on to), playing on by the play intent (`playOn`), else paused,
   * before the error reaches the store, which shows that place from now. A reload that fails
   * is the error after all. `erred`: the receiver said an error (not only played a later file,
   * `skippedPast`).
   */
  private reloadFresh(index: number, reported: number, erred = true) {
    // For a session no word came for yet (`playOn`), as it was before the error.
    const playing = this.playOn();
    this.trail.flush(
      `refused f${index}@${at1(reported)} intent ${this.playIntent} shown ${this.snapshot.state}: reload ${playing ? 'playing' : 'paused'}`,
    );
    // A book meant to play stays `playing` while the receiver takes the reload, as through its
    // buffering (`castState`): a `loading` would have the store's 3 s stall watchdog call the
    // mint and the load a dead stream.
    this.reload(
      this.refusedPlace(index, reported, erred),
      playing,
      playing ? 'playing' : 'loading',
      () => {
        this.erredQueue = this.queueSeq;
        this.update({ state: this.failedState() });
        this.checkUnplayable();
      },
    );
  }

  /**
   * A pause, this phone's (`asked`) or the TV remote's (the receiver paused on the later file),
   * while the receiver skips on from a stalled file (`skippingStalled`): the receiver settled
   * on that later file would be followed as its own move once the hold ends, the book's place
   * lost to it. The stalled file is loaded again at the stalled place, paused, with a newly
   * minted token (`reload`), so the phone shows it paused there and the next play from either
   * side resumes there. This phone's pause is sent as well, so the later file does not play on
   * through the mint's round trip: its `paused` there is held as any status there is
   * (`stalledPlace`), and is the receiver's word that a play from the TV remote while the token
   * is minted is a new one (`stalledReloadWord`). With no token to be had (none due, or the mint
   * failed), the receiver's media is stopped, as a stop from the TV remote there is taken
   * (`onStatus`): the book waits paused where it stalled, and the next play loads it again
   * there (`stopped`).
   */
  private pauseStalled(asked = false) {
    if (!this.stall?.skip) return;
    this.trail.note(asked ? 'pause stalled (asked)' : 'pause stalled (receiver)');
    this.playIntent = false;
    // A reload of it failed and stopped the receiver's media (`stopped`): a `paused` there since
    // (the receiver's answer to this phone's pause) is no new pause, nor is another stop due.
    if (this.needsReload) return;
    if (asked) {
      // Commanded against the receiver's state, not the snapshot's (`command`): the reload's
      // `paused` shown here would clear it on a second pause, and a `playing` from before this
      // pause would read as the TV remote's play (`stalledReloadWord`).
      this.commanded = { playing: false, at: this.now() };
      void this.remote.pause().catch(() => undefined);
    }
    // A load of ours on its way (a reload's token being minted) goes out by the play intent.
    const at = this.heldPlace();
    if (this.loadsInFlight > 0 || !at) return;
    this.heldReload = this.reload(at, false, 'paused', (wanted) => {
      void this.remote.stop().catch(() => undefined);
      if (!wanted) return this.update({ state: 'paused' });
      // A play came while the token was minted: the failure is shown, as a reload's is.
      this.erredQueue = this.queueSeq;
      this.update({ state: 'error' });
    });
  }

  /** The receiver's own play or pause (the TV remote's) while the token for the reload of a
   * stalled file is minted (`heldReload`: `pauseStalled`, `reloadHeld`): the book's play intent,
   * so the reload goes out playing or paused at the stalled place (`sendQueueOnce` reads it
   * then), shown so meanwhile, as this phone's play then does (`play`). Its statuses are no place
   * meanwhile (`holdingAsked`). Not a `playing` from before this phone's pause (`intentWord`):
   * the receiver answers that pause with its `paused` first. Nor any after an error meanwhile:
   * the receiver skips on to a later file it is refused, which can play by itself, no word of
   * the TV remote's. */
  private stalledReloadWord(status: CastMediaStatus) {
    const id = this.heldReload;
    if (id === null || this.reloading !== id || !this.minting) return;
    if (status.playerState === 'idle' && status.idleReason === 'error') {
      this.heldReload = null;
      return;
    }
    if (!isSettled(status)) return;
    const playing = status.playerState === 'playing';
    if (!this.intentWord(playing)) return;
    this.playIntent = playing;
    const shown = playing ? 'playing' : 'paused';
    if (this.snapshot.state !== shown) this.update({ state: shown });
  }

  /**
   * Load the queue again at `at` with a newly minted cast token (`freshToken`), playing on by the
   * play intent as it is once the token is had (`playing` for a session no word came for),
   * showing `shown` meanwhile; when no token is due, the mint fails or the load does, the book
   * is off the receiver (`stopped`) and `fail` says how, told whether it was meant to play then. A
   * reload shown `playing` on this phone's word alone that the receiver never confirms (it lands
   * nowhere: the load never answered, `unlandedQueue`, or answered and then no status
   * within `LOAD_ANSWER_MS`) goes `loading`, the store's stall watchdog's, which offers a Retry;
   * the receiver's `playing`, should it still come, is shown as ever. Returns the reload's number
   * (`reloading`); null, and nothing sent, as the session ends (`ending`): the book is paused at
   * `at` for the phone to take back.
   */
  private reload(
    at: { trackIndex: number; position: number },
    playing: boolean,
    shown: PlaybackState,
    fail: (wanted: boolean) => void,
  ): number | null {
    const { trackIndex, position: place, duration } = this.onFile(at);
    if (this.ending) {
      this.parkPaused(trackIndex, place, duration);
      return null;
    }
    const seq = this.loadSeq;
    const id = ++this.reloads;
    this.reloading = id;
    // The place asked for from now (`holdingAsked`): the old queue's statuses while the token is
    // minted (the receiver skips on through its later files) are not the book's place.
    this.intend(trackIndex, place, { queued: true });
    this.place({ state: shown, trackIndex, position: place, duration }, false);
    const failed = () => {
      if (seq !== this.loadSeq) return;
      const wanted = this.playIntent ?? playing;
      this.trailedReload = null;
      this.trail.flush(`reload failed, wanted ${wanted ? 'playing' : 'paused'}`);
      this.stopped();
      fail(wanted);
    };
    void (async () => {
      const minted = await this.freshToken();
      // The session ended (`ending`) while the token was minted (a mint already on its way as
      // the last read came, or dropped as the listener stopped casting): nothing is sent to the
      // receiver it leaves and no failure is told, the book paused there.
      if (this.ending) {
        if (seq === this.loadSeq) this.parkPaused(trackIndex, place, duration);
        return;
      }
      if (!minted) return failed();
      // The store's play of a book whose load answered before the receiver erred comes while
      // the token is minted: `sendQueueOnce` sends by the play intent as it is then.
      // Its landing writes the trail out (`traceStatus`): the queue it sends is the next one.
      const trailed = { queue: this.queueSeq + 1, trackIndex };
      this.trailedReload = trailed;
      if (!(await this.sendQueueOnce(trackIndex, place, playing))) {
        // None sent (nothing loaded): no later queue's landing is this reload's.
        if (this.trailedReload === trailed) this.trailedReload = null;
        return;
      }
      // Nor, once it is gone, is the receiver's word on that load waited for.
      if (seq !== this.loadSeq || this.ending) return;
      if (!(this.playIntent ?? playing)) {
        this.update({ state: 'paused' });
        return;
      }
      const queue = this.queueSeq;
      const heard = this.heard;
      // Still the latest reload, shown `playing` with no landing nor word of the receiver's since.
      const confirm = () => {
        const silent =
          this.heard === heard &&
          seq === this.loadSeq &&
          queue === this.queueSeq &&
          !this.intended?.landed &&
          this.snapshot.state === 'playing';
        if (silent) this.update({ state: 'loading' });
      };
      this.clearAnswerTimer();
      // An unanswered load was already waited for `LOAD_ANSWER_MS` (`answered`).
      if (this.unlandedQueue()) confirm();
      else {
        this.answerTimer = setTimeout(() => {
          this.answerTimer = null;
          confirm();
        }, LOAD_ANSWER_MS);
      }
    })()
      .catch(async (err: unknown) => {
        if (seq !== this.loadSeq || this.ending) return;
        if (err instanceof ReceiverRefused) {
          this.trail.note('reload refused');
          // As it stood when the reload failed: the refusal's read can take the later file's
          // autoplay for the receiver's own play.
          const wanted = this.playIntent ?? playing;
          this.onRefused(err);
          // The receiver went on to a later file it can play: a reload meant paused (this
          // phone's pause, a pause on the TV) pauses it there (`pauseIfPlaysOn`).
          const held = await this.pauseIfPlaysOn(err, wanted);
          if (held === undefined) {
            // No word on what the receiver holds (its read got no answer): the route stays, and
            // a reload shown `playing` on this phone's word alone goes `loading`, as one the
            // receiver never confirms does (`confirm`), for the store's Retry.
            if (
              seq === this.loadSeq &&
              !this.ending &&
              !this.intended?.landed &&
              this.snapshot.state === 'playing'
            )
              this.update({ state: 'loading' });
            return;
          }
          if (held) return;
        }
        if (seq === this.loadSeq && !this.ending) failed();
      })
      .finally(() => {
        if (this.reloading === id) this.reloading = null;
      });
    return id;
  }

  /** Start a fresh window when the receiver advances or changes file. */
  private watchStuck(stuck: boolean) {
    if (!stuck) {
      if (!this.keepsExpiredStuck()) this.clearStuck();
      return;
    }
    if (this.ending) return;
    const { trackIndex, position } = this.snapshot;
    if (this.sameStuckSample(trackIndex, position)) return;
    this.stuck = { trackIndex, position, since: this.now() };
    this.armStuck(STUCK_MS);
  }

  /** The no-progress window's sample is still the receiver's place: same file, within
   * `END_SLACK_S`. */
  private sameStuckSample(trackIndex: number, position: number): boolean {
    return (
      this.stuck?.trackIndex === trackIndex &&
      Math.abs(this.stuck.position - position) <= END_SLACK_S
    );
  }

  /** A hold, a load or a reload of ours answers for the receiver's progress, not the window. */
  private stuckOwned(): boolean {
    return !!this.stall?.skip || this.loadsInFlight > 0 || this.reloading !== null;
  }

  /** An expired window stays through the `loading` it shows, so repeated frozen reports leave
   * Retry armed. */
  private keepsExpiredStuck(): boolean {
    return !!this.stuck?.expired && this.snapshot.state === 'loading';
  }

  private armStuck(ms: number) {
    if (this.stuckTimer) clearTimeout(this.stuckTimer);
    this.stuckTimer = setTimeout(() => {
      this.stuckTimer = null;
      void this.stuckLapsed();
    }, ms);
  }

  private clearStuck() {
    if (this.stuckTimer) clearTimeout(this.stuckTimer);
    this.stuckTimer = null;
    this.stuck = null;
  }

  private clearTimers() {
    this.clearAnswerTimer();
    this.clearHoldTimer();
    this.clearStuck();
    this.clearHeldStop();
  }

  /** The book goes back to the phone paused at `position` on file `trackIndex`, the receiver's
   * playing ended (`stopped`). */
  private parkPaused(trackIndex: number, position: number, duration: number) {
    this.stopped();
    this.place({ state: 'paused', trackIndex, position, duration }, false);
  }

  /** Ask the receiver once more at the deadline. Progress in the reply starts a new
   * window, and its frozen `playing` shows loading (`onStatus`). A receiver whose last word
   * was that it buffers, loads or idles there leaves the last confirmed place for the store's
   * Retry when the read finds nothing, and so does a receiver that answers it has no media
   * (dropped without a word, fe#537). A `playing` it said is no frozen time without another
   * status at that time: a sender whose reads all fail (a hung SDK getter) must not pause a
   * healthy cast, so the window waits on for the receiver's word. */
  private async stuckLapsed() {
    const stuck = this.stuck;
    if (!stuck || stuck.checking || this.ending) return;
    if (this.stuckOwned()) return this.clearStuck();
    const remaining = (this.stall?.at ?? -Infinity) + STUCK_MS - this.now();
    if (remaining > 0) return this.armStuck(remaining);
    // One check at a time (a pushed replay asks too, `onStatus`); a throw in the fold must not
    // leave the window checking for good, every later frozen status dropped.
    stuck.checking = true;
    let status: CastStatusRead;
    try {
      status = await this.read(false, stuck);
    } finally {
      stuck.checking = false;
    }
    if (this.ending || this.stuck !== stuck) return;
    // The read can start a reload or a hold of ours (its error, its skip on), shown `playing`
    // while it mints: that owns the state now, and a `loading` here would hand it to the
    // store's stall watchdog mid-mint.
    if (this.stuckOwned()) return this.clearStuck();
    if (this.snapshot.state !== 'playing') return;
    // No answer is no word: a sender whose reads all fail must not pause a healthy cast. A
    // receiver that answers it has no media (`null`) dropped it without saying so (fe#537):
    // the book goes `loading` for the store's Retry, and a play reaches no media from now. Not
    // while a pushed `null`'s stop is held (`holdStop`): that one pauses the book.
    const empty = status === null && !this.heldStop;
    if (empty) {
      // A read that finds none is never folded in (`read`): noted here, as it decides.
      this.trail.note('stuck read none');
      this.needsReload = true;
      this.emptyReadQueue = this.queueSeq;
    } else if (!status && !(this.lastWord && isStuck(this.lastWord))) {
      return this.armStuck(STUCK_MS);
    }
    stuck.expired = true;
    this.update({ state: 'loading' });
  }

  private clearAnswerTimer() {
    if (this.answerTimer) clearTimeout(this.answerTimer);
    this.answerTimer = null;
  }

  /**
   * The receiver ran on, unsettled, to the next file from where it was short of the file
   * before's end (`short`, `Intent.ranOn`): it was refused that file mid-way. The phone keeps
   * showing that file there, not the next, held as a stall skipped on from (`stalledPlace`),
   * until the error, which reloads it there (`refusedPlace`), the receiver's word that it went
   * on refused (`reloadHeld`), or the receiver playing on a later file for real (`playsThere`),
   * followed at once. Meanwhile each tick reads its status (`onProgress`), which says whether
   * it plays there, and a play, a seek or a pause (`pauseStalled`) acts on the held file.
   */
  private holdRunOn(short: { trackIndex: number; position: number }, index: number) {
    const now = this.now();
    this.stall = {
      trackIndex: short.trackIndex,
      at: now,
      skip: {
        position: short.position,
        at: now,
        first: now,
        stuck: true,
        ranOn: true,
        later: { index, at: now },
      },
    };
    this.armHold();
    this.place(this.onFile(short), false);
  }

  /** Load the stalled file the receiver went on from (`stall.skip`) again where it was held,
   * with a newly minted token (`reload`), playing by the play intent: the receiver was refused
   * it and is on a later file the book never reached. The hold stands until that queue is sent
   * (`sendQueueOnce` ends it): a seek or a pause meanwhile acts on the held file, the TV
   * remote's play or pause while the token is minted is the book's (`stalledReloadWord`), and the
   * stop of a reload that fails is the held file's (`stalledPlace`), never a move to the later
   * one. With no token to be had, the later file is stopped and the book waits where it was
   * held, the error shown when it was meant to play. Not while a load of ours is on its way (a
   * reload of it already), which goes out by the play intent. */
  private reloadHeld() {
    const at = this.heldPlace();
    if (!at || this.loadsInFlight > 0) return;
    this.clearHoldTimer();
    const playing = this.playOn();
    this.trail.flush(
      `held file refused f${at.trackIndex}@${at1(at.position)} intent ${this.playIntent}: reload ${playing ? 'playing' : 'paused'}`,
    );
    this.heldReload = this.reload(at, playing, playing ? 'playing' : 'loading', (wanted) => {
      void this.remote.stop().catch(() => undefined);
      this.erredQueue = this.queueSeq;
      this.update({ state: wanted ? 'error' : 'paused' });
    });
  }

  /** Time the end of the hold on a stalled file (`skippingStalled`), so a later file that never
   * plays there (stuck buffering, no error ever) still has the stalled file loaded again
   * (`holdLapsed`), with no status or tick from the receiver to tell. */
  private armHold() {
    this.clearHoldTimer();
    const skip = this.stall?.skip;
    if (!skip) return;
    // The hold owns the state now: a wait on a stuck receiver ends (`stuckLapsed`).
    this.clearStuck();
    const end = holdEnd(skip);
    this.holdTimerEnd = end;
    this.holdTimer = setTimeout(
      () => {
        this.holdTimer = null;
        this.holdTimerEnd = null;
        this.holdLapsed();
      },
      Math.max(0, end - this.now()) + 1,
    );
  }

  private clearHoldTimer() {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.holdTimerEnd = null;
  }

  /** The hold on a stalled file ran out (`armHold`): the receiver seen playing the later file
   * for real (`played`) is followed now, as its next tick would have it (`onProgress`), which a
   * receiver stuck there again never sends. Otherwise, unless its status says it plays there by
   * now (or, past the hold's limit, settled there: `holdExpiredBy`), it never got past the
   * refusal, and the stalled file is loaded again where it was held (`reloadHeld`, from
   * `stalledPlace`). Also run at once for a status sent while the timer is
   * overdue (`holdOverdue`), so a hold acts only on a status read after the app came back. */
  private holdLapsed() {
    const stall = this.stall;
    if (!stall?.skip || this.loadsInFlight > 0 || this.ending) return;
    if (this.skippingStalled()) {
      this.armHold();
      return;
    }
    // Seen playing there for real: the receiver's status is the book's place.
    if (stall.skip.played) {
      this.dropHold();
      void this.refresh();
      return;
    }
    // Its status says whether it plays the later file for real by now (`stalledPlace`; past the
    // hold's limit, one settled there is the place, `holdExpiredBy`). With none to be had, the
    // stalled file is loaded again, unless the hold is past its limit (the timer ran late, the
    // app frozen): the receiver may have done anything since, and nothing is loaded over it.
    void this.read(false).then((status) => {
      if (status || this.stall !== stall) return;
      if (this.holdExpired()) this.dropHold();
      else this.reloadHeld();
    });
  }

  /** Show the receiver's error on file `index` at `reported` (no reload for it: not due, or one
   * already shown): at the place this phone means (`refusedPlace`: the file it was refused, not a
   * later one it skipped on to), or where the one already shown is (the receiver says it again on
   * every read). The book is off the receiver: it waits paused, and the next play or seek loads it
   * again there (`stopped`). `named`: the status named a file of the book (`statusPlaces`). */
  private showError(index: number, reported: number, named: boolean) {
    const at = this.onFile(
      this.snapshot.state === 'error' ? this.snapshot : this.refusedPlace(index, reported),
      this.snapshot.duration,
    );
    this.stopped();
    this.trail.flush(`error shown f${at.trackIndex}@${at1(at.position)}`);
    this.erredQueue = this.queueSeq;
    if (named) this.statusPlaces++;
    this.place({ state: this.failedState(), ...at }, false);
  }

  /** How a failed load shows: `loading` while a book that never played here may still go back
   * to the phone (`checkUnplayable`), else `error` for the listener to retry. */
  private failedState(): 'loading' | 'error' {
    return !this.bookPlayed && this.unplayable ? 'loading' : 'error';
  }

  private checkUnplayable() {
    const queue = this.queueSeq;
    const load = this.loadSeq;
    if (this.bookPlayed || this.ending || !this.unplayable || this.checkingUnplayable === queue)
      return;
    this.checkingUnplayable = queue;
    void this.read(true).then((status) => {
      if (this.checkingUnplayable === queue) this.checkingUnplayable = null;
      if (
        this.ending ||
        this.bookPlayed ||
        this.loadSeq !== load ||
        this.queueSeq !== queue ||
        this.erredQueue !== queue
      )
        return;
      if (status !== undefined && !holdsMediaOf(status, this.loaded)) this.unplayable?.();
    });
  }

  /** The receiver plays file `index` with the token last minted for this book (its URL is the
   * loaded queue's for that file, which carry it) at the place this phone means (`intended`,
   * landed), a load of ours in flight or not: that token is a good one (`remintDue`). Not a
   * later file it went on to after being refused the meant one (from its cache, or a file it
   * can play): each new token would count as good there, and a file refused for another reason
   * would mint on every error. */
  private notePlayed(status: CastMediaStatus, loaded: Loaded, index: number) {
    const want = this.intended;
    // Not while that token is minted: the queue loaded is still the one it replaces.
    if (status.playerState !== 'playing' || this.minting || !status.contentId) return;
    if (!want?.landed || want.elsewhere || want.trackIndex !== index) return;
    const last = this.reminted.get(castBookKey(loaded.book));
    if (last && !last.played && castUrlIndex(status.contentId, loaded.urls) === index) {
      last.played = true;
    }
  }

  /** The SDK ticks on its own clock. Ask for a named receiver sample before publishing
   * progress, including during a hold when the next file may have started playing. */
  private onProgress() {
    if (
      this.ending ||
      !this.loaded ||
      this.foreignMedia ||
      this.polling ||
      this.holdingAsked() ||
      this.skippingRefused()
    )
      return;
    if (
      !this.playOn() &&
      !this.stall?.skip &&
      !this.foreignHeld &&
      this.snapshot.state !== 'playing'
    )
      return;
    this.foreignHeld = false;
    this.polling = true;
    void this.refresh().finally(() => {
      this.polling = false;
    });
  }

  /** Take a new place from the receiver. A jump nobody here asked for (or `told`: a file gone on to
   * after a refusal, a queue taken late) is reported as a remote move before the listeners take it, as the native engines do (fe#211: the store
   * ends the listening span where the receiver was before any save, cut or keep sees the
   * landed place); the snapshot (`getSnapshot`) already holds it, and the listeners take it
   * whatever the handler does. */
  private place(patch: Partial<PlaybackSnapshot>, trustworthy: boolean, told = false) {
    const next = { ...this.snapshot, ...patch };
    const at = this.now();
    let jumped = false;
    if (this.askedMove && at > this.askedMove.until) this.askedMove = null;
    if (trustworthy && !this.askedMove && this.loadsInFlight === 0) {
      jumped = isUnaskedJump(this.seen, {
        trackIndex: next.trackIndex,
        position: next.position,
        at,
      });
    } else if (this.askedMove && trustworthy && next.state === 'playing') {
      // The asked move has landed once the receiver plays again from it.
      this.askedMove = null;
    }
    this.snapshot = next;
    this.see();
    if ((!jumped && !told) || next.state === 'ended') {
      this.emit();
      return;
    }
    try {
      this.remoteMove?.(next.trackIndex, next.position);
    } finally {
      this.emit();
    }
  }

  private see() {
    this.seen = {
      trackIndex: this.snapshot.trackIndex,
      position: this.snapshot.position,
      at: this.now(),
      playing: this.snapshot.state === 'playing',
      rate: this.snapshot.rate || 1,
    };
  }

  private update(patch: Partial<PlaybackSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.emit();
  }

  private emit() {
    if (this.stuck && this.snapshot.state !== 'playing' && !this.keepsExpiredStuck())
      this.clearStuck();
    for (const l of this.listeners) l(this.snapshot);
  }
}

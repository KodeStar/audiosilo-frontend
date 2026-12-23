import { AppState, Platform } from 'react-native';

import { toast } from '@/components/ui/toast';
import i18n from '@/i18n';
import { bootstrapPlayback } from '@/lib/bootstrap';
import { sameConnection } from '@/lib/connection-id';
import { isOnLan, watchLanBack } from '@/lib/network';
import { initializePlayback, usePlayer } from '@/playback/store';
import { bookRefOf } from '@/playback/types';
import { onConnectionRemoved } from '@/stores/session';

import { castFilePath, castStreamOffset, receiverContentId, receiverSlot } from './cast-media';
import { castCovers, CastBlockedError, type PrepareCast, prepareCast } from './cast-prepare';
import {
  castRejoins,
  type CastSender,
  castSender,
  holdsOurCast,
  isNetworkEnd,
  REJOIN_MAX_SEARCHES,
  REJOIN_WAIT_MS,
  rejoinDue,
  type RejoinRecords,
} from './cast-rejoin';
import { CastPlaybackService } from './cast-service';
import { castTokens } from './cast-token';
import { castTrailLine } from './cast-trail';
import { useCast } from './cast-state';
import { castDriver } from './driver';
import { currentRouter, type RoutedPlaybackService, whenRouter } from './routed-service';
import {
  type CastDriver,
  type CastRemote,
  type CastSessionEvent,
  type ConnectedCast,
  READ_TIMEOUT_MS,
} from './types';

/** How long (ms) to wait before asking again whether this device can cast, after each check
 * that gave no answer (`startCastSync`); after the last, it is asked as the app comes to the
 * foreground only. */
export const SUPPORT_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

/** How long (ms) a session's `ending` waits for its `ended`: one that never follows is dropped
 * then, so it never names a later session's end as its own. */
export const ENDING_STALE_MS = 4 * READ_TIMEOUT_MS + 4_000;

/** How long (ms) the app waits at launch for the SDK's resume of its saved session to connect
 * (Android, `awaitResume`) before it leaves that session and rejoins the device itself. */
export const SDK_RESUME_WAIT_MS = 10_000;

/** How long (ms) a session left for the rejoin may take to report its end before the rejoin
 * looks anyway (`leaveForRejoin`): a resume that never connected may report none. */
const LEFT_END_WAIT_MS = 3_000;

/** Android keeps its own rejoin record (`cast-rejoin.ts`); iOS resumes its sessions itself, and
 * the web's sender joins its own. */
const defaultRejoins = (): RejoinRecords | null => (Platform.OS === 'android' ? castRejoins : null);

/** Tell the listener a book could not go to the receiver (it stays on this device). */
function explain(err: unknown, deviceName: string | null) {
  const t = i18n.t.bind(i18n);
  if (err instanceof CastBlockedError) {
    toast({
      title: t(err.reason === 'episode' ? 'cast.blocked.titleEpisode' : 'cast.blocked.title'),
      description: t(`cast.blocked.${err.reason}`),
    });
    return;
  }
  toast({
    title: deviceName
      ? t('cast.failed.titleDevice', { device: deviceName })
      : t('cast.failed.title'),
    description: t('cast.failed.description'),
  });
}

/** How a receiver's book was taken (`adoptReceiverBook`): `no answer` is a receiver that gave
 * no status however often it was asked (a session that never really connected), `not ours`
 * one holding nothing this install may take back, `not adopted` our book the store or the route
 * could not take. */
type Adoption = 'adopted' | 'no answer' | 'not ours' | 'not adopted';

/**
 * A session resumed with media this install sent playing while the app has no book loaded (it
 * was killed or relaunched mid-cast): take that book into the store the way the Android car
 * adoption does (`adoptLoaded`: no reload, the receiver's place and speed, its play state),
 * then give the cast route the queue the store built, so seeks and file jumps work and the
 * book can come back to the phone when the session ends. Another device's cast (`sender`) is
 * left to it. The receiver is asked again while it gives no answer and `wanted` holds
 * (`readJoined`).
 */
async function adoptReceiverBook(
  router: RoutedPlaybackService,
  cast: CastPlaybackService,
  remote: CastRemote,
  sender: string,
  wanted: () => boolean,
): Promise<Adoption> {
  const status = await readJoined(remote, wanted);
  if (status === undefined) return 'no answer';
  if (!status?.book || !holdsOurCast(status, { sender })) return 'not ours';
  const book = status.book;
  if (router.castRoute() !== cast) return 'not adopted';
  const contentId = receiverContentId(status);
  const currentFile = castFilePath(contentId);
  if (contentId && !currentFile) return 'not ours';
  const files = status.queueContentIds?.map(castFilePath);
  const slot = receiverSlot(status);
  const playing = status.playerState === 'playing' || status.playerState === 'buffering';
  const adopted = await usePlayer.getState().adoptLoaded({
    ...book,
    ...(currentFile ? { currentFile } : {}),
    // The receiver's order only with its current file: without it the list (often just the
    // items the receiver caches) would read as the engine's whole order (`adoptLoaded`).
    ...(currentFile && files?.length && files.every((file): file is string => file !== null)
      ? { files }
      : {}),
    trackIndex: status.customIndex ?? (slot >= 0 ? slot : 0),
    position:
      (Number.isFinite(status.position) ? status.position : 0) + castStreamOffset(contentId),
    rate: status.rate,
    playing,
  });
  const np = usePlayer.getState().nowPlaying;
  if (!adopted || !np || router.castRoute() !== cast) return 'not adopted';
  router.rememberLoad({
    tracks: np.queue.tracks,
    chapters: np.queue.chapterClips,
    book: bookRefOf(np),
  });
  // A queue the route could not rebuild (no cast token, the server out of reach) leaves the
  // receiver's book unknown to the route: not adopted (the session is left, whose reports the
  // router would otherwise hold back for good, `RoutedPlaybackService.adopting`).
  return cast.adoptQueue(np.queue.tracks, bookRefOf(np), status).then(
    () => 'adopted' as const,
    (err: unknown) => {
      console.warn('[cast] could not rebuild the receiver queue', err);
      return 'not adopted' as const;
    },
  );
}

/** The phone's own engine plays (not a cast, nor one on its way to the route). */
function phonePlaying(router: RoutedPlaybackService | null): boolean {
  return (
    !!router &&
    !router.isCasting() &&
    !router.beginningCast() &&
    router.getSnapshot().state === 'playing'
  );
}

/** `remote` with every load marked as this install's (`CastQueueLoad.sender`). */
function markedRemote(remote: CastRemote, sender: string): CastRemote {
  return { ...remote, load: (request) => remote.load({ ...request, sender }) };
}

/** How many times a receiver just joined is asked for its status before no answer counts as
 * nothing of ours (which leaves the session and drops the record), and how long (ms) apart: a
 * cold start's busy UI thread, or a media channel not open yet, answers none at first. */
const JOINED_READS = 4;
const JOINED_READ_GAP_MS = 750;

/** A status read of a receiver just joined, asked again (up to `reads` times) while it gives no
 * answer and the session is still `wanted`. */
async function readJoined(remote: CastRemote, wanted: () => boolean, reads = JOINED_READS) {
  for (let n = 1; ; n++) {
    const status = await remote.readStatus();
    if (status !== undefined || n >= reads || !wanted()) return status;
    await new Promise<void>((resolve) => setTimeout(resolve, JOINED_READ_GAP_MS));
  }
}

/**
 * Start following Cast sessions for the app's lifetime (the root layout calls it once; the
 * returned function stops it, for tests). Framework-free: the driver's session events switch
 * the store's playback route (`RoutedPlaybackService`) to the receiver and back, and keep
 * `useCast` current. On the web nothing is loaded until the Cast button asks
 * (`ensureCastReady`). On Android it also joins a session again that the SDK lost while the TV
 * played on (`cast-rejoin.ts`): at launch, and once the Wi-Fi is back after a drop.
 */
export function startCastSync(
  deps: {
    driver?: CastDriver;
    prepare?: PrepareCast;
    /** The rejoin record (null: no rejoin, iOS and the web). */
    rejoin?: RejoinRecords | null;
    /** Calls back each time the device is on its local network again (`watchLanBack`). */
    watchLan?: (fn: () => void) => () => void;
    /** Whether the device is on its local network now (`isOnLan`). */
    lanNow?: () => Promise<boolean>;
    now?: () => number;
    /** This install's mark on what it casts. */
    sender?: CastSender;
  } = {},
): () => void {
  const driver = deps.driver ?? castDriver;
  const prepare = deps.prepare ?? prepareCast;
  const senders = deps.sender ?? castSender;
  const records = deps.rejoin !== undefined ? deps.rejoin : defaultRejoins();
  const now = deps.now ?? Date.now;
  const lanNow = deps.lanNow ?? isOnLan;
  let stopped = false;
  /** A connect still awaiting the stores gives way when a session replaces it or ends. */
  let generation = 0;
  // The driver's live session, including one still waiting to become the route.
  let session = currentRouter()?.castSession() ?? null;
  /** The receiver being read for hand-back, kept until the driver reports its end (or
   * `ENDING_STALE_MS` passed with no end, or the next session starts once the read is done). */
  let ending: {
    generation: number;
    session: CastPlaybackService | null;
    read: Promise<void>;
    readDone: boolean;
  } | null = null;
  /** The session of an `ending` dropped with no `ended` yet (stale, or at the next `starting`):
   * an `ended` that still comes late hands it back (`router.endCast` ignores it once another
   * session has the route), or the route would stay on a receiver that is gone. */
  let endingDropped: CastPlaybackService | null = null;
  /** That read until it settles: a session that begins waits for it (fe#458), so the place of
   * the receiver it leaves is the store's before the new one takes the route. */
  let finalRead: Promise<void> | null = null;
  /** A rejoin under way: looking for its device, then its session asked for (`asked`), whose
   * `started` is adopted. */
  let rejoining: { deviceId: string; asked: boolean } | null = null;
  /** `begin` ran: a rejoin may be tried. */
  let begun = false;
  /** A rejoin's look put off while the app was in the background (why it was tried): looked
   * once the app is in the foreground again. */
  let deferredRejoin: string | null = null;
  /** The app waits for the SDK's session at launch to connect (`awaitResume`). */
  let resuming = false;
  /** A session was left so the rejoin can join its device again (`leaveForRejoin`): its end
   * keeps the record, and the rejoin looks once it came, or when this timer fires first. */
  let leftTimer: ReturnType<typeof setTimeout> | undefined;
  /** That left session's end has not come yet: one that comes after `LEFT_END_WAIT_MS` (the
   * SDK can end it only when the rejoin selects the device) still keeps the record. */
  let leftUnended = false;
  /** The timers of the latest `ending` (`ENDING_STALE_MS`) and rejoin asked for. */
  let endingTimer: ReturnType<typeof setTimeout> | undefined;
  let rejoinTimer: ReturnType<typeof setTimeout> | undefined;
  const cleanups: (() => void)[] = [
    () => {
      clearTimeout(endingTimer);
      clearTimeout(rejoinTimer);
      clearTimeout(leftTimer);
    },
  ];

  /** The session took the route: the record a rejoin needs (the person of the book held then). */
  const remember = (deviceId: string | undefined) => {
    if (!records) return;
    if (!deviceId) {
      // Its device id never read (the read timed out): no record, and none of an earlier
      // session's stands in for this one (its drop would arm a rejoin of that other device).
      void records.clear();
      return;
    }
    const np = usePlayer.getState().nowPlaying;
    void records.write({
      deviceId,
      at: now(),
      ...(np ? { connectionId: np.connectionId } : {}),
    });
  };

  /** Leave a session the app does not take: the receiver is never stopped (not ours to stop),
   * and the app says no cast at once (its `ended` hands the route back). The record goes,
   * unless `keepRecord` (`leaveForRejoin`). */
  const leave = (keepRecord = false) => {
    if (!keepRecord) void records?.clear();
    generation++;
    useCast.setState({ status: 'off', deviceName: null });
    void driver.endSession(false);
  };

  /** Leave a session the app's rejoin joined and does not take. */
  const leaveRejoin = (why: string) => {
    castTrailLine(`rejoin: ${why}`);
    leave();
  };

  /** Leave a session the SDK says it holds but never connected (fe#593), keeping the record:
   * once its end came (or `LEFT_END_WAIT_MS` passed with none), the app's rejoin looks for the
   * device (`rejoinAfterLeft`), the launch's look. Ending it also drops the SDK's saved session,
   * which every later launch would try to resume again. */
  const leaveForRejoin = (line: string) => {
    castTrailLine(line);
    clearTimeout(leftTimer);
    leftTimer = setTimeout(rejoinAfterLeft, LEFT_END_WAIT_MS);
    leftUnended = true;
    leave(true);
  };

  /** No rejoin after a left session is due any more (or it looks now). */
  const cancelLeft = () => {
    clearTimeout(leftTimer);
    leftTimer = undefined;
  };

  /** The session `leaveForRejoin` left has ended (or no end came): the rejoin looks now. */
  const rejoinAfterLeft = () => {
    cancelLeft();
    void tryRejoin('launch');
  };

  /** `rejoined`: a session the app's rejoin asked for (`tryRejoin`), taken as a resumed one
   * once the receiver holds our book. */
  const connect = async (
    gen: number,
    kind: 'started' | 'resumed' | 'rejoined',
    { remote: sdkRemote, deviceName, deviceId }: ConnectedCast,
  ) => {
    // The receiver a session that is ending leaves is read first (its final read).
    if (finalRead) await finalRead;
    if (gen !== generation || stopped) return;
    await bootstrapPlayback(); // the session's books need the stores hydrated
    if (gen !== generation || stopped) return;
    // What this session loads carries this install's mark (a rejoin checks it).
    const sender = await senders.ready();
    if (gen !== generation || stopped) return;
    const remote = markedRemote(sdkRemote, sender);
    /** The device a rejoin joined (its record's), when the session's own id was not read. */
    let joinedDevice: string | undefined;
    if (kind === 'rejoined') {
      // Joined again by the app: only media this install sent, still playing or paused there,
      // is taken back. Anything else (the TV stopped meanwhile, another app's media, a cast the
      // same person started from another of their devices) is left as it is, the receiver
      // never stopped: not ours to stop, and nothing said.
      // A record that names no person never had a book of this phone's on the receiver
      // (`RejoinRecords.named`): whatever plays there is another sender's.
      const record = (await records?.read()) ?? null;
      const status = await readJoined(remote, () => gen === generation && !stopped);
      if (gen !== generation || stopped) return;
      if (
        !record?.connectionId ||
        !holdsOurCast(status, { sender, connectionId: record.connectionId }) ||
        phonePlaying(currentRouter())
      ) {
        leaveRejoin(`nothing of ours on the receiver (${status?.playerState ?? 'none'})`);
        return;
      }
      joinedDevice = record.deviceId;
      castTrailLine(`rejoin: joined, the receiver ${status?.playerState}`);
      useCast.setState({ status: 'connected', deviceName: deviceName ?? null });
    }
    if (kind !== 'started' && !currentRouter()) await initializePlayback();
    if (gen !== generation || stopped) return;
    cleanups.push(
      // The store creates its engine (and with it the router) on the first play: a session
      // that connects before that becomes the route then.
      whenRouter((router) => {
        if (gen !== generation || stopped) return;
        // The app back from the background (iOS suspends the sender there): the same
        // session, already the route. Read where the receiver got to.
        const existing = router.castRoute();
        if (existing && existing === session && kind === 'resumed') {
          void existing.refresh();
          return;
        }
        // The phone began playing since the receiver was read (a launch's engine the router
        // only now reports, a play meanwhile): taking the route would unload it (`adopt`).
        if (kind === 'rejoined' && phonePlaying(router)) {
          leaveRejoin('the phone plays, session left');
          return;
        }
        const cast = new CastPlaybackService(remote, prepare);
        session = cast;
        router.onCastFailed = (err) => {
          explain(err, useCast.getState().deviceName);
          void driver.endSession(true);
        };
        const hadBook = usePlayer.getState().nowPlaying !== null;
        // A rejoin takes the receiver's book as it plays (`adopt`): the book the phone took
        // back at the drop would reload it at that older place.
        void router
          .beginCast(cast, kind === 'rejoined' ? { adopt: true } : undefined)
          .then(async () => {
            // Not a session that never took the route (it ended, or another replaced it, while
            // it waited for the phone's load): its book is not the store's to adopt.
            if (router.castRoute() !== cast) {
              // A rejoin that gave way to a book the phone was loading (`beginCast`'s `adopt`),
              // still this session's: left, the listener's play here standing.
              if (kind === 'rejoined' && session === cast) {
                leaveRejoin('the phone loads a book, session left');
              }
              return;
            }
            if (kind === 'started' || (kind === 'resumed' && hadBook)) {
              remember(deviceId);
              return;
            }
            const adoption = await adoptReceiverBook(
              router,
              cast,
              remote,
              sender,
              // The same session opened again (the SDK's late `resumed`) keeps the route: its
              // book is still this read's to take.
              () => !stopped && router.castRoute() === cast,
            );
            if (router.castRoute() !== cast || stopped) return;
            if (adoption !== 'adopted') {
              // A book the phone sent to the receiver since (a play here while it was adopted):
              // the listener's cast now, kept as one, never left playing out of reach.
              if (cast.loadedBook()) {
                remember(deviceId ?? joinedDevice);
                return;
              }
              if (kind === 'resumed' && adoption === 'no answer') {
                // A session the SDK resumed whose receiver never answers is one it did not
                // really connect (fe#593): left, and the device joined again by the app. iOS
                // keeps it (no rejoin there to join it again: its own resume may still answer).
                if (records) leaveForRejoin('resume: the receiver gave no status, session left');
                return;
              }
              const what = kind === 'rejoined' ? 'rejoin' : 'resume';
              // Nothing of ours there (another device's cast, another app's media, nothing), or a
              // book that could not be taken (another person's, gone from the server): left
              // playing there, the session left, so the app never says "Casting" with no book.
              castTrailLine(
                `${what}: the receiver book was not adopted (${adoption}), session left`,
              );
              leave();
              return;
            }
            // After the adoption: the record names the person of the book adopted.
            remember(deviceId ?? joinedDevice);
          });
      }),
    );
  };

  /** Join the recorded session again, when it is due and nothing plays here (`cast-rejoin.ts`):
   * at a launch and when the Wi-Fi is back, `REJOIN_MAX_SEARCHES` looks for the device in all. */
  const tryRejoin = async (why: string) => {
    if (!records || !driver.rejoin || !begun || stopped || rejoining) return;
    const record = await records.read();
    if (!record || rejoining || stopped) return;
    if (!rejoinDue(record, now())) {
      castTrailLine(`rejoin (${why}): record too old, dropped`);
      void records.clear();
      return;
    }
    if ((record.searches ?? 0) >= REJOIN_MAX_SEARCHES) {
      castTrailLine(`rejoin (${why}): looked ${REJOIN_MAX_SEARCHES} times, dropped`);
      void records.clear();
      return;
    }
    if (useCast.getState().status !== 'off' || phonePlaying(currentRouter())) return;
    if (!record.connectionId) {
      // No book of this phone's was ever on that receiver: nothing there to take back
      // (`connect`), and a session asked would launch the receiver app for nothing.
      castTrailLine(`rejoin (${why}): no book was cast, dropped`);
      void records.clear();
      return;
    }
    // In the background the media router lists no device (discovery runs only while the app
    // is in the foreground: `startDiscovery`): the look waits for the app's return instead of
    // being spent on a search that cannot find the TV.
    if (AppState.currentState === 'background') {
      castTrailLine(`rejoin (${why}): put off until the app is in the foreground`);
      deferredRejoin = why;
      return;
    }
    deferredRejoin = null;
    const attempt = { deviceId: record.deviceId, asked: false };
    rejoining = attempt;
    const searches = await records.searched(record);
    if (rejoining !== attempt) return;
    if (searches === null || stopped) {
      // The record was written or cleared meanwhile (a session took the route, a play here).
      rejoining = null;
      return;
    }
    castTrailLine(`rejoin (${why}): looking for the device (${searches}/${REJOIN_MAX_SEARCHES})`);
    const asked = await driver
      .rejoin(
        record.deviceId,
        REJOIN_WAIT_MS,
        () =>
          rejoining !== attempt ||
          stopped ||
          useCast.getState().status !== 'off' ||
          phonePlaying(currentRouter()),
      )
      .catch(() => false);
    if (rejoining !== attempt) {
      // Called off while its session was being asked (a removed person, a failed start): the
      // route was selected all the same, so its start still comes. Taken as the rejoin's, it
      // finds no record and is left (`connect`), never a cast the listener asked for (a
      // handover of the phone's older place over the TV's). Not once another session came.
      if (!asked || rejoining !== null || stopped || useCast.getState().status !== 'off') return;
      rejoining = attempt;
    }
    if (!asked) {
      rejoining = null;
      if (searches >= REJOIN_MAX_SEARCHES) {
        castTrailLine(`rejoin (${why}): not joined, dropped after ${searches} looks`);
        void records.clear();
      } else castTrailLine(`rejoin (${why}): not joined`);
      return;
    }
    attempt.asked = true;
    // A start that never reports (neither `started` nor `startFailed`) frees the next try. One
    // under way (its `starting` came) is still the rejoin's: its late `started` is never taken
    // for a cast the listener asked for, nor its failure told to them.
    const free = () => {
      if (rejoining !== attempt) return;
      if (useCast.getState().status === 'connecting') {
        rejoinTimer = setTimeout(free, REJOIN_WAIT_MS);
        return;
      }
      rejoining = null;
    };
    clearTimeout(rejoinTimer);
    rejoinTimer = setTimeout(free, REJOIN_WAIT_MS);
  };

  /** A removed connection's session is never joined again: its record goes, and a rejoin still
   * looking for the device is called off (one already asked finds no record: `connect`). */
  const forgetPerson = async (rec: RejoinRecords, id: string) => {
    const record = await rec.read();
    if (!record?.connectionId || !sameConnection(record.connectionId, id)) return;
    if (rejoining && !rejoining.asked) rejoining = null;
    await rec.clear();
  };

  /** A session took over: the new generation, said connected (a rejoin once the receiver
   * holds our book, `connect`). */
  const open = (kind: 'started' | 'resumed' | 'rejoined', cast: ConnectedCast) => {
    const gen = ++generation;
    // A session the listener started replaces the one recorded: until it takes the route
    // (`remember`) no earlier session's record stands for it (its network end would arm a
    // rejoin of that earlier session's device).
    if (kind === 'started') void records?.clear();
    useCast.setState(
      kind === 'rejoined'
        ? // Not `off` while it is read (a resume comes with no `starting`): no rejoin over it.
          { status: 'connecting' }
        : { status: 'connected', deviceName: cast.deviceName ?? null },
    );
    void connect(gen, kind, cast);
  };

  const onEvent = (event: CastSessionEvent) => {
    if (stopped) return;
    switch (event.type) {
      case 'starting':
        // A session the listener starts (the Cast dialog): the launch's wait for the SDK's
        // resume, and a rejoin after a session left, give way to it.
        resuming = false;
        cancelLeft();
        // An `ending` whose read is done and whose `ended` never came is no session's now.
        if (ending?.readDone) {
          endingDropped = ending.session;
          ending = null;
        }
        useCast.setState({ status: 'connecting' });
        break;
      case 'started':
      case 'resumed': {
        // The rejoin's own start, or the SDK's own resume of that device while the rejoin
        // looks for it (`CastDriver.rejoin`): taken back as a rejoin either way, never by a
        // handover of the book the phone holds (an older place than the TV's).
        const rejoined =
          !!rejoining &&
          (event.type === 'resumed' || rejoining.asked) &&
          (!event.deviceId || event.deviceId === rejoining.deviceId);
        rejoining = null;
        // A session that opens (the rejoin's, or the SDK's own resume of that device): the left
        // one's end came, or never will, so a later end is this session's own.
        leftUnended = false;
        const waited = resuming;
        resuming = false;
        // The listener played on the phone while the app waited for the SDK's resume: their
        // play stands, never handed over the receiver's book (`beginCast`), the session left.
        if (waited && phonePlaying(currentRouter())) {
          castTrailLine('launch: the phone plays, the resumed session left');
          leave();
          break;
        }
        open(rejoined ? 'rejoined' : event.type, event);
        break;
      }
      case 'startFailed':
        resuming = false;
        generation++;
        useCast.setState({ status: 'off', deviceName: null });
        void records?.clear();
        if (rejoining?.asked) {
          // The app's own rejoin: nobody asked to cast, so nothing is said.
          castTrailLine(`rejoin: start failed (${event.error ?? 'no error'})`);
          rejoining = null;
          break;
        }
        // A rejoin still looking for its device has no record to join now: called off, so it
        // never starts a session on that device after this.
        rejoining = null;
        toast({ title: i18n.t('cast.failed.connect') });
        break;
      case 'suspended':
        // iOS stops the sender in the background: save where the receiver is now.
        currentRouter()?.checkpoint();
        break;
      case 'ending': {
        // A last read of the receiver's place while the session can still answer. The
        // session is the driver's no longer: a resume after this is a new one.
        // `final`: never mints a token nor loads a queue for the receiver it is leaving.
        const read = (currentRouter()?.castRoute()?.refresh({ final: true }) ?? Promise.resolve())
          .then(() => undefined)
          .catch(() => undefined);
        const record = { generation, session, read, readDone: false };
        ending = record;
        finalRead = read;
        void read.then(() => {
          record.readDone = true;
          if (finalRead === read) finalRead = null;
        });
        clearTimeout(endingTimer);
        endingTimer = setTimeout(() => {
          if (ending !== record) return;
          endingDropped = record.session;
          ending = null;
        }, ENDING_STALE_MS);
        session = null;
        break;
      }
      case 'ended': {
        const router = currentRouter();
        // The end of a session left for the rejoin (also one that comes after the rejoin began
        // to look), or of the SDK's resume at launch that never connected: the record stays,
        // and the rejoin looks next (`rejoinAfterLeft`). An end the resume gave with an error
        // that is no network end (Google Home's Stop casting, code 2055) is for good.
        const lookNext = leftTimer !== undefined;
        const left =
          lookNext || leftUnended || (resuming && (!event.error || isNetworkEnd(event.error)));
        const rejoinNext = lookNext || (resuming && left);
        resuming = false;
        leftUnended = false;
        const own = !ending || ending.generation === generation;
        // A connect that was still awaiting the router at `ending` took the route since: no
        // later session has begun (same generation), so that one is the session ending.
        const ended = ending?.session ?? (own ? (session ?? endingDropped) : null);
        endingDropped = null;
        const read = ending?.read ?? Promise.resolve();
        if (own) {
          generation++;
          session = null;
          useCast.setState({ status: 'off', deviceName: null });
        }
        ending = null;
        if (router && ended) void read.then(() => router.endCast(ended));
        if (own && records) {
          // The network ended it (Android ends a session the Wi-Fi drop took): joined again
          // once the Wi-Fi is back. A session left for the rejoin keeps its record too (its
          // rejoin looks next, below). Any other end is for good.
          castTrailLine(`session ended${event.error ? ` (${event.error})` : ''}`);
          if (left) {
            // The record kept.
          } else if (isNetworkEnd(event.error)) {
            // The Wi-Fi can be back already (the SDK ends the session once its own reconnect
            // failed): no return of it is left to wait for, so the rejoin is tried now.
            void records.dropped(now()).then(async () => {
              if (await lanNow()) void tryRejoin('network end');
            });
          } else void records.clear();
        }
        // A left session's end that came after the rejoin began to look: that look is the one.
        if (rejoinNext) rejoinAfterLeft();
        break;
      }
    }
  };

  const begin = async () => {
    cleanups.push(driver.subscribe(onEvent));
    // The web loads its sender only when the Cast button needs it; native is ready now, and
    // a session may already be running (the app was relaunched while the TV played on).
    if (Platform.OS === 'web') return;
    if (!(await driver.init())) return;
    const running = await driver.current().catch(() => null);
    if (stopped) return;
    begun = true;
    // Which way a relaunch mid-cast went (fe#593): the SDK's own session, or the app's rejoin.
    if (records) castTrailLine(`launch: ${running ? 'the SDK has a session' : 'no session'}`);
    if (running && records) void awaitResume(running);
    else if (running) open('resumed', running);
    else void tryRejoin('launch');
  };

  /**
   * Android: the session the SDK holds at launch may still be resuming, and its resume can stall
   * for good (fe#593: "resuming session", never connected, no failure reported:
   * react-native-google-cast 4.9.1 drops `onSessionResumeFailed`). It counts as running once its
   * receiver answers a status read, or the SDK reports it `resumed`; with neither within
   * `SDK_RESUME_WAIT_MS` it is left, and the app's rejoin looks for the device (the launch's
   * look). Said connecting meanwhile, never "Casting" with no book.
   */
  const awaitResume = async (running: ConnectedCast) => {
    resuming = true;
    useCast.setState({ status: 'connecting', deviceName: running.deviceName ?? null });
    const until = Date.now() + SDK_RESUME_WAIT_MS;
    // An event about the session (`resumed`, an end, a new start) takes over from the wait.
    const waiting = () => resuming && !stopped;
    const status = await readJoined(
      running.remote,
      () => waiting() && Date.now() < until,
      Infinity,
    );
    if (!waiting()) return;
    resuming = false;
    // A play on the phone during the wait stands: the session is left, never handed the
    // phone's book over the receiver's (`beginCast`), and its record went with the play.
    if (phonePlaying(currentRouter())) {
      castTrailLine('launch: the phone plays, the resumed session left');
      leave();
    } else if (status !== undefined) open('resumed', running);
    else leaveForRejoin(`launch: the SDK resume did not connect in ${SDK_RESUME_WAIT_MS} ms, left`);
  };

  // Whether this device can cast, asked until it is known: a check with no answer in time (Play
  // services answer on Android's UI thread, which a cold start can keep busy) is asked again,
  // `SUPPORT_RETRY_MS` apart, then whenever the app comes to the foreground, never taken as a
  // "no" that would hide the Cast button until a restart. Only a real answer settles it (a
  // driver that throws: no).
  let support: 'unknown' | 'asking' | 'known' = 'unknown';
  let retries = 0;
  let retry: ReturnType<typeof setTimeout> | null = null;
  const askSupport = async () => {
    if (stopped || support !== 'unknown') return;
    support = 'asking';
    if (retry) clearTimeout(retry);
    retry = null;
    const supported = await driver.supported().catch(() => false);
    if (stopped) return;
    if (supported === null) {
      support = 'unknown';
      const wait = SUPPORT_RETRY_MS[retries++];
      castTrailLine(`support not known, asked again ${wait ? `in ${wait} ms` : 'on foreground'}`);
      if (wait) retry = setTimeout(() => void askSupport(), wait);
      return;
    }
    support = 'known';
    // The answer to a check that went unanswered first, or an Android device's "can't cast" (the
    // reason its Cast button is hidden): a launch that can cast and was told in time writes
    // nothing.
    if (retries > 0 || (!supported && Platform.OS === 'android')) {
      castTrailLine(`support ${supported}`);
    }
    useCast.setState({ supported });
    if (supported) await begin();
  };
  void askSupport();
  cleanups.push(() => {
    if (retry) clearTimeout(retry);
  });

  // iOS suspends the app (and with it the sender) soon after it leaves the foreground: the
  // receiver's place is saved as it goes.
  const appState = AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      void askSupport();
      // A rejoin put off while in the background looks now (never a mere return: `tryRejoin`).
      const why = deferredRejoin;
      deferredRejoin = null;
      if (why) void tryRejoin(`${why}, in the foreground`);
    }
    if (state === 'background' && useCast.getState().status === 'connected') {
      currentRouter()?.checkpoint();
    }
  });
  cleanups.push(() => appState.remove());
  cleanups.push(
    onConnectionRemoved((id) => {
      castTokens.clear(id);
      castCovers.clear(id);
      if (records) void forgetPerson(records, id);
    }),
  );
  if (records) {
    // A session the Wi-Fi drop ended is joined again once the Wi-Fi is back.
    cleanups.push((deps.watchLan ?? watchLanBack)(() => void tryRejoin('wifi back')));
    // A play on the phone since the hand-back (or at a launch, before any rejoin): the TV's
    // session is the listener's to cast again, never joined behind their back.
    cleanups.push(
      whenRouter((router) => {
        cleanups.push(
          router.subscribe(() => {
            if (phonePlaying(router)) {
              void records.clear();
              return;
            }
            // The book on the receiver names the record's person (a session that took the
            // route with nothing loaded, another book since): a rejoin takes back only theirs.
            const book = router.isCasting() ? router.reportedBook() : null;
            if (book) void records.named(book.connectionId);
          }),
        );
      }),
    );
  }

  return () => {
    stopped = true;
    for (const c of cleanups) c();
  };
}

/** Stop casting (from the app's own UI): the session ends and the book comes back here. */
export async function stopCasting(
  driver: CastDriver = castDriver,
  records: RejoinRecords | null = defaultRejoins(),
): Promise<void> {
  await records?.clear();
  return driver.endSession(true);
}

/**
 * End a cast for the car (CarPlay / Android Auto asked to play while a book was on a Cast
 * receiver): the car is where the listener is, so the book plays there. The receiver's
 * latest place is read, the book comes back to this device paused there (the store saves
 * it), and only then is the session ended and the receiver stopped, so the car's play that
 * follows starts on this device and never on the TV. Resolves whether a cast was ended.
 */
export async function endCastForCar(
  driver: CastDriver = castDriver,
  records: RejoinRecords | null = defaultRejoins(),
): Promise<boolean> {
  const router = currentRouter();
  // A session still waiting to take the route (`beginningCast`) would take the car's play to
  // the TV once the phone's load landed: it is ended too.
  if (!router || (!router.isCasting() && !router.beginningCast())) return false;
  // The session read now is the one handed back: one that replaced it meanwhile is not.
  const cast = router.castSession();
  void records?.clear();
  await router.castRoute()?.refresh({ final: true });
  if (cast) await router.endCast(cast);
  await driver.endSession(true).catch(() => undefined);
  return true;
}

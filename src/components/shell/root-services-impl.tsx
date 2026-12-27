import { useEffect } from 'react';

import { startAddressRouting } from '@/api/address-runner';
import { startCarSync } from '@/car/car-controller';
import { startCastSync } from '@/cast/cast-session';
import { LibrivoxFetchWatcher } from '@/components/librivox/fetch-watcher';
import { BookEndedRoute, startBookEndWatch } from '@/components/player/book-ended-listener';
import { CompanionRevealListener } from '@/components/player/companion/reveal-listener';
import { ShakeToExtendListener } from '@/components/player/shake-to-extend-listener';
import { startKeepAhead } from '@/downloads/keep-ahead-controller';
import { startLatestEpisodes } from '@/downloads/latest-episodes-controller';
import { startChapterRefresh, startItemRefresh } from '@/downloads/store';
import { startBookmarkSync } from '@/playback/annotation-outbox';
import { startAutoSleep } from '@/playback/auto-sleep-controller';
import { startDriftWatch } from '@/playback/drift-controller';
import { startJumpUndo } from '@/playback/jump-undo';
import { startListeningSync } from '@/playback/listening-sync';
import { startOtherTabNotice } from '@/playback/other-tab-notice';
import { startPartialDownloadNotice } from '@/playback/partial-download-notice';
import { startPlaceReconcile } from '@/playback/place-reconcile';
import { startQueueReplays } from '@/playback/queue-replays';
import { startRemovedInOtherTab } from '@/playback/removed-in-other-tab';
import { startFinishChangesElsewhere } from '@/playback/finish-changes-elsewhere';
import { followDownloadSettings } from '@/stores/settings';
import { startWidgetSync } from '@/widgets/widget-sync';

/**
 * The app's lifetime services, started by the root layout (`useRootServices`; the web's
 * `RootServices`) and stopped in the same order: framework-free controllers (subscriptions,
 * no rendering), so they are started rather than mounted as components that render null. Each runs whether or not
 * the player is open, on every screen. Returns the stop.
 */
export function startRootServices({ late = false }: { late?: boolean } = {}): () => void {
  const stops = [
    // The end-of-book flow when a book reaches its natural end: marked finished, off Up
    // next, the next book or the end credits; see the module (the car's stack starts it too).
    startBookEndWatch(),
    // The nightly auto sleep timer: it must arm for a book started from the mini player,
    // the library, or a lock-screen play.
    startAutoSleep(),
    // "Fell asleep": the bookmark and the "You drifted off" prompt after a sleep timer
    // stopped a book nobody was awake for.
    startDriftWatch({ late }),
    // Web tabs share their downloads, so they follow each other's download settings.
    followDownloadSettings(),
    // "Keep the next books ready" (downloads the books after the loaded one when the
    // listener opted in); see the controller.
    startKeepAhead(),
    // "Keep the latest episodes" (the newest episodes of the followed shows on this device,
    // when the listener opted in); see the controller.
    startLatestEpisodes(),
    // A downloaded book takes the server's changed chapters (a rescan, community chapters)
    // whenever they arrive online, while its audio files are unchanged; see the store.
    startChapterRefresh(),
    // A downloaded book follows the server's `/item` answers: its read-along map fetched
    // again once it is made again, dropped once the server has none ready, and the
    // community work it is matched to (fe#290); see the store.
    startItemRefresh(),
    // Undo jump: remembers where the listener was after any jump of more than a minute
    // (scrub, chapter tap, lock-screen seek...) for the "Back to 17:26:50" chip. Watches the
    // player's snapshots, so it must run whatever is on screen; see the module.
    startJumpUndo(),
    // A loaded book picked up again (the app back in front, its server back, a play after
    // a long pause) first asks its server whether another device moved its place on, and
    // follows it with an Undo; see the module.
    startPlaceReconcile(),
    // Sync v2 (`listening_sync`): sends the listening outbox at launch, on reconnect and in
    // the foreground, and cuts the playing span when the app leaves; see the module.
    startListeningSync(),
    // Bookmarks made while their server couldn't take them wait on the device and are sent
    // at launch, on reconnect, in the foreground and when the browser is back online.
    startBookmarkSync(),
    // The stored offline queues (progress saves, the reader's places) are replayed when the
    // app is picked up again, so a replay that died with its tab is not left waiting for
    // the next save; see the module.
    startQueueReplays(),
    // Web tabs follow the shared place and tell the listener when another tab took over.
    startOtherTabNotice(),
    // Web: when another tab delivers or undoes a finish, read this tab's lists again.
    startFinishChangesElsewhere(),
    // Web: a connection another tab removed stops playing here too, before this tab purges
    // what it holds of it (and a stale identity a sign-in retires, anywhere); see the module.
    startRemovedInOtherTab(),
    // "The rest of this book isn't downloaded", when the player paused at the end of a
    // download that lacks the rest of its book (D3, fe#185); see the module.
    startPartialDownloadNotice(),
    // Home and away addresses: picks the address each server is reached at (native only)
    // and keeps the playing book on it; see the module.
    startAddressRouting(),
    // iOS: the Continue listening widget and the sleep timer Live Activity follow the
    // player and the sleep timer (a no-op elsewhere); see the module.
    startWidgetSync(),
  ];
  // CarPlay and Android Auto: keeps the car's lists (the car snapshot) current, plays what
  // the car asks for, saves the car's bookmarks and adopts a book the car started. Native
  // only (a no-op on the web and on a binary without the car functions); it waits for the
  // launch steps itself. Never stopped (like the car's headless task): the JS runtime
  // outlives the root layout on Android (the activity is destroyed, the store and its book
  // live on), and while it runs the car's requests must reach it, never start a book
  // natively under the store's.
  startCarSync();
  // Chromecast: follows Cast sessions and switches the player's route to the receiver and
  // back (the cast is a playback route, not a second player). A no-op where this device or
  // binary can't cast. See `src/cast/cast-session.ts`.
  stops.push(startCastSync());
  return () => {
    for (const stop of stops) stop();
  };
}

/**
 * The root's listeners, which render nothing: the route the end-of-book flow opens the
 * credits from (root-level so it covers every layout); "New in Who's who" wherever the
 * listener is when the playing book crosses into a chapter that introduces someone; and a
 * shake that keeps the listener going while the phone is locked and no player screen is
 * mounted; and the LibriVox fetches Find on LibriVox follows, whose end reads the Library
 * again after the page is gone (`LibrivoxFetchWatcher`).
 */
export function RootListeners() {
  return (
    <>
      <BookEndedRoute />
      <CompanionRevealListener />
      <ShakeToExtendListener />
      <LibrivoxFetchWatcher />
    </>
  );
}

/**
 * The services and the listeners in one component, for the web: `root-services.web.tsx`
 * mounts it once the first screen has painted, and the services stop when it goes.
 */
export function RootServices() {
  useEffect(() => startRootServices({ late: true }), []);
  return <RootListeners />;
}

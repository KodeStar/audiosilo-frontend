import { router, usePathname, useRouter } from 'expo-router';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { resolveClient } from '@/api/connection-clients';
import type { BookRef } from '@/api/types';
import { finishedHref } from '@/lib/paths';
import { sharedStart } from '@/lib/shared-start';
import { whenActive } from '@/lib/when-active';
import { useEpisodeFetch } from '@/playback/episode-fetch';
import { noPress } from '@/playback/latest-press';
import { useSleepTimer } from '@/playback/sleep-timer';
import {
  type FinishedBook,
  type NowPlaying,
  pausedSincePlay,
  selectBookKey,
  selectIsEnded,
  usePlayer,
} from '@/playback/store';
import { resolveUpNext } from '@/playback/up-next-resolver';
import { upNextSources } from '@/playback/up-next-sources';
import { useSettings } from '@/stores/settings';

import { advanceTo, useAutoPlayHold } from './end-of-book';
import { dropFromQueue } from './queue-drop';
import { startsSettled, startUnderWay } from './start-book';

/** The route on screen, as `BookEndedRoute` last saw it; null while no root layout is
 * mounted (a car-only session: Android's headless task, a CarPlay-first launch). */
let route: string | null = null;
/** The root layout's router (`useRouter()`), while `BookEndedRoute` is mounted: the credits a
 * car-only session left waiting open as the root layout mounts, and a navigation at mount
 * takes the hook's router (CONVENTIONS.md, "Navigation at mount"). */
let rootRouter: ReturnType<typeof useRouter> | null = null;
/** Calls waiting for a route (`whenRouted`). */
const routeWaiters = new Set<() => void>();
/** The book whose end credits wait for the app to come back (or a root layout to mount, or a
 * start on its way to end):
 * the last book to end while away, so several ends (a car session playing one book after
 * another) open one credits screen, the latest, not one stacked over another (fe#354). */
let waitingCredits: FinishedBook | null = null;

/** `fn` once a root layout reports its route: at once when one is mounted. The credits can
 * only open over a navigator that is there. */
function whenRouted(fn: () => void): void {
  if (route !== null) fn();
  else routeWaiters.add(fn);
}

/**
 * Renders nothing: tells the end-of-book flow which route is on screen (the credits replace
 * the full player, and are never stacked on themselves). Mounted once at the root, so it
 * covers every layout (phone modal + wide desktop).
 */
export function BookEndedRoute() {
  const pathname = usePathname();
  const nav = useRouter();
  useEffect(() => {
    rootRouter = nav;
    route = pathname;
    const waiting = [...routeWaiters];
    routeWaiters.clear();
    for (const fn of waiting) fn();
  }, [pathname, nav]);
  useEffect(
    () => () => {
      route = null;
      rootRouter = null;
    },
    [],
  );
  return null;
}

/**
 * The end-of-book flow, framework-free so it runs with no React tree too: a book played only
 * from the car (no root layout mounted) is marked finished, leaves Up next and plays on into
 * the next one there as well (fe#158). It watches the player store for the edge into `ended`
 * (the book reached its natural end; the store keeps nowPlaying populated in that state), once
 * per ended book and only for a real book (nowPlaying set). The flow runs a microtask later:
 * the engine's own `ended` handling (the finish it sends, the final save) reads nowPlaying
 * after the store set the snapshot, and `finishBook` clears it. A book already ended when the
 * watch starts is taken too, as the listener mounted over it took it: on Android the activity,
 * and the root layout's start with it, can go while the service plays the book to its end, and
 * the end is finished once the app is opened again. Shared (`sharedStart`): the root layout
 * starts it, and so does the car's stack. Returns the stop.
 */
export const startBookEndWatch = sharedStart(() => {
  const ended = (np: NowPlaying) =>
    void Promise.resolve().then(() => {
      const now = usePlayer.getState();
      if (now.nowPlaying === np && selectIsEnded(now)) bookEnded();
    });
  const at = usePlayer.getState();
  if (selectIsEnded(at) && at.nowPlaying) ended(at.nowPlaying);
  return usePlayer.subscribe((state, prev) => {
    if (!selectIsEnded(state) || selectIsEnded(prev) || !state.nowPlaying) return;
    ended(state.nowPlaying);
  });
});

function bookEnded(): void {
  const player = usePlayer.getState();
  // Did the book end under a sleep timer armed for it? Read before finishBook clears
  // nowPlaying, because the timer then ends itself on its next tick as a timer whose book
  // went away. Such an end IS the timer's stop: the listener asked it to end the night,
  // so nothing may play on by itself (`useAutoPlayHold`). Nor after a pause that landed just
  // as the last file ended (`pausedSincePlay`, fe#681): the book is finished, and stops there.
  // Written at every end, so a later end with neither is not held by this one.
  const timer = useSleepTimer.getState();
  const bookKey = selectBookKey(player);
  const held = (timer.phase !== 'idle' && timer.bookKey === bookKey) || pausedSincePlay();
  useAutoPlayHold.setState({ key: held ? bookKey : null });
  // Capture the finished book's identity and tear playback down (persists finished,
  // clears nowPlaying, optionally deletes the local copy). Done even when the credits
  // screen is already open, so a natural end ALWAYS finalizes the book - otherwise
  // (with auto-play off, the default, or no next book) nowPlaying would stay stuck in
  // `ended` and the mini-player would remain docked showing the just-finished book.
  const info = player.finishBook();
  if (!info) return;
  handleBookEnded(info, held);
}

/** Decide what to do once the current book has ended, given the route we're on and
 * whether it ended under the sleep timer or a pause (`held`: then nothing starts by itself;
 * the credits hold their countdown through `useAutoPlayHold`). */
function handleBookEnded(info: FinishedBook, held: boolean): void {
  // A finished book is no longer "up next". The credits opened by the end (`auto=1`)
  // take it off the queue themselves (so does "Mark as finished", which opens them the
  // same way); the paths that don't open them right away do it here, at once.
  const finished: BookRef = { library_id: info.libraryId, path: info.path };

  if (info.episode) {
    endEpisode(info, finished, held);
    return;
  }

  // Already showing the end-credits screen: it drives its own countdown + Play now from
  // here (the countdown held after an end under the sleep timer or a pause), so don't navigate
  // again (that would stack a duplicate /finished).
  if (route === '/finished') {
    void dropFromQueue(info.connectionId, [finished]);
    return;
  }

  // Locked / backgrounded: NEVER navigate. The player and the credits are root
  // fullScreenModals, and iOS cannot present one from the background (the app came back
  // to a black screen that never recovered). With auto-play on, iOS may also suspend JS
  // soon after audio stops, so don't gamble on a visible countdown either: resolve the
  // next book (the same answer the credits screen would give: Up next first, then the
  // series) and start it in place; on return the mini player / docked bar shows it. With
  // nothing to play (or auto-play off, or a start that failed), the credits open once
  // the app is back in the foreground. So they do after an end under the sleep timer (the
  // listener is asleep, and the next book would play to nobody all night) or a pause. With
  // no root layout mounted (a car-only session) it goes the same way, and the credits wait
  // until there is one.
  if (AppState.currentState !== 'active' || route === null) {
    // Now, not when the deferred credits open: they may never (something else is loaded
    // on return, or iOS ends the suspended app overnight), and the book is finished
    // whether or not the next one starts.
    void dropFromQueue(info.connectionId, [finished]);
    // A later end takes the earlier one's place, even one that plays on in place: its
    // credits are as stale as the book itself.
    waitingCredits = info;
    void (async () => {
      if (!held && useSettings.getState().autoPlayNext && (await playNextInPlace(info))) return;
      openWaitingCredits(info);
    })();
    return;
  }

  // In the foreground, but another book was tapped as this one ended: it is what shows, and
  // the credits open only once its start came to nothing.
  if (startUnderWay()) {
    void dropFromQueue(info.connectionId, [finished]);
    waitingCredits = info;
    openWaitingCredits(info);
    return;
  }

  goToFinished(info, route);
}

/** The credits of the book in `waitingCredits`, once they have a screen to open over. */
function openWaitingCredits(info: FinishedBook): void {
  whenActive(() =>
    whenRouted(() => {
      // Something else started meanwhile (the lock screen, a widget, the car), or is on
      // its way: the credits would talk over it.
      unlessStarted(() => {
        if (waitingCredits !== info) return;
        waitingCredits = null;
        goToFinished(info, route);
      });
    }),
  );
}

/**
 * The end of a podcast episode (Bridge Phase 2d-1): never the end credits (an episode has
 * no series, rating or next book). It leaves Up next, and with auto-play on (and not
 * under the sleep timer or a pause) the next item of Up next starts in place; else playback
 * stops, and a full player left open on it closes once the app is in the foreground.
 */
function endEpisode(info: FinishedBook, finished: BookRef, held: boolean): void {
  void dropFromQueue(info.connectionId, [finished]);
  void (async () => {
    if (!held && useSettings.getState().autoPlayNext && (await playNextInPlace(info, true))) return;
    whenActive(() =>
      // Left open for a start on its way (Up next's Play over the full player), which it shows.
      unlessStarted(() => {
        if (route !== '/player') return;
        const nav = rootRouter ?? router;
        if (nav.canGoBack()) nav.back();
      }),
    );
  })();
}

/**
 * Run `then` unless something else is loaded, or a start the listener asked for is on its way:
 * that one is what shows. Once it came to nothing (its server gone), `then` runs after all: with
 * nothing loaded, the full player left open is a spinner with no way out. Not over an episode it
 * handed to its fetch, which the player shows, nor over what was pressed since.
 */
function unlessStarted(then: () => void): void {
  if (usePlayer.getState().nowPlaying) return;
  if (!startUnderWay()) {
    then();
    return;
  }
  void startsSettled().then((stands) => {
    if (!stands || useEpisodeFetch.getState().pending) return;
    // The app can have left meanwhile, and on Android its activity too.
    whenActive(() => whenRouted(() => unlessStarted(then)));
  });
}

/** Resolve the next book and start it without opening the player (`advanceTo`). True
 * once it is on its way (and off Up next). `queueOnly`: only Up next's head (after an
 * episode, which has no series or folder to follow). */
async function playNextInPlace(info: FinishedBook, queueOnly = false): Promise<boolean> {
  const client = resolveClient(info.connectionId);
  if (!client) return false;
  const { next } = await resolveUpNext(upNextSources(client, info.connectionId), info, {
    queueOnly,
  });
  // A start the listener asked for meanwhile is what plays next.
  return !!next && !startUnderWay() && (await advanceTo(next, noPress()));
}

/** Navigate to the end-credits screen: replace the full player (the credits page takes
 * its place), else push over whatever content route is showing. */
function goToFinished(info: FinishedBook, pathname: string | null): void {
  const href = finishedHref(info.connectionId, info.libraryId, info.path, true);
  const nav = rootRouter ?? router;
  if (pathname === '/player') nav.replace(href);
  else nav.push(href);
}

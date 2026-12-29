import { router, useNavigation } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { isNotInLibraryError } from '@/api/client';
import { useBook, useCapability, useChapters } from '@/api/hooks';
import { useRouteConnection } from '@/components/layout/content-scope';
import { NotInLibraryState } from '@/components/layout/not-in-library';
import { LoadFailedNote } from '@/components/layout/sign-in-again';
import { PlayerView } from '@/components/player/player-view';
import { dropStartedBook } from '@/components/player/drop-started';
import { playFailedToast } from '@/components/player/play-failed';
import { selectIsLoaded } from '@/components/player/playing-target';
import {
  dropRouteStart,
  ROUTE_START_WAIT_MS,
  type RouteStart,
  routeStartPressed,
  startsSettled,
  takeRouteStart,
} from '@/components/player/start-book';
import { dismissBookmarkToast } from '@/components/player/player-shortcuts';
import { EpisodeFetchPanel } from '@/components/podcasts/episode-fetch-panel';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useIsDownloaded } from '@/downloads/store';
import { backOrHome } from '@/lib/back-or-home';
import { sameConnection } from '@/lib/connection-id';
import { contentKey } from '@/lib/content-key';
import { bookTitle, idParam, NO_PLAYER_PARAMS, segmentsToPath } from '@/lib/paths';
import { quietly } from '@/lib/quietly';
import { useRouteParams } from '@/lib/route-params';
import { usePageTitle } from '@/lib/use-page-title';
import { engineTimeout } from '@/playback/engine-ticks';
import {
  cancelEpisodeFetchOf,
  cancelEpisodeFetchUnless,
  needsEpisodeFetch,
  requestEpisodeFetch,
  useEpisodeFetch,
} from '@/playback/episode-fetch';
import { isAbsentEpisode } from '@/playback/episode-fetch-rules';
import {
  noPress,
  onOvertaken,
  overtaken,
  pausedAfter,
  playedAfter,
  type StartPress,
} from '@/playback/latest-press';
import { takePlayerPress } from '@/playback/playing-claim';
import { usePlayer } from '@/playback/store';

/** The route's own start of its book. */
type Asked = {
  key: string;
  press: StartPress;
  /** The press's date for the web's other tabs (`playing-claim.ts`). */
  askedAt?: number;
  /** The start, while the route still has it: on its way (`startUnderWay`) until the route ends
   * it, or hands it on to the store. Null for a route that only shows the loaded book. */
  start: RouteStart | null;
  /** Another book was loaded at the press: its player shows meanwhile, so a start that fails
   * says so in a toast. */
  overAnother: boolean;
  /** The book's own path once it is read: the route can name it by one of its files. */
  path?: string;
};

export default function PlayerScreen() {
  const { t } = useTranslation();
  const navigation = useNavigation<{ setParams(params: Record<string, undefined>): void }>();
  const {
    connection,
    libraryId: libParam,
    path: pathParam,
    position,
    track,
    file,
    filePos,
  } = useRouteParams<{
    connection?: string;
    libraryId?: string;
    path?: string | string[];
    position?: string;
    track?: string;
    file?: string;
    filePos?: string;
  }>();
  // The route-connection rule (`useRouteConnection`): an old id (a widget's or Live
  // Activity's link) resolves; an unknown connection or another person's (Phase 8: switch
  // first, never start their book silently) shows its gate instead of the player. The
  // player is a root modal (outside any route scope), so the connection it plays rides in
  // as a param; opened bare (the mini-player just re-shows nowPlaying) it is the active one.
  const { cid, gate } = useRouteConnection(connection);
  const gated = gate !== null;
  const libraryId = Number(libParam);
  const path = segmentsToPath(pathParam);
  // A route that names a book it can't (`?libraryId=abc`, no path) asks the server nothing
  // and shows the not-in-library state (CONNECT-03, frontend#129).
  const routeNamesBook = idParam(libParam) !== null && path.length > 0;
  const insets = useSafeAreaInsets();

  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const seekBook = usePlayer((s) => s.seekBook);
  const goToTrack = usePlayer((s) => s.goToTrack);

  const bookQuery = useBook(libraryId, path, cid, { enabled: routeNamesBook });
  const book = bookQuery.data;
  // Opened bare (the mini player, the docked bar, the palette) there is no route book:
  // the book on screen is the one loaded.
  usePageTitle(
    book
      ? bookTitle(book.title, path)
      : nowPlaying
        ? bookTitle(nowPlaying.title, nowPlaying.path)
        : undefined,
  );
  const chaptersQuery = useChapters(libraryId, path, cid, { enabled: routeNamesBook });
  const chapterData = chaptersQuery.data;
  const podcastFetch = useCapability('podcast_fetch', cid);
  // An episode on this device plays from it, whatever its server holds (fe#166).
  const onDevice = useIsDownloaded(cid, libraryId, book?.rel_path ?? '');

  // Auto-start playback AT MOST ONCE per target book. A mount-scoped latch keyed by
  // `${cid}|${libraryId}|<rel_path>` remembers the target we already resolved, so we never
  // re-start it just because `nowPlaying` changed underneath us. This guards the
  // end-of-book teardown: finishBook() clears `nowPlaying` and THEN navigates away, so
  // between those two steps this effect re-runs with `nowPlaying === null` - the
  // "already playing" guard below stops matching and, without the latch, we'd fall through
  // and restart the just-finished book (audio playing under the end-credits screen). A
  // different key (the route reused for another book) naturally differs, so a genuine new
  // target still starts. The end of a book is not such a target: the credits start the
  // next book in place (`advanceTo`) and only then show it here, already playing.
  const startedKeyRef = useRef<string | null>(null);
  // The route's jump (`?position=` / `?track=`: a chapter, file, bookmark or history tap)
  // is applied ONCE per book and params, remembered here as `${key}|position|track`. The
  // start effect re-runs whenever `nowPlaying` is replaced, and that happens for the
  // SAME book while the player is open: the hot-swap to the downloaded copy when the
  // book's download lands mid-listen. Jumping again then threw the listener back to the
  // tapped place and saved that older place over the real one. A navigation with other
  // params is a new jump.
  const jumpedKeyRef = useRef<string | null>(null);
  // When this route's book was asked for, among the listener's presses: a play of the loaded book,
  // or another start, while its item and chapters are read ends its start (`latest-press.ts`,
  // fe#716). A link is a press now, but not a route that only shows the book already loaded.
  // Behind the gate the press is dropped: the book starts once the listener switches. The start
  // is on its way for the rest of the app from the press (`startUnderWay`, fe#731), so the route
  // says when it is over, however it ends.
  const pressRef = useRef<Asked | null>(null);
  // The route's book won't start while another one is loaded: it is that one's player from here
  // on, so the same link opened again is a new start (fe#729).
  const showLoaded = useCallback(() => {
    navigation.setParams(NO_PLAYER_PARAMS);
  }, [navigation]);
  // A play of another loaded book ends the start: at once, not when this book has been read, or
  // the same link opened meanwhile would name the book the route still names, and start nothing.
  const watchPress = useCallback(
    (asked: Asked) => {
      onOvertaken(asked.press, () => {
        if (pressRef.current !== asked || !playedAfter(asked.press)) return;
        const player = usePlayer.getState();
        const isHere = selectIsLoaded({ connectionId: cid, libraryId, path: asked.path ?? path });
        if (!player.nowPlaying || isHere(player)) return;
        asked.start?.end(false);
        pressRef.current = null;
        showLoaded();
      });
    },
    [cid, libraryId, path, showLoaded],
  );
  useEffect(() => {
    const key = contentKey(cid, libraryId, path);
    if (routeNamesBook && !gated && pressRef.current?.key === key) return;
    pressRef.current?.start?.end(false);
    if (!routeNamesBook || gated) {
      dropRouteStart();
      pressRef.current = null;
      // A route with no book has started none: one it names later is a new target.
      if (!routeNamesBook) startedKeyRef.current = jumpedKeyRef.current = null;
      return;
    }
    const player = usePlayer.getState();
    const shown = selectIsLoaded({ connectionId: cid, libraryId, path })(player);
    const start = takeRouteStart(key) ?? (shown ? null : routeStartPressed(key));
    pressRef.current = {
      key,
      press: start?.press ?? noPress(),
      askedAt: Platform.OS === 'web' ? takePlayerPress(cid, key) : undefined,
      start,
      overAnother: !shown && player.nowPlaying !== null,
    };
    if (start) watchPress(pressRef.current);
  }, [cid, libraryId, path, routeNamesBook, gated, watchPress]);
  // Closed before its book was read: nothing starts. Later, the store has the start.
  useEffect(
    () => () => {
      pressRef.current?.start?.end(false);
      pressRef.current = null;
    },
    [],
  );
  // Closing the player takes its "Bookmark added" toast along (fe#197 PLAYER-13).
  useEffect(() => dismissBookmarkToast, []);
  // An episode not on its server yet starts through the fetch (`episode-fetch.ts`), and
  // the fetch shows here in place of the player until it starts (Bridge Phase 2d-1): the
  // route's own, or any while nothing is loaded and the route has no target of its own
  // still to start (opened bare, or its book played here and ended: an episode whose Up
  // next head is an episode still to fetch).
  const routeKey = book ? contentKey(cid, libraryId, book.rel_path) : null;
  const routePlaying =
    routeKey !== null &&
    nowPlaying !== null &&
    sameConnection(nowPlaying.connectionId, cid) &&
    nowPlaying.libraryId === libraryId &&
    nowPlaying.path === book?.rel_path;
  // The route's book once it has played here (set during render, React's pattern for state
  // that follows a prop).
  const [playedKey, setPlayedKey] = useState<string | null>(null);
  if (routePlaying && playedKey !== routeKey) setPlayedKey(routeKey);
  // The route's book when its start ended with nothing loaded: another press won over it, and
  // that one's own start came to nothing (fe#716). It says so, and Retry starts it again.
  const [unstartedKey, setUnstartedKey] = useState<string | null>(null);
  const unstarted = routeKey !== null && unstartedKey === routeKey;
  const routeDone = !libParam || (routeKey !== null && playedKey === routeKey) || unstarted;
  const fetchingHere = useEpisodeFetch(
    (s) => s.pending !== null && (s.pending.key === routeKey || (nowPlaying === null && routeDone)),
  );
  // Start playback once the book AND its chapters/files have loaded - otherwise
  // multi-file/folder books would fall back to streaming the folder path and
  // chapters would be missing. Start point priority: explicit position (bookmark
  // jump) > resume. If this book is already playing, only honor an explicit jump.
  useEffect(() => {
    // Not while the gate shows: the store would refuse the start anyway (`mayActFor`), but
    // the latch below must not record a start that never happened, or the book would not
    // start once the listener switched.
    if (gated || !book || Number.isNaN(libraryId) || chaptersQuery.isLoading) return;
    const posParam = position !== undefined ? Number(position) : undefined;
    const hasPos = posParam !== undefined && !Number.isNaN(posParam);
    const trackParam = track !== undefined ? Number(track) : undefined;
    const hasTrack = trackParam !== undefined && !Number.isNaN(trackParam);
    // Keyed on the book's canonical rel_path (playBook stores that as nowPlaying.path,
    // which can differ from the decoded route param).
    const key = `${cid}|${libraryId}|${book.rel_path}`;
    // Below 0 is kept: bad metadata can start a chapter there, and its file still names the
    // place (`filePlaceIn` holds it to the file's start).
    const fileSeconds = Number(filePos);
    const filePlace =
      file && filePos && Number.isFinite(fileSeconds)
        ? { path: file, pos: fileSeconds }
        : undefined;
    const jumpKey = JSON.stringify([key, position, track, filePlace]);
    // Compare against the book's canonical rel_path - playBook stores that as
    // nowPlaying.path, which can differ from the decoded route param. Using the
    // route param here made the guard never match for some paths, re-invoking
    // playBook every render (hammering getProgress + restarting playback).
    const asked = pressRef.current;
    if (!asked) return;
    asked.path = book.rel_path;
    if (routePlaying) {
      asked.start?.end(true);
      startedKeyRef.current = key; // this target is handled; don't auto-start it again
      if (jumpedKeyRef.current === jumpKey) return; // this jump is already done
      jumpedKeyRef.current = jumpKey;
      if (filePlace || hasPos) quietly(seekBook(hasPos ? posParam : 0, filePlace));
      else if (hasTrack) quietly(goToTrack(trackParam));
      return;
    }
    // Already auto-started this exact target (nowPlaying has since been cleared, e.g. by
    // the finishBook teardown) - do NOT restart it just because the guard above no longer
    // matches. A new target (different key) falls through and starts.
    if (startedKeyRef.current === key) {
      // One handed on to the store ends once that has its answer.
      asked.start?.end(false);
      return;
    }
    // An episode not on its server: wait for the server's flags before choosing a start,
    // so it never streams a file that isn't there yet. They may never come (its server is
    // gone): the end of the loaded book doesn't wait for that.
    if (!onDevice && isAbsentEpisode(book) && podcastFetch === undefined) {
      const timer = engineTimeout(() => asked.start?.end(false), ROUTE_START_WAIT_MS);
      return () => timer.cancel();
    }
    startedKeyRef.current = key;
    // The start below lands on the jump itself, so the book showing up as `nowPlaying`
    // must not jump there a second time.
    jumpedKeyRef.current = jumpKey;
    const here = contentKey(cid, libraryId, book.rel_path);
    // A start that ended without its book: once the press that won over it has come to its end,
    // with nothing loaded, there is nothing to wait for; else the player is that book's.
    const { start, press } = asked;
    asked.start = null;
    start?.read();
    const endedWithout = () => {
      const isHere = selectIsLoaded({ connectionId: cid, libraryId, path: book.rel_path });
      start?.end(isHere(usePlayer.getState()));
      return startsSettled().then(() => {
        const player = usePlayer.getState();
        if (startedKeyRef.current !== key || pressRef.current !== asked) return;
        if (!player.nowPlaying) setUnstartedKey(here);
        else if (!isHere(player)) showLoaded();
      });
    };
    if (overtaken(press)) {
      void endedWithout();
      return;
    }
    const startAt = hasPos ? posParam : undefined;
    if (!onDevice && needsEpisodeFetch(book, podcastFetch)) {
      // Nothing to load paused, and it would sound once ready.
      if (pausedAfter(press)) {
        void endedWithout();
        return;
      }
      requestEpisodeFetch(
        { connectionId: cid, libraryId, path: book.rel_path },
        book,
        {
          position: startAt,
          ...(filePlace ? { file: filePlace } : {}),
          track: hasTrack ? trackParam : undefined,
        },
        { askedAt: asked.askedAt },
      );
      start?.end(true);
      return;
    }
    // Played here: a fetch of anything else ends (the last tap wins), and so does one of
    // this episode still on its way (on its server now), or it would start it again.
    cancelEpisodeFetchUnless(here);
    cancelEpisodeFetchOf(here);
    // The book you're on is not up next any more, as a start in place (`startBookInPlace`):
    // once it started, so a start that failed keeps its place in the queue, and says why.
    void usePlayer
      .getState()
      .playBook(
        cid,
        libraryId,
        book,
        chapterData,
        startAt,
        filePlace ?? (hasTrack ? trackParam : undefined),
        undefined,
        undefined,
        undefined,
        asked.askedAt,
        press,
      )
      .then(() => dropStartedBook(cid, libraryId, book.rel_path, path))
      .catch((err) => playFailedToast(err))
      .then(endedWithout);
  }, [
    cid,
    book,
    chapterData,
    chaptersQuery.isLoading,
    libraryId,
    path,
    position,
    track,
    file,
    filePos,
    nowPlaying,
    routePlaying,
    seekBook,
    goToTrack,
    gated,
    podcastFetch,
    onDevice,
    unstartedKey,
    showLoaded,
  ]);
  // The book can't be read (its server failed, or the device is offline and holds no copy): the
  // start is over. Said here when another book was loaded at the press, as this page is that
  // book's player; a book that isn't in the library says so in its place. Another book loaded
  // since the press (the car's) has the page too.
  const unread = routeNamesBook && !gated && !book && bookQuery.fetchStatus !== 'fetching';
  const readError = bookQuery.error;
  useEffect(() => {
    const asked = pressRef.current;
    if (!unread || !asked?.start) return;
    asked.start.end(false);
    asked.start = null;
    if (isNotInLibraryError(readError)) return;
    if (asked.overAnother && !overtaken(asked.press)) playFailedToast(readError);
    if (usePlayer.getState().nowPlaying) showLoaded();
  });
  // A press of its own.
  const pressAgain = () => {
    const asked = pressRef.current;
    if (!asked) return;
    asked.start?.end(false);
    const start = routeStartPressed(asked.key);
    pressRef.current = { key: asked.key, press: start.press, start, overAnother: false };
    watchPress(pressRef.current);
  };
  // The effect above starts the book again.
  const startAgain = () => {
    startedKeyRef.current = null;
    pressAgain();
    setUnstartedKey(null);
  };

  if (gate) return gate;

  if (fetchingHere) {
    return (
      <View className="flex-1 bg-background">
        <EpisodeFetchPanel onClose={() => router.back()} />
      </View>
    );
  }

  // The route's book isn't there (a 404 or 403, a link that names none), or the player was
  // opened bare with nothing loaded: say so with Close and Home, never an endless spinner
  // (CONNECT-03). A network failure keeps its Retry, unless its server is marked down (fe#603:
  // it says so, no Retry). A book still in the cache (a download whose server copy moved: its
  // refetch is a 404) plays on as it always did.
  const missing = libParam
    ? !routeNamesBook || (!book && isNotInLibraryError(bookQuery.error))
    : !nowPlaying;
  if (missing || ((!book || unstarted) && !nowPlaying)) {
    return (
      <View
        style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
        className="flex-1 bg-background"
      >
        {missing ? (
          <NotInLibraryState kind={libParam ? 'book' : 'nothing'} modal />
        ) : unstarted ? (
          <View className="flex-1 justify-center gap-4 p-4">
            <LoadFailedNote
              cid={cid}
              message={t('library.bookActions.playFailed')}
              onRetry={startAgain}
            />
            {/* Nothing else leaves a full-screen modal on iOS while Retry keeps failing. */}
            <Button variant="secondary" title={t('common.close')} onPress={backOrHome} />
          </View>
        ) : bookQuery.isError ? (
          <View className="flex-1 justify-center p-4">
            <LoadFailedNote
              cid={cid}
              message={t('book.loadError')}
              onRetry={() => {
                pressAgain();
                void bookQuery.refetch();
              }}
              error={bookQuery.error}
            />
          </View>
        ) : (
          <Spinner center />
        )}
      </View>
    );
  }

  return (
    // No safe-area padding here: the atmospheric backdrop must paint edge-to-edge
    // under the status bar / notch. PlayerView pads its own top controls + footer
    // down by the insets instead (so nothing sits under the status bar).
    <View className="flex-1 bg-background">
      {/* Opened from the mini player (phone) or the docked bar's expand button
          (tablet/desktop); PlayerView renders the close button in its toolbar. */}
      <PlayerView onClose={() => router.back()} />
    </View>
  );
}

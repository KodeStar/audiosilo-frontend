import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  historyQuery,
  useAllProgressAll,
  useBook,
  useBookMeta,
  useBookProgress,
  useCapability,
  useMyStats,
} from '@/api/hooks';
import { ConnectionScope, useCid, useOptionalApi } from '@/api/provider';
import { bookPublisher, bookReleased } from '@/components/book/book-details-model';
import { BookCover } from '@/components/library/book-cover';
import { matchedMeta } from '@/components/library/book-meta';
import { CoverWash } from '@/components/library/cover-wash';
import { metaEnabledFor } from '@/components/library/meta-gating';
import { CoverBackdrop } from '@/components/player/cover-backdrop';
import { Button } from '@/components/ui/button';
import { useBehindModalProps } from '@/components/ui/modal-layer';
import { Text } from '@/components/ui/text';
import { contentKey } from '@/lib/content-key';
import { formatDuration, formatSpeed } from '@/lib/format';
import { useLayout } from '@/lib/layout';
import { pushInShell } from '@/lib/open';
import { bookHref, bookTitle, libraryHref, parentPath, playerHref } from '@/lib/paths';
import { usePageTitle } from '@/lib/use-page-title';
import { useLargeText } from '@/lib/text-scale';
import { cn } from '@/lib/utils';
import { navigateWhenActive } from '@/lib/when-active';
import { queueEndsBook } from '@/playback/book-queue';
import {
  noPress,
  overtaken,
  pausedAfter,
  startPressed,
  type StartPress,
} from '@/playback/latest-press';
import { wallClockSeconds } from '@/playback/rate';
import { selectBookPosition, usePlayer } from '@/playback/store';
import { resolveUpNext, type UpNextAnswer, type UpNextBook } from '@/playback/up-next-resolver';
import { upNextSources } from '@/playback/up-next-sources';
import { useSettings } from '@/stores/settings';

import {
  endCreditsDecision,
  HISTORY_LIMIT,
  listeningSummary,
  yearShelf,
} from './end-credits-logic';
import {
  CreditsDialog,
  EndOfSeries,
  StatTile,
  UpNextCard,
  UpNextSkeleton,
  YearShelf,
  type ShelfBook,
} from './end-credits-parts';
import { RatingStars } from './rating-stars';
import { useBookRating } from './use-book-rating';
import type { PlayTarget } from './use-play-book';
import { useBookSpeed } from './use-time-left';
import { advanceTo, useAutoPlayHold } from './end-of-book';
import { playFailedToast } from './play-failed';
import { dropFromQueue } from './queue-drop';
import { selectIsLoaded } from './playing-target';
import { startUnderWay } from './start-book';

/** Spines on the year shelf at most (the oldest go first when the row is narrower). */
const SHELF_MAX = { phone: 9, wide: 14 };

/** How often the grace countdown ticks. */
const GRACE_TICK_MS = 500;
/** A step between two ticks at least this long is time the countdown did not run through
 * (the app suspended, a frozen tab), so it is not counted. A throttled background tab
 * still ticks about once a second, well inside it, and keeps counting down. */
const GRACE_GAP_MS = 4 * GRACE_TICK_MS;

/**
 * The end-credits ("book finished") screen, the `/finished` root modal: the finished
 * book on the year shelf, its listening, a rating, and the book that plays next with
 * the auto-play countdown (`end-credits-logic`). What plays next is `resolveUpNext`, the
 * same answer the background auto-play gives: the Up next queue first, then the series.
 * Its hooks run against the book's own server (`ConnectionScope`).
 *
 * The full player's "View credits" opens it for a book still playing: then the
 * countdown follows the remaining audio and nothing starts before the book ends.
 */
export function EndCredits({
  connectionId,
  libraryId,
  path,
  ended = false,
}: {
  connectionId: string;
  libraryId: number;
  path: string;
  /** Opened by the book's natural end (`auto=1`), so it is finished. */
  ended?: boolean;
}) {
  const cid = useCid(connectionId);
  return (
    <ConnectionScope connectionId={cid}>
      <EndCreditsBody cid={cid} libraryId={libraryId} path={path} ended={ended} />
    </ConnectionScope>
  );
}

function EndCreditsBody({
  cid,
  libraryId,
  path,
  ended,
}: {
  cid: string;
  libraryId: number;
  path: string;
  ended: boolean;
}) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const phone = useLayout() === 'phone';
  // Under large text the bar keeps Close and Credits at its ends with the eyebrow on a row
  // of its own (squeezed between them, "Credits" wrapped a letter per line at iOS's AX5),
  // and the stat tiles stack (fe#267).
  const large = useLargeText();
  const api = useOptionalApi(cid);
  const { data: book } = useBook(libraryId, path, cid);
  const title = bookTitle(book?.title, path);
  usePageTitle(book ? title : undefined);

  const autoPlayNext = useSettings((s) => s.autoPlayNext);

  // The finished book, by identity. Is it still loaded? (Early arrival: the credits
  // audio is still running. After a natural end the listener clears nowPlaying, so this
  // is false.) Its remaining audio time drives the "still playing" countdown regime,
  // which the Up next card reads itself (`NextUp`), so this screen never redraws per tick.
  const target = useMemo(() => ({ connectionId: cid, libraryId, path }), [cid, libraryId, path]);
  // "Still here" = the finished book is still loaded and has NOT reached its natural end -
  // this covers playing, buffering, AND a paused/errored book. Only a book that is genuinely
  // over (unloaded by the natural-end teardown, or sitting in the terminal `ended` state)
  // hands over to the grace countdown. Keying this on playing/loading alone let a lock-screen
  // pause of an early-opened credits screen read as "over" and auto-advance mid-listen,
  // force-finishing the half-heard book (and deleting its download).
  const stillPlaying = usePlayer((s) => selectIsLoaded(target)(s) && s.snapshot.state !== 'ended');

  // What plays next, worked out once. `undefined` while resolving.
  const [answer, setAnswer] = useState<UpNextAnswer | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const a = api
        ? await resolveUpNext(upNextSources(api, cid), { connectionId: cid, libraryId, path })
        : { next: null };
      if (!cancelled) setAnswer(a);
    })();
    return () => {
      cancelled = true;
    };
  }, [api, cid, libraryId, path]);
  const next = answer?.next ?? null;

  const [cancelled, setCancelled] = useState(false);
  // Play now (or the countdown) is starting the next book.
  const [starting, setStarting] = useState(false);
  // The book ended under the listener's sleep timer, or just as they paused it
  // (`startBookEndWatch`): that end is where they asked it to stop, so the countdown never
  // starts the next book. Play now still does.
  const endHeld = useAutoPlayHold((s) => s.key === contentKey(cid, libraryId, path));

  // Fire at most once - Play now (manual) and the countdown share this. The next book
  // starts in place (`advanceTo`, which also takes it off Up next), then the player
  // takes the credits' place once the app is in the foreground: the player route only
  // shows it, so the countdown can run out in the background (a modal can't be
  // presented from there; the app came back black). A start that fails says so and
  // stops the countdown; Play now tries again.
  const fired = useRef(false);
  // Closed while the book was starting: it plays on under the mini player, and the
  // player does not replace whatever screen the listener went to.
  const closed = useRef(false);
  useEffect(
    () => () => {
      closed.current = true;
    },
    [],
  );
  const start = useCallback(
    (press: () => StartPress) => {
      if (fired.current || !next) return;
      fired.current = true;
      setStarting(true);
      // The book these credits are for may still be loaded. Only a book that has actually
      // ended (opened by its end, in the `ended` state, or within the finished tolerance of
      // its end) is finished here: finishBook persists finished, tears down the engine,
      // clears nowPlaying and (when enabled) deletes the downloaded copy, and it leaves Up
      // next now, whether or not the next one starts (a natural end already took it off).
      // A book still mid-way (the full player's "View credits") is NOT finished by Play now:
      // the listener only wanted what's next. It stops with its place saved (`stop`), stays
      // unfinished, keeps its download and stays on Up next.
      const player = usePlayer.getState();
      const np = player.nowPlaying;
      const loaded = selectIsLoaded(target)(player);
      // Never by its place when its queue ends short of the book (a partial download, D3,
      // fe#185): that end is the downloaded part's, and Play now must not finish the book. Nor
      // where a file from its place on has no known length (`queueEndsBook`, fe#663).
      const over =
        ended ||
        player.snapshot.state === 'ended' ||
        (!!np &&
          queueEndsBook(np.queue, {
            position: selectBookPosition(player),
            trackIndex: player.snapshot.trackIndex,
          }));
      let stopped: Promise<unknown> = Promise.resolve();
      if (loaded && over) {
        player.finishBook();
        void dropFromQueue(cid, [{ library_id: libraryId, path }]);
      } else if (loaded) {
        stopped = player.stop().catch(() => {});
      }
      let failure: unknown;
      const at = press();
      void stopped
        .then(() => advanceTo(next, at, (err) => (failure = err)))
        .then((ok) => {
          if (ok) {
            if (!closed.current)
              navigateWhenActive(playerHref(next.connectionId, next.libraryId, next.path), {
                replace: true,
              });
            return;
          }
          fired.current = false;
          setStarting(false);
          setCancelled(true);
          if (!overtaken(at))
            playFailedToast(failure, t('upnext.playFailed', { title: next.title }));
        });
    },
    [next, cid, libraryId, path, target, ended, t],
  );
  const playNow = useCallback(() => start(startPressed), [start]);
  // The countdown is no press: whatever the listener pressed since it `began` stands (a book from
  // the car or a headset, playing or paused again by now), and so does another book the player
  // took over with no press told (one Android's service started by itself).
  const playOn = useCallback(
    (began: StartPress) => {
      const player = usePlayer.getState();
      const another = !!player.nowPlaying && !selectIsLoaded(target)(player);
      if (startUnderWay() || overtaken(began) || pausedAfter(began) || another) setCancelled(true);
      else start(noPress);
    },
    [start, target],
  );

  // Opened by the book's end (or "Mark as finished"): it is no longer up next. Once.
  const dropped = useRef(false);
  useEffect(() => {
    if (!ended || dropped.current) return;
    dropped.current = true;
    void dropFromQueue(cid, [{ library_id: libraryId, path }]);
  }, [ended, cid, libraryId, path]);

  const onClose = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace(libraryHref(cid, libraryId, parentPath(path)));
  }, [cid, libraryId, path]);

  // --- What the credits show -------------------------------------------------------
  const [creditsOpen, setCreditsOpen] = useState(false);
  // A root route outside the shell, so it hides itself behind its own Credits dialog
  // (fe#305, `modal-layer.ts`).
  const behind = useBehindModalProps();
  const metaEnabled = metaEnabledFor(useCapability('metadata', cid), book) && creditsOpen;
  const { data: meta } = useBookMeta(libraryId, path, metaEnabled);
  const matched = matchedMeta(meta, metaEnabled);

  const history = useQuery(historyQuery(cid, api, libraryId, path, HISTORY_LIMIT));
  const listened = history.data ? listeningSummary(history.data) : null;
  const { data: saved } = useBookProgress(libraryId, path, true, cid);
  const speed = useBookSpeed(target, saved?.playback_speed);
  // Finished: it ended here, or its saved progress says so (the credits can also be
  // opened for a book still playing, or reopened later without it loaded).
  const finished = !stillPlaying && (ended || !!saved?.finished);

  const statsCap = useCapability('user_stats', cid);
  const stats = useMyStats('year', cid);
  const { progress: allProgress } = useAllProgressAll({ refetchOnMount: false });
  const shelf = useMemo(() => {
    if (!stats.data) return null;
    const { others, bookNumber } = yearShelf(
      stats.data,
      { libraryId, path },
      finished,
      phone ? SHELF_MAX.phone : SHELF_MAX.wide,
    );
    const seconds = new Map(
      allProgress
        .filter((p) => p.connectionId === cid)
        .map((p) => [`${p.library_id}:${p.path}`, p.duration]),
    );
    const books: ShelfBook[] = others.map((b) => ({
      key: `${b.library_id}:${b.path}`,
      title: bookTitle(b.title, b.path),
      author: b.author,
      seconds: seconds.get(`${b.library_id}:${b.path}`),
    }));
    return { books, bookNumber, count: bookNumber ?? stats.data.totals.finished };
  }, [stats.data, libraryId, path, finished, phone, allProgress, cid]);

  const ratingsCap = useCapability('ratings', cid) === true;
  const rating = useBookRating(cid, libraryId, path);

  // --- Layout ----------------------------------------------------------------------------
  const shelfOrCover =
    statsCap && stats.isLoading ? (
      // Holding the shelf's room while the year's books load, so nothing jumps.
      <View style={{ height: phone ? 140 : 168 }} />
    ) : shelf && shelf.books.length > 0 ? (
      <YearShelf
        others={shelf.books}
        current={{
          key: `${libraryId}:${path}`,
          title,
          author: book?.author,
          seconds: book?.duration,
          coverColor: book?.cover_color,
        }}
        phone={phone}
        count={shelf.count}
      />
    ) : (
      <BookCover
        connectionId={cid}
        libraryId={libraryId}
        path={path}
        coverVersion={book?.cover_version}
        width={phone ? 160 : 200}
        title={title}
        author={book?.author}
        shadow="lg"
      />
    );

  const byline =
    book?.author && book.narrator
      ? t('player.finished.byline', { author: book.author, narrator: book.narrator })
      : book?.narrator
        ? t('player.finished.readByOnly', { narrator: book.narrator })
        : (book?.author ?? '');

  const tiles: [string, string][] = [];
  if (listened && listened.seconds > 0)
    tiles.push([
      t('player.finished.timeListened'),
      `${formatDuration(listened.seconds)}${listened.partial ? '+' : ''}`,
    ]);
  if (listened && listened.days > 0)
    tiles.push([
      t('player.finished.across'),
      `${t('player.finished.days', { count: listened.days })}${listened.partial ? '+' : ''}`,
    ]);
  if (speed > 0) tiles.push([t('player.finished.yourSpeed'), formatSpeed(speed)]);

  const eyebrow = (
    <Text variant="eyebrow" className="shrink text-center" accessibilityRole="header">
      {t('player.finished.eyebrow')}
    </Text>
  );

  return (
    <View
      style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
      className="flex-1 bg-background"
      testID="end-credits-page"
      {...behind}
    >
      {/* The finished book's colours behind everything (text stays on the page tokens);
          the blurred art where the server sends no colour. */}
      {book?.cover_color ? (
        <CoverWash color={book.cover_color} variant="hero" />
      ) : (
        <FallbackBackdrop cid={cid} libraryId={libraryId} path={path} hasBook={!!book} />
      )}

      {/* The eyebrow sits on the page's centre line like the title block below: the two
          buttons differ in width, so each gets an equal flex-1 side slot (a flex-1 eyebrow
          between them centred it on the gap, off to the left). Under large text it moves to
          a row of its own below, and Credits keeps its width at the end. */}
      <View className={cn('flex-row items-center gap-2 py-2', phone ? 'px-2' : 'px-4')}>
        <View testID="end-credits-bar-start" className="flex-1 flex-row justify-start">
          <Button
            variant="ghost"
            size="icon"
            icon="close"
            accessibilityLabel={t('common.close')}
            onPress={onClose}
          />
        </View>
        {large ? null : eyebrow}
        <View
          testID="end-credits-bar-end"
          className={cn('flex-row justify-end', large ? 'shrink-0' : 'flex-1')}
        >
          <Button
            variant="ghost"
            size="sm"
            title={t('player.finished.credits')}
            onPress={() => setCreditsOpen(true)}
          />
        </View>
      </View>
      {large ? <View className="items-center px-4 pb-2">{eyebrow}</View> : null}

      <ScrollView
        className="flex-1"
        contentContainerClassName={cn(
          'items-center gap-6',
          phone ? 'px-5 pb-8 pt-1.5' : 'px-10 pb-10 pt-2.5',
        )}
      >
        {shelfOrCover}

        <View className="w-full max-w-[720px] items-center gap-1.5">
          {shelf?.bookNumber ? (
            <Text variant="eyebrow" className="text-center">
              {t('player.finished.bookOfYear', { number: shelf.bookNumber })}
            </Text>
          ) : null}
          <Text
            variant="display-xl"
            className={cn(
              'text-center',
              phone ? 'text-display-34 leading-display-38' : 'text-display-50 leading-display-54',
            )}
            numberOfLines={3}
          >
            {title}
          </Text>
          {byline ? (
            <Text variant="muted" className="text-center">
              {byline}
            </Text>
          ) : null}
        </View>

        {tiles.length > 0 ? (
          <View
            testID="end-credits-tiles"
            className={cn('w-full max-w-[720px] gap-3', !large && 'flex-row justify-center')}
          >
            {tiles.map(([label, value]) => (
              <StatTile key={label} label={label} value={value} phone={phone} large={large} />
            ))}
          </View>
        ) : null}

        {ratingsCap ? (
          <View className="items-center gap-1">
            <Text variant="label">{t('player.finished.howWasIt')}</Text>
            <RatingStars value={rating.value} onRate={rating.rate} disabled={!rating.ready} />
          </View>
        ) : null}

        {next ? (
          <NextUp
            next={next}
            finished={target}
            autoPlayNext={autoPlayNext}
            stillPlaying={stillPlaying}
            held={cancelled || starting || endHeld}
            phone={phone}
            starting={starting}
            onPlay={playNow}
            onCountedDown={playOn}
            onNotNow={() => setCancelled(true)}
          />
        ) : answer ? (
          <EndOfSeries series={book?.series || undefined} unplaced={answer.unplaced} />
        ) : (
          <UpNextSkeleton />
        )}

        {/* The book's page opens in the shell underneath the credits (`pushInShell`): a
            replace from this root route stacked a second app shell. */}
        <Button
          variant="outline"
          icon="book-open"
          title={t('player.finished.details')}
          onPress={() => pushInShell(bookHref(cid, libraryId, path))}
        />
      </ScrollView>

      <CreditsDialog
        open={creditsOpen}
        onOpenChange={setCreditsOpen}
        data={{
          title,
          author: book?.author,
          narrator: book?.narrator,
          recording: matched?.recording,
          // The publisher and the date the book page's About card shows, by its rules.
          publisher: bookPublisher(book ?? {}, matched?.recording),
          released: bookReleased(book ?? {}, matched?.recording),
          attribution: matched?.work.attribution,
          path,
        }}
      />
    </View>
  );
}

/**
 * The Up next card with its countdown, the one part of the credits that follows the
 * clock: the finished book's remaining audio while it still plays (whole seconds), else
 * the grace countdown once it is over (`endCreditsDecision`), firing `onCountedDown` when
 * that runs out. `held` (Not now, the next book already starting, or a book that ended under
 * the sleep timer) stops it.
 */
function NextUp({
  next,
  finished,
  autoPlayNext,
  stillPlaying,
  held,
  phone,
  starting,
  onPlay,
  onCountedDown,
  onNotNow,
}: {
  next: UpNextBook;
  finished: PlayTarget;
  autoPlayNext: boolean;
  stillPlaying: boolean;
  held: boolean;
  phone: boolean;
  starting: boolean;
  onPlay: () => void;
  /** The grace countdown ran out; `began`: its place among the listener's presses. */
  onCountedDown: (began: StartPress) => void;
  onNotNow: () => void;
}) {
  // Wall-clock time at the playing speed (frontend#50's one speed rule): the book ends
  // in 90 s at 1.5x when 135 s of audio are left.
  const remainingSeconds = usePlayer((s) =>
    selectIsLoaded(finished)(s) && s.nowPlaying
      ? Math.ceil(wallClockSeconds(s.nowPlaying.queue.total - selectBookPosition(s), s.rate))
      : 0,
  );
  // The grace countdown runs only once the book is over (not stillPlaying). The interval
  // callback (async setState, so no synchronous setState-in-effect) advances the elapsed
  // time; it starts fresh from 0 because the grace phase activates at most once per visit
  // (auto arrival, or stillPlaying flipping false - during which the interval never ran).
  //
  // It counts the time the interval saw pass, not the wall clock since it started. A
  // suspended app runs no timers (iOS stops JS once the audio stops; Android pauses JS
  // timers in the background), so with the credits open when the book ended on a locked
  // phone, the first tick after unlocking hours later read hours gone and started the next
  // book out loud at once, with no countdown ever shown. A step far longer than a tick is
  // such a gap: it is left out, and the countdown carries on from where it stopped.
  const [elapsedGrace, setElapsedGrace] = useState(0);
  const began = useRef<StartPress>(0);
  const graceActive = autoPlayNext && !held && !stillPlaying;
  useEffect(() => {
    if (!graceActive) return;
    began.current = noPress();
    let counted = 0;
    let last = Date.now();
    const id = setInterval(() => {
      const now = Date.now();
      const step = now - last;
      last = now;
      if (step > 0 && step < GRACE_GAP_MS) counted += step;
      setElapsedGrace(counted / 1000);
    }, GRACE_TICK_MS);
    return () => clearInterval(id);
  }, [graceActive]);

  const decision = endCreditsDecision({
    autoPlayNext,
    hasNext: true,
    stillPlaying,
    remainingSeconds,
    cancelled: held,
    elapsedGrace,
  });
  useEffect(() => {
    if (decision.fireNext) onCountedDown(began.current);
  }, [decision.fireNext, onCountedDown]);

  return (
    <UpNextCard
      next={next}
      decision={decision}
      stillPlaying={stillPlaying}
      phone={phone}
      starting={starting}
      onPlay={onPlay}
      onNotNow={onNotNow}
    />
  );
}

/** The finished book's blurred art behind the screen, for a server that sends no cover
 * colour (the look before cover colours). */
function FallbackBackdrop({
  cid,
  libraryId,
  path,
  hasBook,
}: {
  cid: string;
  libraryId: number;
  path: string;
  hasBook: boolean;
}) {
  const api = useOptionalApi(cid);
  const cover = hasBook ? api?.coverUrl(libraryId, path) : undefined;
  // Memoized: the screen re-renders (a rating, the year shelf landing), and a new source object
  // each time would defeat expo-image's cache.
  const source = useMemo(
    () => (cover ? { uri: cover, headers: api?.authHeaders() } : null),
    [cover, api],
  );
  return <CoverBackdrop source={source} />;
}

import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  useBookMeta,
  useBookmarks,
  useCapability,
  useChapters,
  useIsPodcastLibrary,
  useKnownBook,
  useMyStats,
  type SourcedProgress,
} from '@/api/hooks';
import { ConnectionScope } from '@/api/provider';
import type { Chapter } from '@/api/types';
import { BookCover } from '@/components/library/book-cover';
import { bookMetaWork } from '@/components/library/book-meta';
import { CoverWash } from '@/components/library/cover-wash';
import {
  chapterStartsOf,
  listeningProgressFor,
  metaEnabledFor,
  splitCharacters,
} from '@/components/library/meta-gating';
import { playFailedToast } from '@/components/player/play-failed';
import { selectIsLoaded } from '@/components/player/playing-target';
import { usePlayBook } from '@/components/player/use-play-book';
import { useBookSpeed } from '@/components/player/use-time-left';
import { AnimatedPressable } from '@/components/ui/animated-pressable';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { chapterLabel, contradictedTitle, resumeChapterLabel } from '@/lib/chapter-label';
import { formatDayMonth, formatDuration } from '@/lib/format';
import { useDeviceOnline } from '@/lib/device-online';
import { useLayout } from '@/lib/layout';
import { useOpen } from '@/lib/open';
import { bookTitle } from '@/lib/paths';
import { percentHeard } from '@/lib/progress-view';
import { linesFor, useLargeText } from '@/lib/text-scale';
import { cn } from '@/lib/utils';
import { bookSeriesNumber } from '@/lib/series-position';
import { useOutOfReach } from '@/lib/server-away';
import { useDelayed } from '@/lib/use-delayed';
import { useWidth } from '@/lib/use-width';
import { fileOf } from '@/playback/book-queue';
import { type PlacedProgress, savedTimeline } from '@/playback/progress-sync';
import { selectBookPosition, selectIsTransportLive, usePlayer } from '@/playback/store';
import { timeLeft, timeLeftLabel } from '@/playback/time-left';
import { useConnectionName } from '@/stores/session';
import { tabularNums } from '@/theme/tabular-nums';

import { BookScale } from './book-scale';
import type { BookAt } from './home-model';
import { dailyPace, estimatedFinish } from './listening';
import {
  bookmarkPins,
  bookScale,
  chapterPlace,
  nowCardCompact,
  type TieChapter,
  tiedChapterIndexAt,
} from './now-card-model';

/** The live position is read in steps this long, so the card redraws every few
 * seconds rather than on every engine tick (its figures are minutes). */
const LIVE_STEP_S = 10;

/** How long the card's figures wait for the book's chapters. */
const FIGURES_WAIT_MS = 2_000;

/**
 * Home's hero (STYLEGUIDE section 8, "Now card"): the book the listener is on, on a card
 * washed with its cover colour. Its hooks run against the book's own server.
 */
type NowCardProps = {
  at: BookAt;
  saved?: SourcedProgress & PlacedProgress;
  /** Whether the book can start here now: Home's own `usePlayableHere` answer, passed
   * down so the network, servers and downloads are subscribed to once (fe#197). */
  playable: boolean;
};

export function NowCard(props: NowCardProps) {
  return (
    <ConnectionScope connectionId={props.at.connectionId}>
      <NowCardBody {...props} />
    </ConnectionScope>
  );
}

function NowCardBody({ at, saved, playable }: NowCardProps) {
  const { t } = useTranslation();
  // The card's own width decides its shape, not the window's: beside This week, or on a
  // desktop with the Up next drawer open, a "desktop" card can be phone-narrow.
  // (Read before the first paint on the web, `useWidth`, so the card draws its shape once.)
  const { ref, width, onLayout } = useWidth();
  const compact = nowCardCompact(useLayout() === 'phone', width);
  // Under large text the phone card puts its cover above the title and lets the words
  // wrap instead of ending in "...".
  const large = useLargeText();
  const { openBook } = useOpen();
  const play = usePlayBook();
  const { libraryId, path } = at;

  // Offline, a cached list's copy of the book keeps its title (its `/item` can't answer).
  const book = useKnownBook(libraryId, path);
  // An episode (Bridge 2d-1) is no book. Its library says so before its item has loaded
  // (the progress list carries no `episode`), so no "Resume chapter 1" flashes first.
  const podcastLibrary = useIsPodcastLibrary(libraryId, at.connectionId);
  const episode = !!book?.episode || podcastLibrary;
  const { data: chapterData, isLoading: chaptersLoading } = useChapters(libraryId, path);
  const { data: bookmarks } = useBookmarks(libraryId, path);
  // `book` can be a cached list's copy, which carries no `episode`: the library says so.
  const metaEnabled = metaEnabledFor(useCapability('metadata'), book) && !episode;
  const { data: meta } = useBookMeta(libraryId, path, metaEnabled);
  const { data: stats } = useMyStats('30d');

  // Only this book's own figures follow the player; any other book reads its save.
  const loaded = usePlayer(selectIsLoaded(at));
  const livePosition = usePlayer((s) =>
    loaded ? Math.floor(selectBookPosition(s) / LIVE_STEP_S) * LIVE_STEP_S : 0,
  );
  // On its way to playing counts: a press then calls it off (`toggle`).
  const playing = usePlayer((s) => loaded && selectIsTransportLive(s));
  // Offline, a book that isn't downloaded can't start: Resume says so instead of failing.
  const unplayable = !loaded && !playable;
  // Why, as the chrome says it (CONNECT-15): this device has no network, or it has one and
  // the book's server isn't answering (named). An episode says so in its own words (one on
  // this device is playable here).
  const deviceOnline = useDeviceOnline();
  const serverName = useConnectionName(at.connectionId);
  const byServer = deviceOnline && !!serverName;
  const unplayableHint = episode
    ? byServer
      ? t('home.now.episodeServerHint', { name: serverName })
      : t('home.now.episodeOfflineHint')
    : byServer
      ? t('home.now.notDownloadedServerHint', { name: serverName })
      : t('home.now.notDownloadedHint');

  // The loaded book's timeline is the player's own (fe#211): after a server reorder it can
  // keep the download's order while the server's chapters have another, and the live place
  // counts on the player's.
  const queue = usePlayer((s) => (loaded ? s.nowPlaying?.queue : undefined));
  // Chapter starts recomputed from the file durations, as the book page does (the
  // server's `book_offset` is unreliable on some books); the queue's are already. Never the
  // queue's synthetic 30 minute slices: a chapterless book has no chapters here either.
  // With each chapter's file and length, so chapters sharing a start name the one the player
  // does (`tiedChapterIndexAt`).
  const { titles, starts, ties } = useMemo(() => {
    const tie = (c: Chapter, file: number): TieChapter => ({
      path: c.file_path,
      start: c.start,
      file,
      length: Math.max(0, c.end - c.start),
    });
    if (queue && !queue.syntheticChapters && queue.chapters.length > 0) {
      return {
        titles: queue.chapters.map((c) => c.title),
        starts: queue.chapters.map((c) => c.book_offset),
        ties: queue.chapters.map((c) => tie(c, c.file_index)),
      };
    }
    const chapters = chapterData?.chapters ?? [];
    const files = chapterData?.files ?? [];
    const order = new Map(files.map((f, i) => [f.rel_path, i]));
    return {
      titles: chapters.map((c) => c.title),
      starts: chapterStartsOf(chapters, files),
      ties: chapters.map((c) => tie(c, order.get(c.file_path) ?? -1)),
    };
  }, [chapterData, queue]);
  // The file playing and its whole-book start, so the live place names its own file.
  const liveFile = usePlayer((s) =>
    loaded && s.nowPlaying ? fileOf(s.nowPlaying, s.snapshot.trackIndex) : undefined,
  );
  const liveFileStart = usePlayer((s) =>
    loaded ? (s.nowPlaying?.queue.offsets[s.snapshot.trackIndex] ?? 0) : 0,
  );

  const outOfReach = useOutOfReach()(at.connectionId);
  const savedPlace = savedTimeline(saved, chapterData, book?.duration, outOfReach);
  const total = queue?.total || savedPlace.total;
  // The figures wait for the chapters they are counted on: shown from the save's own length,
  // the percent changed as they landed. Not for long, on a server slow to answer.
  const counting = chaptersLoading && !queue;
  const waitedEnough = useDelayed(counting, FIGURES_WAIT_MS);
  const holdFigures = counting && !waitedEnough;
  // While a book is still loading the player reports 0: keep the saved place until it
  // has really moved. The saved place as Resume plays it: this device's file place read on
  // these chapters' files (`savedTimeline`).
  const live = loaded && livePosition > 0;
  const position = live ? livePosition : savedPlace.position;
  const fileAt = live
    ? liveFile === undefined
      ? undefined
      : // The live place is floored to a step, which can fall short of its file's start.
        { path: liveFile, pos: Math.max(0, livePosition - liveFileStart) }
    : saved?.file;
  const current = tiedChapterIndexAt(starts, ties, position, fileAt);
  const finished = !!saved?.finished && !loaded;
  // The book's own speed: the player's while loaded, else its saved one, else the default.
  const speed = useBookSpeed(at, saved?.playback_speed);
  const percent = percentHeard(position, total, finished);
  const left = timeLeft(position, total, speed)?.seconds ?? 0;
  const place = chapterPlace(titles, starts, position, current);
  // No "Chapter 1 of 1" for an episode without chapters.
  const shownPlace = place && (!episode || place.count > 1) ? place : null;
  const segments = bookScale(starts, total, position, compact ? 60 : undefined, current);
  const pins = bookmarkPins(
    (bookmarks ?? []).map((b) => b.position),
    total,
  );
  const pace = stats ? dailyPace(stats.days) : null;
  const finishOn =
    pace && left > 0 ? formatDayMonth(estimatedFinish(left, pace, new Date())) : null;

  const work = bookMetaWork(meta, metaEnabled);
  const characters = work?.characters ?? [];
  // Characters met so far, gated exactly like the book page's Characters tab.
  const met = splitCharacters(
    characters,
    listeningProgressFor({ chapterStarts: starts, position, finished: !!saved?.finished }),
  ).visible.length;
  const hasStory = (work?.recaps?.length ?? 0) > 0;

  const title = bookTitle(book?.title, path);
  const seriesPosition = book ? bookSeriesNumber(book) : '';
  const series = book?.series
    ? seriesPosition
      ? t('home.now.seriesBook', { series: book.series, position: seriesPosition })
      : book.series
    : '';
  const eyebrow = compact
    ? series || book?.author || ''
    : [t('home.continueListening'), series].filter(Boolean).join(' · ');

  const onResume = () =>
    void play(at, { toggle: true, viaBookPage: true }).catch((e: unknown) => {
      console.warn('[home] resume failed', e);
      playFailedToast(e, t('home.now.resumeFailed'));
    });
  const resumeLabel = playing
    ? t('home.now.pause')
    : shownPlace
      ? resumeChapterLabel(t, shownPlace)
      : t('home.now.resume');
  // "Ch. 13 of 25" beside a title "Chapter 12" contradicts it: then the count alone.
  const placeCount = !place
    ? ''
    : contradictedTitle(place)
      ? t('home.now.countOf', { chapter: place.number, total: place.count })
      : compact
        ? t('home.now.chapterShort', { chapter: place.number, total: place.count })
        : t('home.now.chapterOf', { chapter: place.number, total: place.count });

  const cover = (
    <AnimatedPressable
      onPress={() => openBook(at.connectionId, libraryId, path)}
      accessibilityRole="button"
      accessibilityLabel={t('home.now.openBook', { title })}
      // Stacked (large text), the cover keeps its own width instead of the column's.
      className={large ? 'self-start' : undefined}
    >
      <BookCover
        connectionId={at.connectionId}
        libraryId={libraryId}
        path={path}
        coverVersion={saved?.cover_version ?? book?.cover_version}
        width={compact ? 108 : 220}
        title={title}
        author={book?.author}
        shadow="lg"
      />
    </AnimatedPressable>
  );

  // Under large text the chip and the chapter's name stack: beside the chip a one-word name
  // broke mid-word ("Epilogu / e") at Android's 2.0 with the largest display size.
  const chapterLine = shownPlace ? (
    <View
      testID="now-card-chapter"
      className={large ? 'items-start gap-1.5' : 'flex-row items-center gap-2.5'}
    >
      <View className="rounded-md bg-muted px-[7px] py-0.5">
        <Text variant="mono" className="text-muted-foreground">
          {placeCount}
        </Text>
      </View>
      <Text
        variant="label"
        className={cn('text-[15px] web:text-[0.9375rem]', !large && 'min-w-0 flex-1')}
        numberOfLines={linesFor(1, large)}
      >
        {chapterLabel({ title: shownPlace.title, index: shownPlace.number - 1 }, t)}
      </Text>
    </View>
  ) : null;

  const statsRow = (
    <View
      testID="now-card-figures"
      className={cn('mt-1 flex-row flex-wrap gap-x-[22px] gap-y-2', holdFigures && 'opacity-0')}
      accessibilityElementsHidden={holdFigures}
      importantForAccessibility={holdFigures ? 'no-hide-descendants' : 'auto'}
      aria-hidden={holdFigures}
    >
      <Stat
        value={`${percent}%`}
        label={t(episode ? 'home.now.throughEpisode' : 'home.now.through')}
      />
      {left > 0 ? <Stat value={formatDuration(left)} label={timeLeftLabel(t, speed)} /> : null}
      {finishOn ? <Stat value={finishOn} label={t('home.now.finishPace')} /> : null}
    </View>
  );

  const resumeButton = unplayable ? (
    <View className={compact ? 'w-full gap-1.5' : 'gap-1.5'}>
      <Button
        size="lg"
        variant="outline"
        icon={episode ? 'play' : 'download'}
        title={episode ? resumeLabel : t('home.now.notDownloaded')}
        disabled
        accessibilityHint={unplayableHint}
        className={compact ? 'w-full' : 'self-start'}
      />
      <Text variant="caption">{unplayableHint}</Text>
    </View>
  ) : (
    <Button
      size="lg"
      icon={playing ? 'pause' : 'play'}
      title={resumeLabel}
      onPress={onResume}
      className={compact ? 'w-full' : undefined}
    />
  );
  // Compact: full width, and tall enough to wrap a long label.
  const companionClass = compact ? 'h-auto min-h-[46px] w-full px-3 py-2.5' : undefined;
  const companion = [
    characters.length > 0 ? (
      <Button
        key="who"
        size="lg"
        variant="outline"
        icon="users"
        onPress={() => openBook(at.connectionId, libraryId, path, 'characters')}
        accessibilityLabel={t('home.now.whosWhoLabel', { count: met })}
        className={companionClass}
      >
        <Text className="shrink">{t('home.now.whosWho')}</Text>
        <Text className="text-muted-foreground" style={tabularNums}>
          {met}
        </Text>
      </Button>
    ) : null,
    hasStory ? (
      <Button
        key="story"
        size="lg"
        variant={compact ? 'outline' : 'ghost'}
        icon="book-open"
        onPress={() => openBook(at.connectionId, libraryId, path, 'recaps')}
        className={companionClass}
      >
        <Text className="shrink">{t('home.now.storySoFar')}</Text>
      </Button>
    ) : null,
  ].filter(Boolean);

  return (
    <View
      testID="now-card"
      accessibilityLabel={t('home.continueListening')}
      ref={ref}
      onLayout={onLayout}
      className={
        compact
          ? 'relative gap-4 overflow-hidden rounded-[22px] border border-border bg-card p-[18px]'
          : 'relative flex-row gap-8 overflow-hidden rounded-sheet border border-border bg-card p-7'
      }
    >
      <CoverWash color={book?.cover_color} variant="card" />
      {compact ? (
        <>
          <View className={large ? 'gap-3.5' : 'flex-row items-center gap-3.5'}>
            {cover}
            <View className={large ? 'gap-1.5' : 'min-w-0 flex-1 gap-1.5'}>
              {eyebrow ? (
                <Text
                  variant="eyebrow"
                  className="text-[10.5px] web:text-[0.65625rem]"
                  numberOfLines={linesFor(2, large)}
                >
                  {eyebrow}
                </Text>
              ) : null}
              <Text
                variant="display"
                className="text-display-24 leading-display-26"
                numberOfLines={linesFor(3, large)}
              >
                {title}
              </Text>
            </View>
          </View>
          {chapterLine}
          <BookScale segments={segments} pins={pins} percent={percent} episode={episode} />
          {statsRow}
          <View className="gap-2">
            {resumeButton}
            {companion.length > 0 ? <View className="gap-2">{companion}</View> : null}
          </View>
        </>
      ) : (
        <>
          {cover}
          <View className="min-w-0 flex-1 gap-2.5">
            {eyebrow ? (
              <Text variant="eyebrow" numberOfLines={2}>
                {eyebrow}
              </Text>
            ) : null}
            <Text
              variant="display"
              className="text-display-36 leading-display-38 tracking-tighter"
              numberOfLines={3}
            >
              {title}
            </Text>
            {chapterLine}
            <BookScale segments={segments} pins={pins} percent={percent} episode={episode} />
            {statsRow}
            <View className="mt-auto flex-row flex-wrap gap-2 pt-2">
              {resumeButton}
              {companion}
            </View>
          </View>
        </>
      )}
    </View>
  );
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <View>
      <Text className="font-display text-lg tracking-tight text-foreground" style={tabularNums}>
        {value}
      </Text>
      <Text variant="caption">{label}</Text>
    </View>
  );
}

/** "1.25×", as the player writes speeds. */

/** The Now card's shape while Home's progress loads, so nothing shifts when it lands. */
export function NowCardSkeleton() {
  const phone = useLayout() === 'phone';
  return phone ? (
    <Skeleton className="h-[380px] w-full rounded-[22px]" />
  ) : (
    <Skeleton className="h-[278px] w-full rounded-sheet" />
  );
}

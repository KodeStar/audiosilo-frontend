import { useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import {
  qk,
  type SourcedFavourite,
  type SourcedProgress,
  useAllProgressAll,
  useCapabilitiesAll,
  useFavouritesAll,
  useLibrariesAll,
  useRecentAll,
} from '@/api/hooks';
import { isSignedOutError } from '@/api/client';
import { firstOffline, useReachability } from '@/api/reachability';
import { SignInAgainState, useSignedOutConnections } from '@/components/layout/sign-in-again';
import { profileName } from '@/components/profiles/profiles-model';
import { HouseRow } from '@/components/house/house-row';
import { libraryBooksHref } from '@/components/library/books/books-view';
import { CoverTile, useServerFlag } from '@/components/library/cover-tile';
import { libraryModeHref } from '@/components/library/library-modes';
import { FirstScreenCovers } from '@/components/library/first-screen-covers';
import { ShelfRow } from '@/components/library/shelf-row';
import { UpcomingRail } from '@/components/upcoming/upcoming-rail';
import { useMiniPlayerInset } from '@/components/player/mini-player';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { contentKey, contentKeyOf } from '@/lib/content-key';
import { useDeviceOnline } from '@/lib/device-online';
import type { MergedBook } from '@/lib/dedup';
import { useLocale } from '@/i18n/locale';
import { formatRelative } from '@/lib/format';
import { useLayout } from '@/lib/layout';
import { offlineState, useUnreadAll } from '@/lib/offline-state';
import { bookTitle } from '@/lib/paths';
import { useDelayed } from '@/lib/use-delayed';
import { useMinuteClock } from '@/lib/use-now';
import type { PlayerModule } from '@/modules/registry';
import { flushQueue } from '@/playback/progress-sync';
import { flushReadingQueue } from '@/reader/reading-progress';
import { usePlayer } from '@/playback/store';
import { useActiveProfile, useProfileConnections } from '@/stores/profiles';
import { useSession } from '@/stores/session';

import { ProgressTile } from './book-title';
import { Greeting } from './greeting';
import {
  type BookAt,
  bookRowTest,
  heroBeside,
  nextCandidates,
  nextInSeriesItems,
  pickNowBook,
  progressAt,
  smartShelves,
  splitProgress,
} from './home-model';
import { HomeSection } from './home-section';
import { ModuleRails } from './module-rails';
import { NewEpisodesRail } from './new-episodes-rail';
import { NowEmpty, NowError, NowOffline } from './home-states';
import { usePlayableHere } from './use-playable-here';
import { NextInSeriesRow, ShelfSkeleton } from './next-in-series';
import { NowCard, NowCardSkeleton } from './now-card';
import { PreviouslyOnCard } from './previously-on';
import { SmartShelves } from './smart-shelves';
import { ThisWeekCard } from './this-week-card';
import { useNarratorShelf } from './use-narrator-shelf';
import { useNextInSeries } from './use-next-in-series';
import { useSyncPill } from './use-sync-pill';

/** Recently added / finished / favourites on Home; the rest live on their own pages. */
const SHELF_LIMIT = 15;
/** How long Next in your series waits for its answers before it shows a skeleton. */
export const NEXT_SKELETON_DELAY_MS = 300;

const progressKey = (p: SourcedProgress) => contentKeyOf(progressAt(p));
const bookKey = (b: MergedBook) => contentKey(b.connectionId, b.library_id, b.rel_path);
const favouriteKey = (f: SourcedFavourite) => contentKey(f.connectionId, f.library_id, f.path);

/**
 * Home (STYLEGUIDE section 2, the Stacks Home): the greeting, the Now card (with This
 * week beside it on a desktop), Continue listening, This week (tablet and phone), Next in
 * your series, Coming up in your series (`UpcomingRail`), New episodes, smart shelves, then Recently added, Favourites and Recently
 * finished. Aggregated across every signed-in server; each book keeps its own. An active
 * module's rails (`src/modules/registry.ts`, none yet) follow Next in your series;
 * `modules` is the list to choose from (the registry; tests pass a fake).
 */
export function HomeScreen({ modules }: { modules?: readonly PlayerModule[] } = {}) {
  const { t } = useTranslation();
  const layout = useLayout();
  const desktop = layout === 'desktop';
  const paddingBottom = useMiniPlayerInset();
  const qc = useQueryClient();

  // The person listening: their servers (Phase 8 profiles).
  const connections = useProfileConnections();
  const profile = useActiveProfile();
  const defaultCid = useSession((s) => s.defaultConnectionId);
  const user = useSession((s) => s.user);
  const {
    progress,
    isLoading,
    offline: progressOffline,
    error,
    refused,
    unreadError,
    failed: progressFailed,
    retry: retryProgress,
  } = useAllProgressAll();
  const deviceOnline = useDeviceOnline();
  const recent = useRecentAll();
  const { favourites } = useFavouritesAll();
  const np = usePlayer((s) => s.nowPlaying);

  // "Added this week" is counted from when Home opened.
  const [mountedAt] = useState(Date.now);

  // Replay any saves captured while offline (each entry routes to its own server), the
  // ebook reader's places included.
  useEffect(() => {
    void flushQueue();
    void flushReadingQueue();
  }, []);

  const { inProgress, finished } = useMemo(() => splitProgress(progress), [progress]);
  const loaded: BookAt | null = np
    ? { connectionId: np.connectionId, libraryId: np.libraryId, path: np.path }
    : null;
  const playable = usePlayableHere();
  const nowAt = pickNowBook(loaded, inProgress, playable);
  const nowKey = nowAt ? contentKeyOf(nowAt) : null;
  const nowSaved = nowKey ? progress.find((p) => progressKey(p) === nowKey) : undefined;
  const continuing = inProgress.filter((p) => progressKey(p) !== nowKey);

  // Episodes (Bridge 2d-1) lead the Now card and Continue listening like any book, but
  // the book shelves below hold books only, and `/next` is never asked about one.
  const { isBook, pending } = bookRowTest(useLibrariesAll().groups);
  const bookInProgress = inProgress.filter((p) => isBook(progressAt(p)));
  const bookFinished = finished.filter((p) => isBook(progressAt(p)));
  // Rows whose server's libraries are still loading are held back until they are known
  // to be books; meanwhile the shelves they would fill keep their place with a skeleton.
  const heldInProgress = inProgress.some((p) => pending(progressAt(p)));
  const heldFinished = finished.some((p) => pending(progressAt(p)));
  // Next in your series holds only for a row whose server answers `/next`, read from its
  // flags: a held row is no candidate yet, so `next.supported` can't tell while all are held.
  const caps = useCapabilitiesAll();
  const heldForNext = (at: BookAt) => pending(at) && !!caps[at.connectionId]?.next_book;
  const heldNext =
    inProgress.some((p) => heldForNext(progressAt(p))) ||
    finished.some((p) => heldForNext(progressAt(p))) ||
    (!!nowAt && heldForNext(nowAt));

  const next = useNextInSeries(
    nextCandidates(nowAt && isBook(nowAt) ? nowAt : null, bookInProgress, bookFinished),
  );
  // A next book already on Home (on the Now card, in progress or finished) isn't news.
  const skipNext = new Set(progress.filter((p) => p.finished || p.position > 0).map(progressKey));
  if (nowKey) skipNext.add(nowKey);
  const nextItems = nextInSeriesItems(next.answers, skipNext).filter(
    (item) => item.kind !== 'book' || isBook(item),
  );
  // Its ghosts are not offered again by Coming up in your series, just below (fe#204).
  const nextGhostWorks = new Set(nextItems.flatMap((i) => (i.kind === 'ghost' ? [i.work.id] : [])));

  const narrator = useNarratorShelf(defaultCid, bookInProgress);
  const shelves = smartShelves({
    inProgress: bookInProgress,
    recent: recent.books,
    narrator,
    now: mountedAt,
  });
  // The smart shelves hold their place only when the held rows could make them appear.
  const heldShelves =
    shelves.length === 0 &&
    heldInProgress &&
    smartShelves({
      inProgress: inProgress.filter((p) => isBook(progressAt(p)) || pending(progressAt(p))),
      recent: recent.books,
      narrator,
      now: mountedAt,
    }).length > 0;

  const newest = progress[0];
  const sync = useSyncPill(
    newest ? { at: newest.updated_at, connectionId: newest.connectionId } : undefined,
  );
  const serverLabel = useServerFlag();

  // A refused sign-in (a 401) shows ONE sign-in state, in the Now card's place, with the
  // Reconnect action; the shelves below show no Retry of their own for it (#124). It names
  // the server whose progress read was refused, not the first signed out (fe#147).
  const signedOut = useSignedOutConnections().find((c) => refused.includes(c.id));
  // A server of several that is not answering, named on the greeting's servers pill.
  const down = useReachability((s) => firstOffline(connections, s.online)?.name);
  const progressRefused = isSignedOutError(error) && !!signedOut;
  // The one offline rule (`offlineState`): the progress waits for the network or failed
  // without one, else it failed with one (the server's trouble: Retry). Failed with nothing
  // kept (`unreadError`, as `failed` below counts it): a server whose rows are kept and
  // only their re-read failed did answer, so with no book to show the hero is the empty
  // state, not an error.
  const unread = offlineState({
    waiting: progressOffline,
    failed: !!unreadError,
    deviceOnline,
  });
  // One server of several failed while another answered: the error is that server's, not
  // the whole card's (fe#271).
  const failedServer =
    connections.length > 1 && progressFailed.length === 1
      ? connections.find((c) => c.id === progressFailed[0])?.name
      : undefined;
  // Recently added offline is no error with a Retry: the shelf waits with the rest of the
  // page, which says it is offline once (fe#271).
  const recentUnread = useUnreadAll({
    rows: recent.books,
    offline: recent.offline,
    error: recent.unreadError,
  });
  const recentRefused = isSignedOutError(recent.unreadError);

  // This week stands beside the Now card only where the page column is wide enough for
  // both: a desktop window with the Up next drawer open is narrower than its class says.
  // Until the column is measured, a desktop assumes the room (the common case). Only the
  // answer is kept, so a resize renders Home again only when it changes (fe#469).
  const [roomBeside, setRoomBeside] = useState(() => heroBeside(0));
  const beside = desktop && roomBeside;

  // Next in your series keeps its place while its answers are on their way, but only once
  // they have taken a moment: on a page load the libraries and `/next` usually answer at
  // once, and a skeleton shown for that moment blinked away when there was no next book.
  const nextWaiting = useDelayed(
    nextItems.length === 0 && (heldNext || (!!next.supported && next.isLoading)),
    NEXT_SKELETON_DELAY_MS,
  );

  // The hero: the Now card, its skeleton while progress first loads, the error when
  // that failed with nothing to show, or the empty state.
  const hero = nowAt ? (
    // The page's largest cover: it loads first.
    <FirstScreenCovers.Provider value>
      <NowCard at={nowAt} saved={nowSaved} playable={playable(nowAt)} />
    </FirstScreenCovers.Provider>
  ) : isLoading ? (
    <NowCardSkeleton />
  ) : progressRefused ? (
    <SignInAgainState connection={signedOut} className={beside ? 'flex-1' : undefined} />
  ) : unread === 'offline' ? (
    // Offline with a server's progress not read yet (paused, or failed when the network
    // went): its rows may hold the Now book, so not "pick something" (another server's
    // finished rows say nothing about it), nor a Retry that cannot work until the network
    // is back.
    <NowOffline fill={beside} />
  ) : unread === 'failed' ? (
    <NowError onRetry={retryProgress} server={failedServer} fill={beside} />
  ) : (
    <NowEmpty fill={beside} />
  );

  const progressTile = (p: SourcedProgress, width: number) => (
    <ProgressTile item={p} width={width} server={serverLabel(p.connectionId)} />
  );

  const recentBooks = recent.books.slice(0, SHELF_LIMIT);
  const favouriteBooks = favourites.filter((f) => f.is_book).slice(0, SHELF_LIMIT);
  const finishedItems = bookFinished.slice(0, SHELF_LIMIT);

  return (
    <View className="flex-1">
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-10 px-4 pt-4 md:pt-6 lg:px-8 lg:pt-9"
        contentContainerStyle={{ paddingBottom }}
      >
        <View
          testID="home-column"
          className="gap-[22px]"
          onLayout={(e) => setRoomBeside(heroBeside(e.nativeEvent.layout.width))}
        >
          <Greeting
            name={profile ? profileName(profile, t) : user?.username}
            sync={sync}
            servers={connections.length}
            down={down}
            offline={!deviceOnline}
          />
          {/* Back on the Now card's book after 12+ days: where they left it. */}
          {nowAt ? <PreviouslyOnCard at={nowAt} saved={nowSaved} /> : null}
          {/* A desktop too narrow for both stacks This week under the Now card (the
              column's own gap). One tree either way: the first measure often narrows it,
              and a remount would cancel This week's reads in flight and ask them again. */}
          {desktop ? (
            <View
              testID={beside ? 'home-hero-beside' : undefined}
              className={beside ? 'flex-row items-stretch gap-5' : 'gap-[22px]'}
            >
              <View className={beside ? 'min-w-0 flex-1' : undefined}>{hero}</View>
              <ThisWeekCard className={beside ? 'w-[300px]' : undefined} />
            </View>
          ) : (
            hero
          )}
        </View>

        {continuing.length > 0 || (isLoading && progress.length === 0) ? (
          <HomeSection
            title={t('home.continueListening')}
            sub={
              continuing.length > 0
                ? t('home.continueMore', { count: continuing.length })
                : undefined
            }
            action={{
              label: t('home.allInProgress'),
              onPress: () => router.push(libraryBooksHref({ status: 'progress' })),
            }}
          >
            {continuing.length > 0 ? (
              <ShelfRow
                firstScreen
                data={continuing}
                keyExtractor={progressKey}
                renderItem={progressTile}
                accessibilityLabel={t('home.continueListening')}
              />
            ) : (
              <ShelfSkeleton />
            )}
          </HomeSection>
        ) : null}

        {!desktop ? <ThisWeekCard /> : null}

        {nextItems.length > 0 || nextWaiting ? (
          <HomeSection
            title={t('home.next.title')}
            sub={t('home.next.sub')}
            action={{
              label: t('home.next.allSeries'),
              onPress: () => router.push(libraryModeHref('series')),
            }}
          >
            {nextItems.length > 0 ? (
              <NextInSeriesRow items={nextItems} labelFor={serverLabel} />
            ) : (
              <ShelfSkeleton />
            )}
          </HomeSection>
        ) : null}

        {/* Preorders, recent releases and missing volumes in the series held (Track U2):
            nothing while there are none or no server offers it. */}
        <UpcomingRail skipWorks={nextGhostWorks} />

        {/* The latest episodes of the shows followed, not yet started (Bridge 2d-1). */}
        <NewEpisodesRail connections={connections} skip={skipNext} limit={SHELF_LIMIT} />

        <ModuleRails connections={connections} modules={modules} />

        {/* Listening in the house: one section per server where the listener shares and
            someone else does too (renders nothing otherwise). The connections are the
            person listening's (`useProfileConnections`). */}
        <HouseRow connections={connections} />

        {shelves.length > 0 || heldShelves ? (
          <HomeSection title={t('home.smart.title')} sub={t('home.smart.sub')}>
            {shelves.length > 0 ? <SmartShelves shelves={shelves} /> : <ShelfSkeleton />}
          </HomeSection>
        ) : null}

        {recent.isLoading ||
        recent.books.length > 0 ||
        (recentUnread === 'failed' && !recentRefused) ? (
          <HomeSection
            title={t('home.recentlyAdded')}
            sub={connections.length > 1 ? t('home.acrossServers') : undefined}
            action={
              recent.books.length > 0
                ? {
                    label: t('home.seeAll'),
                    onPress: () => router.push(libraryBooksHref({ sort: 'recent' })),
                  }
                : undefined
            }
          >
            {recentBooks.length > 0 ? (
              <ShelfRow
                firstScreen
                data={recentBooks}
                keyExtractor={bookKey}
                accessibilityLabel={t('home.recentlyAdded')}
                renderItem={(b, width) => (
                  <AddedTile book={b} server={serverLabel(b.connectionId)} width={width} />
                )}
              />
            ) : recent.isLoading ? (
              <ShelfSkeleton />
            ) : (
              <View className="flex-row flex-wrap items-center gap-3">
                <Text variant="muted">{t('home.recentError')}</Text>
                <Button
                  title={t('common.retry')}
                  icon="rotate"
                  variant="outline"
                  size="sm"
                  onPress={() => void qc.refetchQueries({ queryKey: qk.recentAll() })}
                />
              </View>
            )}
          </HomeSection>
        ) : null}

        {favouriteBooks.length > 0 ? (
          <HomeSection
            title={t('home.favourites')}
            action={{
              label: t('home.seeAll'),
              onPress: () => router.push('/library/favourites'),
            }}
          >
            <ShelfRow
              data={favouriteBooks}
              keyExtractor={favouriteKey}
              accessibilityLabel={t('home.favourites')}
              renderItem={(f, width) => (
                <CoverTile
                  connectionId={f.connectionId}
                  libraryId={f.library_id}
                  path={f.path}
                  title={bookTitle(f.title, f.path)}
                  author={f.author}
                  caption={f.author}
                  coverVersion={f.cover_version}
                  server={serverLabel(f.connectionId)}
                  width={width}
                />
              )}
            />
          </HomeSection>
        ) : null}

        {finishedItems.length > 0 || heldFinished ? (
          <HomeSection
            title={t('home.recentlyFinished')}
            action={{
              label: t('home.seeAll'),
              onPress: () => router.push('/browse?type=finished'),
            }}
          >
            {finishedItems.length > 0 ? (
              <ShelfRow
                data={finishedItems}
                keyExtractor={progressKey}
                renderItem={progressTile}
                accessibilityLabel={t('home.recentlyFinished')}
              />
            ) : (
              <ShelfSkeleton />
            )}
          </HomeSection>
        ) : null}
      </ScrollView>
    </View>
  );
}

/** A Recently added tile: "Added 5 minutes ago", said in the current language and minute
 * (the shelf's cells are memoized, so the words would otherwise keep their first render's,
 * fe#162). */
function AddedTile({
  book: b,
  server,
  width,
}: {
  book: MergedBook;
  server?: string;
  width: number;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const now = useMinuteClock();
  const added = formatRelative(b.added_at, locale, now);
  return (
    <CoverTile
      connectionId={b.connectionId}
      libraryId={b.library_id}
      path={b.rel_path}
      title={bookTitle(b.title, b.rel_path)}
      book={b}
      author={b.author}
      caption={added ? t('home.added', { when: added }) : b.author}
      coverVersion={b.cover_version}
      server={server}
      width={width}
    />
  );
}

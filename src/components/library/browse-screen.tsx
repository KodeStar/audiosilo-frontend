import { router } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlatList, type ListRenderItem, type ListViewToken, View } from 'react-native';

import { isNotInLibraryError } from '@/api/client';
import { useBrowseInfinite, useLibraries } from '@/api/hooks';
import { useScopedCid } from '@/api/provider';
import type { FsEntry } from '@/api/types';
import { ContentScope } from '@/components/layout/content-scope';
import { NotInLibraryState } from '@/components/layout/not-in-library';
import { ServerAwayLine } from '@/components/layout/server-away';
import { LoadFailedNote } from '@/components/layout/sign-in-again';
import { EntryRow } from '@/components/library/entry-row';
import { useMiniPlayerInset } from '@/components/player/mini-player';
import { BreadCrumbs, pathCrumbs } from '@/components/ui/breadcrumbs';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { RowSurface } from '@/components/ui/row-surface';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Text } from '@/components/ui/text';
import {
  filterEntries,
  groupByLetter,
  presentLetters,
  sectionIndexForLetter,
} from '@/lib/alpha-sections';
import { useUnreadQuery } from '@/lib/offline-state';
import { useServerAway } from '@/lib/server-away';
import { idParam, libraryHref, pathLeaf, segmentsToPath } from '@/lib/paths';
import { useRouteParams } from '@/lib/route-params';
import { recallScroll, rememberScroll, scrollKey } from '@/lib/scroll-memory';
import { useLargeText } from '@/lib/text-scale';
import { useLatestRef } from '@/lib/use-latest';
import { usePageTitle } from '@/lib/use-page-title';

import { AzRail } from './books/az-rail';

// Show the filter box + A–Z rail only once a folder is big enough to need them.
const NARROW_THRESHOLD = 25;
// Stable across renders (FlatList rejects a changing viewability config).
const VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 10 };
// Fixed row heights drive getItemLayout, so the A–Z rail can jump to an exact
// offset (a folder/file row is EntryRow's min-h-[3.5rem]=56 + my-1=8). Not under large
// text: a row then takes the height its words need (fixed heights overlapped them), and
// the rail and the scroll memory go by row index (`scrollToIndex`).
const HEADER_H = 48;
const ENTRY_H = 64;

/** A flattened browse row: a letter divider or a filesystem entry. */
type Row = { type: 'header'; letter: string } | { type: 'entry'; entry: FsEntry };

/** Row-shaped loading placeholders that mirror the EntryRow surface, so the list
 * fades in over its own silhouette instead of a centered spinner. */
function BrowseSkeleton() {
  return (
    <View className="px-4 pt-2 lg:px-8">
      {Array.from({ length: 8 }).map((_, i) => (
        <RowSurface key={i} className="my-1 h-14 flex-row items-center gap-3 px-3">
          <Skeleton className="h-10 w-10 rounded-lg" />
          <View className="flex-1 gap-2">
            <Skeleton className="h-3.5 w-1/2 rounded-sm" />
            <Skeleton className="h-3 w-1/3 rounded-sm" />
          </View>
        </RowSurface>
      ))}
    </View>
  );
}

/**
 * Filesystem browse view, shared by the library root (`index.tsx`) and the
 * nested catch-all (`[...path].tsx`). The optional `path` param is absent at the
 * root and a segment array once the user drills into folders.
 *
 * The whole folder is fetched (page-by-page) and rendered in a virtualized
 * `FlatList` grouped into first-letter sections, so a library root with thousands
 * of author folders stays fast and fully reachable. Large folders get a type-to-
 * filter box and an A–Z jump rail; the folder-vs-file distinction stays clear from
 * each row's pink-folder / blue-book icon.
 *
 * Scopes to the route's OWN `?connection=` (local param, reliable on a cold deep link);
 * the body consumes it via `useScopedCid()`, so it's a child of `<ContentScope>`.
 */
export function BrowseScreen() {
  return (
    <ContentScope>
      <BrowseRoute />
    </ContentScope>
  );
}

/** A link with no positive library id (`/library/abc`) asks the server nothing and shows
 * the not-in-library state (frontend#129). */
function BrowseRoute() {
  const { libraryId } = useRouteParams<{ libraryId?: string }>();
  if (idParam(libraryId) === null) return <NotInLibraryState kind="folder" />;
  return <BrowseContent />;
}

function BrowseContent() {
  const { t } = useTranslation();
  const { libraryId: libraryIdParam, path: pathParam } = useRouteParams<{
    libraryId: string;
    path?: string | string[];
  }>();
  const libraryId = Number(libraryIdParam);
  const path = segmentsToPath(pathParam);
  // The connection rides in the `?connection=` query param; the `(app)` layout publishes
  // it as the scope, so browse/scroll/hrefs all resolve to that server (not the default).
  const cid = useScopedCid();

  const { data: libraries } = useLibraries();
  const browse = useBrowseInfinite(libraryId, path);
  const { data, isLoading, error, refetch, fetchNextPage, hasNextPage, isFetchingNextPage } =
    browse;
  // The folder waits for the network, or failed without one: not an empty folder, and no
  // Retry can work.
  const offline = useUnreadQuery(browse) === 'offline';
  // Its server isn't answering (fe#603): the page says so with no Retry and loads again by
  // itself once the server answers; a folder read before keeps its last listing meanwhile.
  const away = useServerAway(cid, error);
  const keptAway = away && data !== undefined;
  const paddingBottom = useMiniPlayerInset();
  const large = useLargeText();

  const [query, setQuery] = useState('');

  // A folder reached again is often a fresh screen (see scroll-memory); restore the
  // last position ourselves. We remember the top visible row index rather than a
  // pixel offset, which is reliable on a virtualized list.
  const listRef = useRef<FlatList<Row>>(null);
  const restoredRef = useRef(false);
  const key = scrollKey(cid, libraryId, path);
  const keyRef = useRef(key);
  useEffect(() => {
    keyRef.current = key;
  }, [key]);

  // Pull every page so the filter + rail operate on the complete folder.
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const entries = useMemo(() => data?.pages.flatMap((p) => p.entries) ?? [], [data]);
  const total = data?.pages[0]?.total ?? entries.length;
  const showTools = total > NARROW_THRESHOLD;

  const sections = useMemo(
    () => groupByLetter(filterEntries(entries, showTools ? query : '')),
    [entries, query, showTools],
  );
  const present = useMemo(() => presentLetters(sections), [sections]);

  // Flatten sections into rows; record each section's header row index (the A–Z
  // rail's scroll target) and the cumulative pixel offset of every row (so
  // getItemLayout - and thus the rail jump - is exact).
  const { rows, headerRows, offsets } = useMemo(() => {
    const rows: Row[] = [];
    const headerRows: number[] = [];
    const offsets: number[] = [];
    let y = 0;
    for (const s of sections) {
      headerRows.push(rows.length);
      offsets.push(y);
      rows.push({ type: 'header', letter: s.letter });
      y += HEADER_H;
      for (const e of s.data) {
        offsets.push(y);
        rows.push({ type: 'entry', entry: e });
        y += ENTRY_H;
      }
    }
    return { rows, headerRows, offsets };
  }, [sections]);

  const getItemLayout = (_: ArrayLike<Row> | null | undefined, index: number) => ({
    length: rows[index]?.type === 'header' ? HEADER_H : ENTRY_H,
    offset: offsets[index] ?? 0,
    index,
  });

  const libraryName =
    libraries?.find((l) => l.id === libraryId)?.name ?? t('library.browse.fallbackName');
  usePageTitle(path ? pathLeaf(path) : libraryName);
  const crumbs = pathCrumbs(libraryName, path, (sub) =>
    router.push(libraryHref(cid, libraryId, sub)),
  );

  const onViewableItemsChanged = useCallback((info: { viewableItems: ListViewToken[] }) => {
    const idxs = info.viewableItems.map((v) => v.index).filter((i): i is number => i != null);
    if (idxs.length) rememberScroll(keyRef.current, Math.min(...idxs));
  }, []);

  // Scrolls to a row by its index (large text: no fixed offsets). Often a frame or a retry
  // after it was asked for, when the filter or a refetch may have taken the row away:
  // `scrollToIndex` throws on an index the list no longer has, so that one is let go.
  const rowCount = useLatestRef(rows.length);
  const scrollToRow = useCallback(
    (index: number) => {
      if (index < 0 || index >= rowCount.current) return;
      listRef.current?.scrollToIndex({ index, animated: false });
    },
    [rowCount],
  );

  // Re-apply the saved row index once the list has rows to scroll to.
  useEffect(() => {
    if (restoredRef.current || rows.length === 0) return;
    restoredRef.current = true;
    const saved = recallScroll(key);
    if (saved > 0) {
      const index = Math.min(saved, rows.length - 1);
      const offset = offsets[index] ?? 0;
      requestAnimationFrame(() =>
        large ? scrollToRow(index) : listRef.current?.scrollToOffset({ offset, animated: false }),
      );
    }
  }, [rows.length, key, offsets, large, scrollToRow]);

  const jumpToLetter = (letter: string) => {
    const sectionIdx = sectionIndexForLetter(sections, letter);
    if (sectionIdx < 0) return;
    const index = headerRows[sectionIdx];
    const offset = offsets[index];
    if (offset == null) return;
    if (large) scrollToRow(index);
    else listRef.current?.scrollToOffset({ offset, animated: false });
  };

  // Large text (no getItemLayout): a row not laid out yet can't be scrolled to by index.
  // Go near it by the rows measured so far, then try again once that part has laid out.
  const onScrollToIndexFailed = (info: { index: number; averageItemLength: number }) => {
    listRef.current?.scrollToOffset({
      offset: info.averageItemLength * info.index,
      animated: false,
    });
    setTimeout(() => scrollToRow(info.index), 50);
  };

  const renderItem: ListRenderItem<Row> = ({ item }) =>
    item.type === 'header' ? (
      // Background matches the page (bg-background) so the sticky header
      // occludes scrolled rows without showing as a distinct block.
      <View
        style={large ? { minHeight: HEADER_H } : { height: HEADER_H }}
        className="justify-end bg-background px-4 pb-2 lg:px-8"
      >
        <Text variant="eyebrow">{item.letter}</Text>
      </View>
    ) : (
      <View style={large ? undefined : { height: ENTRY_H }} className="px-4 lg:px-8">
        <EntryRow entry={item.entry} connectionId={cid} libraryId={libraryId} />
      </View>
    );

  // Two distinct empty variants: filtered-to-nothing vs a genuinely empty folder.
  const noMatches = showTools && query.trim().length > 0;

  return (
    <View className="flex-1">
      {crumbs.length > 1 || showTools ? (
        <View className="px-4 pt-4 lg:px-8">
          {crumbs.length > 1 ? <BreadCrumbs crumbs={crumbs} /> : null}
          {showTools ? (
            <Input
              containerClassName={crumbs.length > 1 ? 'mb-4 mt-3' : 'mb-4'}
              placeholder={t('library.browse.filterPlaceholder')}
              value={query}
              onChangeText={setQuery}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
            />
          ) : null}
        </View>
      ) : null}

      {isLoading ? <BrowseSkeleton /> : null}
      {keptAway ? (
        <ServerAwayLine cid={cid} className="mx-4 mb-2 mt-2 lg:mx-8" />
      ) : !error && !offline ? null : isNotInLibraryError(error) ? (
        <NotInLibraryState kind="folder" />
      ) : (
        <LoadFailedNote
          cid={cid}
          message={t('library.browse.openError')}
          onRetry={() => refetch()}
          className="mx-4 lg:mx-8"
          offline={offline ? t('common.offlinePage') : undefined}
          away={away}
        />
      )}

      {!isLoading && (keptAway || (!error && !offline)) ? (
        <View className="flex-1 flex-row">
          <FlatList
            ref={listRef}
            testID="browse-list"
            className="flex-1"
            data={rows}
            keyExtractor={(item) => (item.type === 'header' ? `#${item.letter}` : item.entry.path)}
            renderItem={renderItem}
            getItemLayout={large ? undefined : getItemLayout}
            onScrollToIndexFailed={onScrollToIndexFailed}
            stickyHeaderIndices={headerRows}
            contentContainerStyle={{ paddingBottom }}
            onViewableItemsChanged={onViewableItemsChanged}
            viewabilityConfig={VIEWABILITY_CONFIG}
            ListEmptyComponent={
              noMatches ? (
                <EmptyState
                  icon="search"
                  title={t('library.browse.noMatches')}
                  hint={t('library.browse.noMatchesHint')}
                />
              ) : (
                <EmptyState
                  icon="folder"
                  title={t('library.browse.empty')}
                  hint={t('library.browse.emptyHint')}
                />
              )
            }
            ListFooterComponent={
              isFetchingNextPage ? (
                <View className="py-4">
                  <Spinner center />
                </View>
              ) : undefined
            }
          />

          {showTools && present.size > 1 ? (
            // A top gap clears the filter box, and the list's bottom inset keeps the
            // last letters above the floating mini player.
            <View style={{ paddingTop: 12, paddingBottom }} className="pr-2">
              <AzRail present={present} onJump={jumpToLetter} />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

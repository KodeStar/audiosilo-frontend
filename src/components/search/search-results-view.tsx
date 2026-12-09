import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, View } from 'react-native';

import { type MergedBook, useLibrariesAll, useProgressLookup } from '@/api/hooks';
import { useApis } from '@/api/provider';
import { useReachability } from '@/api/reachability';
import { OfflineState } from '@/components/layout/offline-state';
import { ServerRefusals } from '@/components/layout/server-refusal-state';
import { roleLabelKey } from '@/components/library/book-meta';
import { CoverTileSkeleton } from '@/components/library/cover-grid';
import { gridMetrics } from '@/components/library/cover-layout';
import { CoverTile, useServerFlag } from '@/components/library/cover-tile';
import { CaptionLink } from '@/components/player/companion/companion-pieces';
import { PersonChip } from '@/components/series/person-chip';
import { SeriesCard } from '@/components/series/series-card';
import type { ProgressLookup } from '@/components/series/series-model';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { ErrorNote } from '@/components/ui/query-state';
import { FOCUS_RING_OFFSET_CLASS, Text } from '@/components/ui/text';
import { contentKey } from '@/lib/content-key';
import { useDeviceOnline } from '@/lib/device-online';
import { useLayout } from '@/lib/layout';
import { isPodcastLibrary } from '@/lib/library-kind';
import { useOpen } from '@/lib/open';
import { bookTitle } from '@/lib/paths';
import { cn } from '@/lib/utils';
import { tabularNums } from '@/theme/tabular-nums';
import { useThemeColors } from '@/theme/use-theme-colors';

import { Highlighted } from './highlighted';
import { HiddenStrip } from './hidden-strip';
import { NameToken } from './name-token';
import {
  alsoOnServers,
  characterCredits,
  type CharacterHit,
  type NamedHit,
  type PersonHit,
  type SeriesHit,
} from './search-model';
import type { GroupState, SearchResults } from './use-search';

/** Book tiles shown before "Show all": two rows (at least six). */
const BOOK_ROWS = 2;
/** Series, people and characters shown before "Show all". */
const NAMED_PREVIEW = 8;

/**
 * Search's results for a (debounced) query, grouped as the Stacks prototype does: a
 * results line, Books (a cover grid, deduplicated across servers), Series, People
 * (authors and narrators), Characters (only the ones the listener has met; the rest a
 * count). Each group shows its own loading and error state, so one failing group never
 * hides another. Opening any result remembers the query (`onOpened`).
 */
export function SearchResultsView({
  query,
  results,
  pending,
  onOpened,
}: {
  query: string;
  results: SearchResults;
  /** The field has changed since `query`: the results are about to be replaced. */
  pending: boolean;
  onOpened: () => void;
}) {
  const { t } = useTranslation();
  const apis = useApis();
  const online = useReachability((s) => s.online);
  const offline = apis.filter((a) => online[a.connection.id] === false);
  const deviceOnline = useDeviceOnline();
  const { progressOf } = useProgressLookup();
  // Search asks the servers' book search, which never looks in a podcast library
  // (server#666): with one connected, "nothing called" would not be true.
  const { libraries } = useLibrariesAll();
  const podcastNames = [...new Set(libraries.filter(isPodcastLibrary).map((l) => l.name))];
  const r = results;
  const settled = r.settled && !pending;

  // No server could be asked: none is answering, or the device has no network (the app
  // holds its requests then, so they neither load nor fail: nothing found is not "nothing
  // called that", fe#179).
  if (apis.length > 0 && (!deviceOnline || offline.length === apis.length) && r.total === 0) {
    return <OfflineState hint={t('search.offlineHint')} />;
  }

  const people = [
    ...r.authors.map((hit) => ({ hit, kind: 'author' as const })),
    ...r.narrators.map((hit) => ({ hit, kind: 'narrator' as const })),
  ];
  const peopleCount = people.length;
  const nothing =
    settled &&
    r.total === 0 &&
    r.refusals.length === 0 &&
    r.characters.hidden === 0 &&
    !r.booksState.isError &&
    !r.peopleState.isError &&
    !r.charactersState.isError;
  // The heading counts the servers searched: one that isn't answering is named below it
  // instead (CONNECT-15).
  const servers = apis
    .filter((a) => online[a.connection.id] !== false)
    .map((a) => a.connection.name);
  const downNames = offline.map((a) => a.connection.name);

  return (
    <View className="gap-8 pt-1">
      {nothing ? null : settled ? (
        <Text variant="muted" accessibilityLiveRegion="polite" style={tabularNums}>
          {r.booksCapped
            ? servers.length > 1
              ? t('search.resultsAcrossMore', {
                  total: r.total,
                  query,
                  servers: servers.join(' + '),
                })
              : t('search.resultsForMore', { total: r.total, query })
            : servers.length > 1
              ? t('search.resultsAcross', { count: r.total, query, servers: servers.join(' + ') })
              : t('search.resultsFor', { count: r.total, query })}
        </Text>
      ) : (
        <Text variant="muted" accessibilityLiveRegion="polite">
          {t('search.searching')}
        </Text>
      )}
      {offline.length > 0 && offline.length < apis.length ? (
        <Text variant="caption">
          {deviceOnline
            ? t('search.notAnswering', { count: downNames.length, servers: downNames.join(', ') })
            : t('search.someOffline', { servers: downNames.join(', ') })}
        </Text>
      ) : null}

      {nothing ? (
        <EmptyState
          icon="search"
          title={
            podcastNames.length > 0
              ? t('search.noBooksTitle', { query })
              : t('search.noMatchesTitle', { query })
          }
          hint={
            podcastNames.length > 0
              ? t('search.noPodcastsHint', {
                  tab: t('nav.library'),
                  library: podcastNames.join(', '),
                })
              : t('search.noMatchesHint')
          }
          className="py-8"
        />
      ) : null}
      <ServerRefusals refusals={r.refusals} />

      <BooksGroup
        books={r.books}
        capped={r.booksCapped}
        state={r.booksState}
        loading={(pending || r.booksState.isLoading) && r.books.length === 0}
        onOpened={onOpened}
      />

      {r.series.length > 0 ? (
        <Group title={t('search.groups.series')} count={r.series.length}>
          <Preview items={r.series} limit={NAMED_PREVIEW} label={t('search.groups.series')}>
            {(items) => (
              <View className="flex-row flex-wrap gap-3">
                {items.map((s) => (
                  <SeriesResult
                    key={`${s.source.connectionId}:${s.source.libraryId}:${s.name}`}
                    hit={s}
                    query={query}
                    progressOf={progressOf}
                    onOpened={onOpened}
                  />
                ))}
              </View>
            )}
          </Preview>
        </Group>
      ) : null}

      {peopleCount > 0 ? (
        <Group title={t('search.groups.people')} count={peopleCount}>
          <Preview items={people} limit={NAMED_PREVIEW} label={t('search.groups.people')}>
            {(items) => (
              <View className="flex-row flex-wrap gap-2.5">
                {items.map(({ hit, kind }) => (
                  <PersonResult
                    key={`${kind}:${hit.name}`}
                    hit={hit}
                    kind={kind}
                    query={query}
                    onOpened={onOpened}
                  />
                ))}
              </View>
            )}
          </Preview>
        </Group>
      ) : null}
      <GroupError state={r.peopleState} message={t('search.peopleFailed')} />

      {r.characters.hits.length > 0 || r.characters.hidden > 0 ? (
        <Group
          title={t('search.groups.characters')}
          count={r.characters.hits.length || undefined}
          sub={t('search.charactersSub')}
        >
          <Preview
            items={r.characters.hits}
            limit={NAMED_PREVIEW}
            label={t('search.groups.characters')}
          >
            {(items) => (
              <View className="max-w-[640px] gap-2">
                {items.map((c) => (
                  <CharacterRow key={c.key} hit={c} query={query} onOpened={onOpened} />
                ))}
                <CharacterCredits hits={items} />
              </View>
            )}
          </Preview>
          {r.characters.hidden > 0 ? (
            <HiddenStrip label={t('search.hiddenCharacters', { count: r.characters.hidden })} />
          ) : null}
        </Group>
      ) : null}
      <GroupError state={r.charactersState} message={t('search.charactersFailed')} />
    </View>
  );
}

/** The credits of the character rows on screen, each linking its work's page and its
 * licence; several name the book each credits, since they read alike. */
function CharacterCredits({ hits }: { hits: readonly CharacterHit[] }) {
  const { t } = useTranslation();
  const credits = characterCredits(hits);
  return credits.map((a) => (
    <View
      key={`${a.credit}|${a.license}|${a.source_url}`}
      className="flex-row flex-wrap items-center gap-x-1.5"
    >
      <CaptionLink
        text={[credits.length > 1 ? a.bookTitle : '', a.credit].filter(Boolean).join(' · ')}
        url={a.source_url}
        label={(credit) => t('player.companion.creditSource', { credit })}
        textClassName="text-subtle-foreground"
      />
      {a.license ? (
        <>
          <Text variant="caption" className="text-subtle-foreground">
            ·
          </Text>
          <CaptionLink
            text={a.license}
            url={a.license_url}
            label={(licence) => t('player.companion.licence', { licence })}
            textClassName="text-subtle-foreground"
          />
        </>
      ) : null}
    </View>
  ));
}

/** A results group: a heading with its count (and a quiet sub line), then the body. */
function Group({
  title,
  count,
  sub,
  children,
}: {
  title: string;
  count?: number | string;
  sub?: string;
  children: React.ReactNode;
}) {
  return (
    <View className="gap-3" role="group" aria-label={title}>
      <View className="flex-row flex-wrap items-baseline gap-x-2.5">
        <Text variant="heading" role="heading">
          {title}
        </Text>
        {count !== undefined ? (
          <Text variant="caption" style={tabularNums}>
            {count}
          </Text>
        ) : null}
        {sub ? <Text variant="caption">{sub}</Text> : null}
      </View>
      {children}
    </View>
  );
}

/** The first `limit` items, then a "Show all N" toggle (`showLabel` in its place when the
 * items are not all there are). */
function Preview<T>({
  items,
  limit,
  label,
  showLabel,
  children,
}: {
  items: T[];
  limit: number;
  label: string;
  showLabel?: string;
  children: (items: T[]) => React.ReactNode;
}) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, limit);
  const showAll = showLabel ?? t('search.showAll', { count: items.length });
  return (
    <>
      {children(shown)}
      {items.length > limit ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          title={all ? t('search.showFewer') : showAll}
          accessibilityLabel={all ? `${t('search.showFewer')}, ${label}` : `${showAll}, ${label}`}
          onPress={() => setAll((v) => !v)}
        />
      ) : null}
    </>
  );
}

/** A group's failure: what went wrong and Retry, under whatever else did arrive. */
function GroupError({ state, message }: { state: GroupState; message: string }) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  if (!state.isError || state.isLoading) return null;
  return (
    <View className="flex-row flex-wrap items-center gap-3">
      <Icon name="circle-exclamation" size={16} color={themed.destructive} />
      <Text variant="muted" className="shrink">
        {message}
      </Text>
      <Button variant="outline" size="sm" title={t('common.retry')} onPress={state.retry} />
    </View>
  );
}

// --- Books -----------------------------------------------------------------------

function BooksGroup({
  books,
  capped,
  state,
  loading,
  onOpened,
}: {
  books: MergedBook[];
  /** A server listed as many as Search asks for: there may be more (fe#615). */
  capped: boolean;
  state: GroupState;
  /** Nothing to show yet, and an answer is on its way. */
  loading: boolean;
  onOpened: () => void;
}) {
  const { t } = useTranslation();
  const layout = useLayout();
  const [width, setWidth] = useState(0);
  const { columns, tile, columnGap, rowGap } = gridMetrics(width, layout);

  if (!loading && books.length === 0) {
    return state.isError ? (
      <ErrorNote message={t('search.booksFailed')} onRetry={state.retry} />
    ) : null;
  }
  return (
    <Group
      title={t('search.groups.books')}
      count={loading ? undefined : capped ? `${books.length}+` : books.length}
    >
      <Preview
        items={books}
        limit={Math.max(6, columns * BOOK_ROWS)}
        label={t('search.groups.books')}
        showLabel={capped ? t('search.showFirst', { shown: books.length }) : undefined}
      >
        {(shown) => (
          <View
            testID="search-books"
            onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
            className="flex-row flex-wrap"
            style={{ columnGap, rowGap }}
          >
            {width === 0
              ? null
              : loading
                ? Array.from({ length: columns }).map((_, i) => (
                    <CoverTileSkeleton key={i} width={tile} />
                  ))
                : shown.map((b) => (
                    <BookTile
                      key={contentKey(b.connectionId, b.library_id, b.rel_path)}
                      book={b}
                      width={tile}
                      onOpened={onOpened}
                    />
                  ))}
          </View>
        )}
      </Preview>
      <GroupError state={state} message={t('search.booksPartial')} />
    </Group>
  );
}

function BookTile({
  book,
  width,
  onOpened,
}: {
  book: MergedBook;
  width: number;
  onOpened: () => void;
}) {
  const { t } = useTranslation();
  const { openBook } = useOpen();
  const serverFlag = useServerFlag();
  const title = bookTitle(book.title, book.rel_path);
  const also = book.also.length
    ? t('search.alsoOn', { servers: book.also.map((a) => a.connectionName).join(', ') })
    : book.other_locations?.length
      ? t('search.alsoIn', {
          libraries: book.other_locations.map((l) => l.library_name).join(', '),
        })
      : undefined;
  return (
    <CoverTile
      connectionId={book.connectionId}
      libraryId={book.library_id}
      path={book.rel_path}
      title={title}
      book={book}
      author={book.author}
      caption={also ?? book.author}
      coverVersion={book.cover_version}
      width={width}
      server={serverFlag(book.connectionId)}
      onPress={() => {
        onOpened();
        openBook(book.connectionId, book.library_id, book.rel_path);
      }}
    />
  );
}

// --- Series, people, characters ---------------------------------------------------

/** "Hearthside · Also on Maya's Shelf": where a person or series lives, when it isn't
 * only the one server. */
function useWhere(hit: NamedHit<object>) {
  const { t } = useTranslation();
  const many = useApis().length > 1;
  const others = alsoOnServers(hit);
  if (!many) return undefined;
  return [
    hit.source.connectionName,
    others.length ? t('search.alsoOn', { servers: others.join(', ') }) : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** A series result: the Library's series card (its mini shelf fetches the series' books
 * once the card shows, so only the results on screen ask), with the match in bold. */
function SeriesResult({
  hit,
  query,
  progressOf,
  onOpened,
}: {
  hit: SeriesHit;
  query: string;
  progressOf: ProgressLookup;
  onOpened: () => void;
}) {
  const { t } = useTranslation();
  const where = useWhere(hit);
  return (
    // The prototype's `repeat(auto-fill, minmax(300px, 1fr))`, near enough: a lone card
    // doesn't stretch across a desktop page.
    <View style={{ flexBasis: 300, maxWidth: 520 }} className="grow">
      <SeriesCard
        series={hit}
        connectionId={hit.source.connectionId}
        connectionName={hit.source.connectionName}
        libraryId={hit.source.libraryId}
        progressOf={progressOf}
        heading={<Highlighted text={hit.name} query={query} numberOfLines={2} display />}
        kindLabel={t('search.seriesRole')}
        where={where}
        onOpened={onOpened}
      />
    </View>
  );
}

function PersonResult({
  hit,
  kind,
  query,
  onOpened,
}: {
  hit: PersonHit;
  kind: 'author' | 'narrator';
  query: string;
  onOpened: () => void;
}) {
  const { t } = useTranslation();
  const { openAuthor, openNarrator } = useOpen();
  const where = useWhere(hit);
  const role = kind === 'author' ? t('search.roleAuthor') : t('search.roleNarrator');
  const books = t('search.bookCount', { count: hit.books });
  return (
    <PersonChip
      name={hit.name}
      kind={kind}
      label={<Highlighted text={hit.name} query={query} />}
      caption={role}
      accessibilityRole="button"
      accessibilityLabel={[hit.name, role, books, where].filter(Boolean).join(', ')}
      onPress={() => {
        onOpened();
        (kind === 'author' ? openAuthor : openNarrator)(
          hit.source.connectionId,
          hit.source.libraryId,
          hit.name,
        );
      }}
    />
  );
}

function CharacterRow({
  hit,
  query,
  onOpened,
}: {
  hit: CharacterHit;
  query: string;
  onOpened: () => void;
}) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const { openBook } = useOpen();
  const roleKey = roleLabelKey(hit.role);
  const line = [roleKey ? t(roleKey) : null, hit.bookTitle].filter(Boolean).join(' · ');
  return (
    <Pressable
      onPress={() => {
        onOpened();
        openBook(hit.connectionId, hit.libraryId, hit.path);
      }}
      accessibilityRole="button"
      accessibilityLabel={[hit.name, line].join(', ')}
      className={cn(
        'min-h-[64px] flex-row items-center gap-3 rounded-menu border border-border bg-card p-3 active:bg-accent',
        Platform.select({
          web: `cursor-pointer transition-colors hover:bg-accent ${FOCUS_RING_OFFSET_CLASS}`,
        }),
      )}
    >
      <NameToken name={hit.name} kind="character" size={40} />
      <View className="min-w-0 flex-1 gap-0.5">
        <Highlighted text={hit.name} query={query} />
        <Text variant="caption" numberOfLines={1}>
          {line}
        </Text>
      </View>
      <Icon name="chevron-right" size={16} color={themed.subtleForeground} />
    </Pressable>
  );
}

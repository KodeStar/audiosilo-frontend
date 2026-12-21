import type { TFunction } from 'i18next';
import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, View } from 'react-native';
import { serverRefusalState } from '@/components/layout/server-refusal-state';
import type { UseQueryResult } from '@tanstack/react-query';

import { useLibraryBooks, useProgressLookup } from '@/api/hooks';
import type { PeopleList, PersonCount } from '@/api/types';
import { OfflineState } from '@/components/layout/offline-state';
import { BookCover } from '@/components/library/book-cover';
import { Skeleton } from '@/components/ui/skeleton';
import { FOCUS_RING_OFFSET_CLASS, Text } from '@/components/ui/text';
import { formatDuration } from '@/lib/format';
import { useLayout } from '@/lib/layout';
import { useUnreadQuery } from '@/lib/offline-state';
import { useOpen } from '@/lib/open';
import { useLargeText } from '@/lib/text-scale';
import { cn } from '@/lib/utils';
import { tabularNums } from '@/theme/tabular-nums';

import { CardGrid } from './card-grid';
import { EmptyShelf } from './empty-shelf';
import { Portrait } from './portrait';
import type { ProgressLookup } from './series-model';

export type PersonKind = 'author' | 'narrator';

const FAN = 4;
const FAN_COVER = 34;
const SKELETON = [0, 1, 2, 3, 4, 5, 6, 7];

const CARD = cn(
  'items-center gap-2.5 rounded-[18px] border border-border bg-card px-3.5 pb-[18px] pt-[22px]',
  Platform.select({
    web: `cursor-pointer transition-colors hover:border-border-strong ${FOCUS_RING_OFFSET_CLASS}`,
  }),
);

/** "4 books · 31h 20m": a person's line. */
function personLine(p: PersonCount, t: TFunction): string {
  return [t('people.books', { count: p.books }), formatDuration(p.duration)]
    .filter(Boolean)
    .join(' · ');
}

/**
 * The Library tab's Authors or Narrators mode for the selected library: a portrait card
 * per person (name, books and length, a small fan of their covers), A-Z heads on a long
 * list, each opening the person's page; and a note for the books with no name in that
 * field (the server counts them, but an empty filter can't list them). Only offered with
 * `browse_people`.
 */
export function PeopleMode({
  kind,
  connectionId,
  libraryId,
  list,
}: {
  kind: PersonKind;
  connectionId: string;
  libraryId: number;
  /** `useAuthors` or `useNarrators` for the library. */
  list: Pick<UseQueryResult<PeopleList>, 'data' | 'isPending' | 'isPaused' | 'error' | 'refetch'>;
}) {
  const { t } = useTranslation();
  const phone = useLayout() === 'phone';
  const { progressOf } = useProgressLookup();
  // Under large text one card a row on a phone (and wider cards elsewhere): in two
  // columns at Android's 2.0 a name broke mid-word ("Brando / n Sand...", fe#267).
  const large = useLargeText();
  const minWidth = large ? 264 : 176;
  const phoneColumns = large ? 1 : 2;
  const unread = useUnreadQuery(list);

  // Before the skeleton: a list held for the network stays pending (`useUnreadQuery`).
  if (unread === 'offline') return <OfflineState hint={t('common.offlineList')} />;
  if (list.isPending) {
    return (
      <CardGrid
        testID="people-mode-loading"
        data={SKELETON}
        keyExtractor={String}
        renderItem={() => <PersonCardSkeleton size={phone ? 72 : 86} />}
        minWidth={minWidth}
        phoneColumns={phoneColumns}
      />
    );
  }
  if (!list.data) {
    const refused = serverRefusalState(list.error, connectionId);
    if (refused) return refused;
    return (
      <EmptyShelf
        title={t('people.errorTitle')}
        hint={t('series.error.hint')}
        action={{ label: t('common.retry'), icon: 'rotate', onPress: () => void list.refetch() }}
      />
    );
  }
  const { people, unknown } = list.data;
  if (people.length === 0) {
    return (
      <EmptyShelf
        title={kind === 'author' ? t('people.emptyAuthors') : t('people.emptyNarrators')}
        hint={t('people.emptyHint')}
        action={{
          label: t('series.mode.emptyAction'),
          onPress: () => router.setParams({ mode: undefined }),
        }}
      />
    );
  }
  return (
    <CardGrid
      data={people}
      keyExtractor={(p) => p.name}
      name={(p) => p.name}
      minWidth={minWidth}
      phoneColumns={phoneColumns}
      renderItem={(p) => (
        <PersonCard
          person={p}
          kind={kind}
          connectionId={connectionId}
          libraryId={libraryId}
          progressOf={progressOf}
          size={phone ? 72 : 86}
        />
      )}
      ListFooterComponent={
        unknown > 0 ? (
          <Text variant="caption" className="pb-4" style={tabularNums}>
            {kind === 'author'
              ? t('people.unknownAuthor', { count: unknown })
              : t('people.unknownNarrator', { count: unknown })}
          </Text>
        ) : null
      }
    />
  );
}

/** One person's card. Its cover fan reads the first page of their books, fetched when
 * the card first shows; the finished count comes from the same page. */
function PersonCard({
  person,
  kind,
  connectionId,
  libraryId,
  progressOf,
  size,
}: {
  person: PersonCount;
  kind: PersonKind;
  connectionId: string;
  libraryId: number;
  progressOf: ProgressLookup;
  size: number;
}) {
  const { t } = useTranslation();
  const { openAuthor, openNarrator } = useOpen();
  const books = useLibraryBooks(
    libraryId,
    kind === 'author' ? { author: person.name } : { narrator: person.name },
    connectionId,
  ).data?.pages[0]?.books;
  const finished =
    books?.filter((b) => progressOf(connectionId, b.library_id, b.rel_path)?.finished).length ?? 0;
  const line = [personLine(person, t), finished ? t('people.finished', { count: finished }) : '']
    .filter(Boolean)
    .join(' · ');
  const open = kind === 'author' ? openAuthor : openNarrator;
  // Under large text a name wraps (two lines, not "..."), and loses its tight tracking,
  // which clipped its first glyph on Android at that size.
  const large = useLargeText();
  return (
    <Pressable
      onPress={() => open(connectionId, libraryId, person.name)}
      accessibilityRole="button"
      accessibilityLabel={`${person.name}, ${line}`}
      className={CARD}
    >
      <Portrait name={person.name} kind={kind} size={size} connectionId={connectionId} />
      <View className="w-full items-center gap-0.5">
        <Text
          className={cn(
            'text-center font-display text-[15px] web:text-[0.9375rem] text-foreground',
            !large && 'tracking-tight',
          )}
          numberOfLines={large ? 2 : 1}
        >
          {person.name}
        </Text>
        <Text variant="caption" className="text-center" numberOfLines={2} style={tabularNums}>
          {line}
        </Text>
      </View>
      <View
        className="h-[38px] flex-row items-center justify-center"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {(books ?? []).slice(0, FAN).map((b, i, all) => (
          <View
            key={b.rel_path}
            style={{
              marginLeft: i === 0 ? 0 : -10,
              transform: [{ rotate: `${(i - (all.length - 1) / 2) * 6}deg` }],
            }}
          >
            <BookCover
              connectionId={connectionId}
              libraryId={b.library_id}
              path={b.rel_path}
              coverVersion={b.cover_version}
              width={FAN_COVER}
            />
          </View>
        ))}
      </View>
    </Pressable>
  );
}

function PersonCardSkeleton({ size }: { size: number }) {
  return (
    <View
      className={CARD}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={{ width: size, height: size }}>
        <Skeleton className="h-full w-full rounded-full" />
      </View>
      <Skeleton className="h-4 w-3/4 rounded-sm" />
      <Skeleton className="h-3 w-1/2 rounded-sm" />
      <View className="h-[38px]" />
    </View>
  );
}

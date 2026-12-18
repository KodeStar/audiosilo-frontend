import { router } from 'expo-router';
import { type ReactNode, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlatList, View } from 'react-native';

import type { HistoryEntry, MyBookmark } from '@/api/types';
import { isDriftBookmark } from '@/components/annotations';
import { OfflineState } from '@/components/layout/offline-state';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import { SegmentedControl } from '@/components/ui/toggle-group';
import { useDeviceOnline } from '@/lib/device-online';
import {
  waitingSessions,
  groupSessions,
  type ListeningSpan,
  toSpan,
} from '@/lib/listening-sessions';
import { useRouteParams } from '@/lib/route-params';
import { useToday } from '@/lib/use-day-label';
import { useWaitingListens } from '@/playback/use-listening-sync';
import type { JournalTab } from '@/lib/paths';
import { cn } from '@/lib/utils';

import { AnnotationsTab } from './annotations-tab';
import { DiaryDayCard, DiarySkeleton } from './diary';
import { groupByDay, matchDrifts } from './diary-model';
import { ExportActions } from './export-actions';
import { parseJournalTab } from './journal-model';
import { mergeNewestFirst, overallStatus, unreadSources } from './merge-model';
import { fetchMoreOf, MoreSpinner, useJournalListProps } from './journal-list';
import { ServerNotes } from './server-notes';
import { useDriftRecords } from './use-drift-records';
import { useJournalExport } from './use-journal-export';
import { type Source, useJournalSources } from './use-journal-sources';

/** The measured widths the page's layout turns on (the Up next drawer can take 300-480
 * of a desktop, so the window size alone can't say). */
const WIDE_MIN = 600;
const EXPORT_INLINE_MIN = 520;

/** Total rows of a list across servers, when every server's list is complete (else
 * undefined: "100" while more pages wait would be a wrong count). */
function completeCount(sources: Source<unknown>[]): number | undefined {
  const able = sources.filter((s) => s.status !== 'unsupported');
  if (able.length === 0 || able.some((s) => s.status !== 'ready' || s.hasNextPage)) {
    return undefined;
  }
  return able.reduce((n, s) => n + s.rows.length, 0);
}

/**
 * The Journal (the You hub's Journal section, `/you?section=journal&tab=`, and the older
 * `/journal?tab=diary|bookmarks|notes` route; Stacks prototype `Journal`): the Diary of
 * every day's listening, and every bookmark and note, on EVERY signed-in server, merged
 * newest first. Each server is asked through its own connection and gated on its own
 * capability; one failing or older server only adds a quiet note above the list.
 * `embedded`: under the phone hub's large title ("Journal") and its segmented control, so
 * the page's own eyebrow and heading are left out (the export and the tabs stay). The tab
 * is the route's own `tab` param in both places.
 */
export function JournalScreen({ embedded = false }: { embedded?: boolean }) {
  const { t } = useTranslation();
  const params = useRouteParams<{ tab?: string }>();
  const tab = parseJournalTab(params.tab);
  const [query, setQuery] = useState('');
  const [width, setWidth] = useState(0);
  // The notes are asked for once a Diary or bookmarks list is in (`overallStatus`: one
  // server's is enough, or every one failed or can't list them), or at once when the Notes
  // tab opens first: the Diary shows none of them, so they never hold up its first list,
  // and the Notes tab still shows its count up front (PLAYER-10). The export reads them on
  // its own.
  const [notesWanted, setNotesWanted] = useState(tab === 'notes');
  const sources = useJournalSources({ notes: notesWanted });
  if (
    !notesWanted &&
    (tab === 'notes' || overallStatus([...sources.history, ...sources.bookmarks]) !== 'loading')
  )
    setNotesWanted(true);
  const exporter = useJournalExport(sources);

  const setTab = (next: JournalTab) =>
    router.setParams({ tab: next === 'diary' ? undefined : next });
  const wide = width >= WIDE_MIN;
  const annotationStatus = overallStatus([...sources.bookmarks, ...sources.notes]);

  const header = (
    <View className="gap-4 pb-4">
      <View
        className={cn(
          width >= EXPORT_INLINE_MIN ? 'flex-row items-end justify-between gap-4' : 'gap-3',
        )}
      >
        {embedded ? null : (
          <View className="shrink gap-1">
            <Text variant="eyebrow">{t('journal.title')}</Text>
            <Text variant="display" accessibilityRole="header">
              {t('journal.heading')}
            </Text>
          </View>
        )}
        {annotationStatus === 'unsupported' ? null : (
          <ExportActions
            compact={width > 0 && width < EXPORT_INLINE_MIN}
            disabled={annotationStatus !== 'ready'}
            preparing={exporter.preparing}
            onRun={(format, action) => void exporter.run(format, action)}
          />
        )}
      </View>
      <View className={cn(wide ? 'flex-row items-center justify-between gap-3' : 'gap-3')}>
        <SegmentedControl
          options={[
            { value: 'diary', label: t('journal.tabs.diary') },
            {
              value: 'bookmarks',
              label: t('journal.tabs.bookmarks'),
              count: completeCount(sources.bookmarks),
            },
            { value: 'notes', label: t('journal.tabs.notes'), count: completeCount(sources.notes) },
          ]}
          value={tab}
          onChange={setTab}
          accessibilityLabel={t('journal.tabs.label')}
          className="self-start"
        />
        {tab === 'diary' ? null : (
          <Input
            value={query}
            onChangeText={setQuery}
            placeholder={t('journal.search.placeholder')}
            accessibilityLabel={t('journal.search.label')}
            autoCorrect={false}
            autoCapitalize="none"
            clearButtonMode="while-editing"
            returnKeyType="search"
            containerClassName={wide ? 'w-[280px]' : 'w-full'}
          />
        )}
      </View>
    </View>
  );

  return (
    <View className="flex-1" onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      {tab === 'diary' ? (
        <DiaryTab
          header={header}
          history={sources.history}
          bookmarks={sources.bookmarks}
          wide={wide}
        />
      ) : (
        <AnnotationsTab
          key={tab}
          kind={tab}
          header={header}
          query={query}
          sources={tab === 'bookmarks' ? sources.bookmarks : sources.notes}
        />
      )}
    </View>
  );
}

function DiaryTab({
  header,
  history,
  bookmarks,
  wide,
}: {
  header: ReactNode;
  history: Source<HistoryEntry>[];
  bookmarks: Source<MyBookmark>[];
  wide: boolean;
}) {
  const { t } = useTranslation();
  const listProps = useJournalListProps();
  const records = useDriftRecords();
  const merged = useMemo(() => mergeNewestFirst(history, (r) => r.ended_at), [history]);
  const spans = useMemo(
    () => merged.rows.map(toSpan).filter((s): s is ListeningSpan => s !== null),
    [merged.rows],
  );
  // This device's listening still waiting to reach its server (fe#208), on the servers
  // listed here, as sessions of their own marked "Waiting to sync" until the server's
  // rows replace them.
  const waiting = useWaitingListens();
  const shown = useMemo(() => new Set(history.map((s) => s.connectionId)), [history]);
  // One row per listening session (the server records a span per pause).
  const recorded = useMemo(() => groupSessions(spans), [spans]);
  const sessions = useMemo(() => {
    const unsent = waitingSessions(
      waiting.filter((w) => shown.has(w.connectionId)),
      spans,
    );
    return unsent.length > 0
      ? [...recorded, ...unsent].sort((a, b) => b.start - a.start)
      : recorded;
  }, [recorded, spans, waiting, shown]);
  const days = useMemo(() => groupByDay(sessions), [sessions]);
  // The sleep timer's bookmarks, from the bookmarks loaded so far, each on the span it
  // ended (`matchDrifts`).
  const drifts = useMemo(() => {
    const all = mergeNewestFirst(bookmarks, (b) => b.created_at).rows;
    return matchDrifts(sessions, all.filter(isDriftBookmark));
  }, [bookmarks, sessions]);
  const today = useToday();
  const status = overallStatus(history);
  const unread = unreadSources(history, useDeviceOnline());
  // A list refused for its sign-in or by a proxy is said by its refusal (`ServerNotes`), as
  // on the annotations tabs: no "couldn't load" card and no Retry that cannot help (fe#461).
  const retryable = history.filter((s) => s.status === 'error' && !s.refusal);

  return (
    <FlatList
      {...listProps}
      testID="journal-list"
      data={days}
      keyExtractor={(d) => String(d.start)}
      ListHeaderComponent={
        <>
          {header}
          <ServerNotes sources={history} kind="history" />
        </>
      }
      ItemSeparatorComponent={() => <View className="h-4" />}
      renderItem={({ item }) => (
        <DiaryDayCard day={item} today={today} wide={wide} drifts={drifts} records={records} />
      )}
      ListEmptyComponent={
        status === 'error' && retryable.length === 0 ? undefined : unread === 'offline' ? (
          // Before the skeleton: a list held for the network stays loading (`unreadSources`).
          <OfflineState variant="card" hint={t('common.offlineList')} />
        ) : status === 'loading' ? (
          <DiarySkeleton />
        ) : status === 'error' ? (
          <EmptyState
            variant="card"
            icon="circle-exclamation"
            title={t('journal.diary.error.title')}
            hint={t('journal.diary.error.hint')}
            action={{
              label: t('common.retry'),
              onPress: () => retryable.forEach((s) => s.refetch()),
            }}
          />
        ) : (
          <EmptyState
            variant="card"
            icon="history"
            title={t('journal.diary.empty.title')}
            hint={t('journal.diary.empty.hint')}
          />
        )
      }
      ListFooterComponent={<MoreSpinner visible={merged.isFetchingMore} />}
      onEndReached={() => fetchMoreOf(history, merged.fetchFrom)}
    />
  );
}

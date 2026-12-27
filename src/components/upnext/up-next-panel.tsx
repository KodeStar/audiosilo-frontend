import { useTranslation } from 'react-i18next';
import { Platform, Pressable, View } from 'react-native';

import { useChapters, useKnownBook } from '@/api/hooks';
import type { QueueEntry } from '@/api/types';
import { OfflineState } from '@/components/layout/offline-state';
import { serverRefusalState } from '@/components/layout/server-refusal-state';
import { SignInAgainState, useSignedOutConnection } from '@/components/layout/sign-in-again';
import { BookCover } from '@/components/library/book-cover';
import { GhostCover } from '@/components/library/ghost-cover';
import { slopTo44 } from '@/components/player/control-pill';
import { usePlayingTimeLeft } from '@/components/player/use-time-left';
import { AnimatedPressable } from '@/components/ui/animated-pressable';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Switch } from '@/components/ui/switch';
import { FOCUS_RING_CLASS, Text } from '@/components/ui/text';
import { chapterLabel, sameTitle } from '@/lib/chapter-label';
import { sameConnection } from '@/lib/connection-id';
import { formatDuration } from '@/lib/format';
import { useLayout } from '@/lib/layout';
import { useOpen } from '@/lib/open';
import { bookTitle } from '@/lib/paths';
import { percentHeard } from '@/lib/progress-view';
import { quietly } from '@/lib/quietly';
import { savedTimeline } from '@/playback/progress-sync';
import { cn } from '@/lib/utils';
import { atShownPlace } from '@/playback/shown-place';
import {
  type NowPlaying,
  selectCurrentChapter,
  selectIsPlaying,
  usePlayer,
} from '@/playback/store';
import { useProfileConnections } from '@/stores/profiles';
import { linesFor, useLargeText } from '@/lib/text-scale';
import { useConnectionName } from '@/stores/session';
import { useSettings } from '@/stores/settings';
import { tabularNums } from '@/theme/tabular-nums';
import { useThemeColors } from '@/theme/use-theme-colors';

import { DropZone } from './drop-zone';
import { entryTitle, QueueList, QueueSkeleton } from './queue-list';
import type { Suggestion } from './up-next-model';
import { usePlayNow, useUpNextData } from './use-up-next';

/** "7h 2m queued" (with the server's name first when signed in to several). `count`
 * undefined: the queue is not read, so the line says nothing of it (the server's name
 * alone, else nothing): not "Nothing queued" over books that are queued (fe#271). */
export function useQueuedLine(
  cid: string | undefined,
  seconds: number,
  count: number | undefined,
): string {
  const { t } = useTranslation();
  const several = useProfileConnections().length > 1;
  const name = useConnectionName(cid);
  if (count === undefined) return several && name ? name : '';
  const amount =
    count === 0 ? t('upnext.nothingQueued') : t('upnext.queued', { time: formatDuration(seconds) });
  return several && name ? `${name} · ${amount}` : amount;
}

/**
 * Up next's content (STYLEGUIDE section 8, "Up next"), shared by the desktop drawer and
 * the tablet/phone sheet: the book playing now, the queue (reorder, play now, remove,
 * Clear with Undo), the drop zone for covers (web desktop), "Continue the series and
 * more", and the auto-play switch. `onNavigate` runs before it opens a page (the sheet
 * closes itself then; the drawer stays).
 */
export function UpNextPanel({
  cid,
  data,
  onNavigate,
}: {
  cid: string;
  data: ReturnType<typeof useUpNextData>;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const desktopWeb = useLayout() === 'desktop' && Platform.OS === 'web';
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const serverName = useConnectionName(cid);
  const { actions } = data;
  const playNow = usePlayNow(cid);
  const { entries } = data;
  const loaded = nowPlaying && sameConnection(nowPlaying.connectionId, cid) ? nowPlaying : null;
  // Its sign-in ended: the sign-in state in place of the load error and its Retry (#124).
  const signedOut = useSignedOutConnection(cid);

  return (
    <View className="pb-2">
      {loaded ? <NowPlayingCard nowPlaying={loaded} /> : null}

      <View className="flex-row items-center justify-between px-2 pb-1.5 pt-1.5">
        <Text variant="eyebrow" style={tabularNums}>
          {entries ? t('upnext.heading', { count: entries.length }) : t('upnext.title')}
        </Text>
        {entries && entries.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            title={t('upnext.clear')}
            accessibilityLabel={t('upnext.clearLabel')}
            disabled={data.busy}
            onPress={() => void data.clear(entries)}
          />
        ) : null}
      </View>

      {signedOut && (data.unread || data.keptOffline || data.error) ? (
        <SignInAgainState connection={signedOut} compact className="mx-1.5 mb-2" />
      ) : data.unread === 'offline' ? (
        <OfflineState className="mb-2" hint={t('common.offlineList')} />
      ) : data.keptOffline ? (
        // Offline, the list kept from before: no Retry can work without a network.
        <View className="mx-1.5 mb-2 flex-row items-center gap-2 rounded-xl bg-muted px-3 py-2.5">
          <Text variant="caption" className="flex-1">
            {t('upnext.offlineKept')}
          </Text>
        </View>
      ) : data.error ? (
        (serverRefusalState(data.error, cid) ?? (
          <View className="mx-1.5 mb-2 flex-row items-center gap-2 rounded-xl bg-muted px-3 py-2.5">
            <Text variant="caption" className="flex-1">
              {entries ? t('upnext.refreshFailed') : t('upnext.loadFailed')}
            </Text>
            <Button
              size="sm"
              variant="outline"
              title={t('common.retry')}
              onPress={() => void data.refetch()}
            />
          </View>
        ))
      ) : null}

      {entries === undefined ? (
        data.isLoading ? (
          <QueueSkeleton />
        ) : null
      ) : entries.length > 0 ? (
        <QueueList
          entries={entries}
          progress={data.progress}
          connectionId={cid}
          onMove={data.move}
          onRemove={(e: QueueEntry) => void actions.unqueue(e.library_id, e.path)}
          onPlay={(e: QueueEntry) => void playNow(e, entryTitle(e))}
          onNavigate={onNavigate}
        />
      ) : desktopWeb ? null : (
        <EmptyQueue />
      )}

      {desktopWeb && entries !== undefined ? (
        <DropZone
          connectionId={cid}
          serverName={serverName}
          empty={entries.length === 0}
          onDrop={(book) => void actions.queue(book.libraryId, book.path)}
        />
      ) : null}

      {data.suggestions.length > 0 ? (
        <View className="pt-4">
          <Text variant="eyebrow" className="px-2 pb-1.5">
            {t('upnext.suggestions')}
          </Text>
          {data.suggestions.map((s) => (
            <SuggestionRow
              key={s.kind === 'ghost' ? `ghost:${s.workId}` : `${s.ref.library_id}:${s.ref.path}`}
              suggestion={s}
              cid={cid}
              serverName={serverName}
              libraryId={loaded?.libraryId}
              episode={!!loaded?.episode}
              onQueue={(lib, path) => void actions.queue(lib, path)}
              onNavigate={onNavigate}
            />
          ))}
        </View>
      ) : null}

      <AutoPlaySwitch episode={!!loaded?.episode} />
    </View>
  );
}

/** Nothing queued (tablet, phone, native): one headline, one sentence. */
function EmptyQueue() {
  const { t } = useTranslation();
  return (
    <View className="mx-1.5 my-1 items-center gap-1 rounded-xl border-[1.5px] border-dashed border-border-strong px-4 py-6">
      <Text variant="label" className="text-center">
        {t('upnext.empty.title')}
      </Text>
      <Text variant="caption" className="text-center">
        {t('upnext.empty.hint')}
      </Text>
    </View>
  );
}

/** The loaded book: cover, title, chapter and time left at the listener's speed, and
 * play/pause. */
function NowPlayingCard({ nowPlaying }: { nowPlaying: NowPlaying }) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const chapter = usePlayer((s) => selectCurrentChapter(atShownPlace(s)));
  const isPlaying = usePlayer(selectIsPlaying);
  const toggle = usePlayer((s) => s.toggle);
  const left = usePlayingTimeLeft();
  // Under large text the lines wrap instead of ending in "..." (fe#267).
  const large = useLargeText();
  const chapterName = chapter ? chapterLabel(chapter, t) : '';
  // The title sits right above: a chapter named the same (an episode's lone chapter, or
  // its first chapter mark) would only say it twice.
  const where = [sameTitle(nowPlaying.title, chapterName) ? '' : chapterName, left]
    .filter(Boolean)
    .join(' · ');
  const cover = (
    <BookCover
      connectionId={nowPlaying.connectionId}
      libraryId={nowPlaying.libraryId}
      path={nowPlaying.path}
      width={48}
      title={nowPlaying.title}
      author={nowPlaying.author}
    />
  );
  const text = (
    <View className={large ? 'gap-0.5' : 'flex-1 gap-0.5'}>
      <Text variant="eyebrow" className="text-[10.5px] web:text-[0.65625rem]">
        {t('upnext.nowPlaying')}
      </Text>
      <Text
        variant="label"
        className="text-[13.5px] web:text-[0.84375rem]"
        numberOfLines={linesFor(1, large)}
      >
        {nowPlaying.title}
      </Text>
      <Text variant="caption" numberOfLines={linesFor(1, large)}>
        {where}
      </Text>
    </View>
  );
  const play = (
    <AnimatedPressable
      onPress={() => quietly(toggle())}
      hitSlop={slopTo44(2.75)}
      accessibilityRole="button"
      accessibilityLabel={isPlaying ? t('player.controls.pause') : t('player.controls.play')}
      className={cn(
        'h-11 w-11 items-center justify-center rounded-full active:bg-accent',
        Platform.select({
          web: `hover:bg-accent ${FOCUS_RING_CLASS}`,
        }),
      )}
    >
      <Icon name={isPlaying ? 'pause' : 'play'} size={16} color={themed.foreground} />
    </AnimatedPressable>
  );
  const card = 'mx-1.5 mb-3 gap-3 rounded-2xl bg-muted p-3';
  // Under large text the card stacks (fe#267): the cover and play/pause on one row, the
  // words full width below, so a long title is not squeezed into a column beside them.
  if (large) {
    return (
      <View className={card}>
        <View testID="upnext-now-row" className="flex-row items-center justify-between gap-3">
          {cover}
          {play}
        </View>
        {text}
      </View>
    );
  }
  return (
    <View testID="upnext-now-row" className={cn(card, 'flex-row items-center')}>
      {cover}
      {text}
      {play}
    </View>
  );
}

/** One "Continue the series and more" row: a book with a + to queue it, or the
 * series' next work this server doesn't have (a ghost that opens the series). */
function SuggestionRow({
  suggestion: s,
  cid,
  serverName,
  libraryId,
  episode,
  onQueue,
  onNavigate,
}: {
  suggestion: Suggestion;
  cid: string;
  serverName: string;
  libraryId: number | undefined;
  /** The loaded item is a podcast episode: the server's next is the show's next episode
   * (server v2.4.0), never "the book after". */
  episode: boolean;
  onQueue: (libraryId: number, path: string) => void;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const { openBook, openSeries } = useOpen();
  const large = useLargeText();
  if (s.kind === 'ghost') {
    return (
      <View className="flex-row items-center gap-2.5 rounded-xl px-1.5 py-2">
        <GhostCover title={s.title} position={s.position} width={44} />
        <View className="flex-1 gap-0.5">
          <Text
            variant="label"
            className="text-[13px] web:text-[0.8125rem]"
            numberOfLines={linesFor(2, large)}
          >
            {serverName
              ? t('upnext.ghost', { title: s.title, server: serverName })
              : t('upnext.ghostNoServer', { title: s.title })}
          </Text>
          {libraryId !== undefined ? (
            <Button
              variant="link"
              size="sm"
              title={t('upnext.seeSeries')}
              onPress={() => {
                onNavigate?.();
                openSeries(cid, libraryId, { work: s.workId });
              }}
              className="self-start"
            />
          ) : null}
        </View>
      </View>
    );
  }
  return (
    <SuggestedBook
      cid={cid}
      suggestion={s}
      episode={episode}
      onOpen={() => {
        onNavigate?.();
        openBook(cid, s.ref.library_id, s.ref.path);
      }}
      onQueue={() => onQueue(s.ref.library_id, s.ref.path)}
    />
  );
}

function SuggestedBook({
  cid,
  suggestion: s,
  episode,
  onOpen,
  onQueue,
}: {
  cid: string;
  suggestion: Exclude<Suggestion, { kind: 'ghost' }>;
  episode: boolean;
  onOpen: () => void;
  onQueue: () => void;
}) {
  const { t } = useTranslation();
  // Offline, a cached list's copy of the book (its `/item` can't answer).
  const { library_id: libraryId, path } = s.ref;
  const book = useKnownBook(libraryId, path, cid);
  const chapters = useChapters(libraryId, path, cid, { enabled: false }).data;
  const coverVersion = s.kind === 'progress' ? s.coverVersion : undefined;
  let reason: string;
  if (s.kind === 'progress') {
    const { position, total } = savedTimeline(s.place, chapters, book?.duration);
    reason = t('upnext.continueAt', { percent: percentHeard(position, total, false) });
  } else {
    reason = s.series
      ? t('upnext.nextInSeries', { series: s.series })
      : t(episode ? 'upnext.nextEpisode' : 'upnext.nextAfter');
  }
  const title = bookTitle(book?.title, path);
  const lines = linesFor(1, useLargeText());
  return (
    <View
      className={cn(
        'flex-row items-center gap-2.5 rounded-xl px-1.5 py-2',
        Platform.select({ web: 'hover:bg-muted' }),
      )}
    >
      <AnimatedPressable
        onPress={onOpen}
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${reason}`}
        className="flex-1 flex-row items-center gap-2.5 rounded-lg"
      >
        <BookCover
          connectionId={cid}
          libraryId={libraryId}
          path={path}
          coverVersion={coverVersion ?? book?.cover_version}
          width={44}
          title={title}
          author={book?.author}
        />
        <View className="flex-1 gap-0.5">
          <Text variant="label" className="text-[13px] web:text-[0.8125rem]" numberOfLines={lines}>
            {title}
          </Text>
          <Text variant="caption" numberOfLines={lines}>
            {reason}
          </Text>
        </View>
      </AnimatedPressable>
      <Button
        variant="outline"
        size="icon"
        icon="plus"
        accessibilityLabel={t('upnext.add', { title })}
        onPress={onQueue}
        className="h-9 w-9"
        hitSlop={slopTo44(2.25)}
      />
    </View>
  );
}

/** The auto-play setting: when a book ends, the first book in Up next plays, else the
 * next in the series (`resolveUpNext`). Worded for an episode while one is loaded: after
 * an episode only Up next's first item plays (`startBookEndWatch`). */
function AutoPlaySwitch({ episode }: { episode: boolean }) {
  const { t } = useTranslation();
  const on = useSettings((s) => s.autoPlayNext);
  const set = useSettings((s) => s.setAutoPlayNext);
  const label = t(episode ? 'upnext.autoPlayEpisode' : 'upnext.autoPlay');
  const hint = t(episode ? 'upnext.autoPlayEpisodeHint' : 'upnext.autoPlayHint');
  return (
    <Pressable
      onPress={() => set(!on)}
      accessible={false}
      className="mt-3 flex-row items-center gap-2.5 px-2 py-2"
    >
      <Switch
        checked={on}
        onCheckedChange={set}
        accessibilityLabel={label}
        accessibilityHint={hint}
      />
      <View className="flex-1">
        <Text className="text-[13px] web:text-[0.8125rem]">{label}</Text>
        <Text variant="caption">{hint}</Text>
      </View>
    </Pressable>
  );
}

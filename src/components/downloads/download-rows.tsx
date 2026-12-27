import type { TFunction } from 'i18next';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, View } from 'react-native';

import { BookCover } from '@/components/library/book-cover';
import { serverFetchLabel } from '@/components/library/download-control';
import { AnimatedPressable } from '@/components/ui/animated-pressable';
import { Button } from '@/components/ui/button';
import { Icon, type IconName } from '@/components/ui/icon';
import { ProgressBar } from '@/components/ui/progress-bar';
import { FOCUS_RING_CLASS, Text } from '@/components/ui/text';
import { bytesToGo, entryBytes } from '@/downloads/downloads-view';
import type { AheadBook, SlotState } from '@/downloads/keep-ahead';
import { failureText } from '@/downloads/failure';
import { useDownloadElsewhere, useDownloadEntry } from '@/downloads/store';
import type { DownloadEntry, DownloadOrigin } from '@/downloads/types';
import { formatBytes } from '@/lib/format';
import { useLayout } from '@/lib/layout';
import { cn } from '@/lib/utils';
import { useNeedsWebTranscode } from '@/playback/transcode-capability';
import { tabularNums } from '@/theme/tabular-nums';
import { useThemeColors } from '@/theme/use-theme-colors';

import type { StorageScope } from './storage-card';

export const COVER = 52;
const percent = (fraction: number) => Math.floor(Math.max(0, Math.min(1, fraction)) * 100);

/** A section of the page: its heading and, beside it, how many or how much. */
export function SectionHead({ title, sub }: { title: string; sub?: string }) {
  return (
    <View className="flex-row flex-wrap items-baseline gap-x-3 gap-y-1">
      <Text variant="heading">{title}</Text>
      {sub ? (
        <Text variant="muted" style={tabularNums}>
          {sub}
        </Text>
      ) : null}
    </View>
  );
}

/** A row of the In progress / Ready offline cards: cover, the text column, an optional
 * status column (beside it on tablet and desktop, under the text on a phone) and the
 * actions. Rows are separated by hairlines, as in the prototype's list cards. */
export function RowFrame({
  cover,
  title,
  meta,
  status,
  actions,
  first,
}: {
  cover: ReactNode;
  title: string;
  meta: string;
  status?: ReactNode;
  actions: ReactNode;
  first: boolean;
}) {
  const phone = useLayout() === 'phone';
  return (
    <View
      className={cn('flex-row items-center gap-3 px-4 py-3', !first && 'border-t border-border')}
    >
      {cover}
      <View className="min-w-0 flex-1 gap-0.5">
        <Text variant="label" numberOfLines={1}>
          {title}
        </Text>
        <Text variant="caption" numberOfLines={1} style={tabularNums}>
          {meta}
        </Text>
        {phone && status ? <View className="mt-1.5 gap-1">{status}</View> : null}
      </View>
      {!phone && status ? <View className="w-56 gap-1 lg:w-64">{status}</View> : null}
      <View className="flex-row items-center gap-1">{actions}</View>
    </View>
  );
}

/** What a row says of a download nobody asked for: the next books and the latest episodes. */
function originMark(t: TFunction, origin: DownloadOrigin | undefined): string | null {
  if (origin === 'keep-ahead') return t('downloads.row.keptAhead');
  return origin === 'episodes' ? t('downloads.row.keptEpisode') : null;
}

export function sizeMeta(
  t: TFunction,
  server: string,
  bytes: number,
  origin?: DownloadOrigin,
): string {
  const parts = [
    originMark(t, origin),
    bytes > 0 ? t('downloads.row.meta', { server, size: formatBytes(bytes) }) : server,
  ];
  return parts.filter(Boolean).join(' · ');
}

/** A download that is running, waiting its turn or failed. */
export function ActiveRow({
  entry: listed,
  server,
  scope,
  first,
  onCancel,
  onRetry,
}: {
  entry: DownloadEntry;
  server: string;
  scope: StorageScope;
  first: boolean;
  onCancel: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const phone = useLayout() === 'phone';
  // The live entry: the page re-renders on status changes only, the row on its progress.
  const entry = useDownloadEntry(listed.connectionId, listed.libraryId, listed.path) ?? listed;
  // Web: another tab of this browser is running it; Cancel asks that tab.
  const elsewhere = useDownloadElsewhere(listed.connectionId, listed.libraryId, listed.path);
  const total = entry.totalBytes > 0 ? entry.totalBytes : entry.manifest.book.size;
  const toGo = bytesToGo(entry);
  const failed = entry.status === 'error';
  // Web: a failed download of a book this browser now plays through the server's
  // transcoder can't be retried (its raw files would not play offline, so the downloads
  // store refuses it): say so, and leave only the way to clear it.
  const transcoded = useNeedsWebTranscode(
    entry.manifest.book,
    entry.manifest.chapters ?? undefined,
    entry.connectionId,
  );
  const retryable = failed && !transcoded;

  const status = failed ? (
    <>
      <View className="flex-row items-center gap-1.5">
        <Icon name="circle-exclamation" size={14} color={themed.destructive} />
        <Text className="font-sans-semibold text-sm text-destructive" style={tabularNums}>
          {t('downloads.row.stoppedAt', { percent: percent(entry.progress) })}
        </Text>
      </View>
      <Text variant="caption">
        {transcoded ? t('downloads.failure.notInBrowser') : failureText(t, entry, server, scope)}
      </Text>
    </>
  ) : entry.status === 'queued' ? (
    // An episode waits for its server to fetch it first (fe#166).
    <Text variant="caption" style={tabularNums}>
      {entry.serverFetch
        ? serverFetchLabel(t, entry.serverFetch.percent)
        : t('downloads.row.queued')}
    </Text>
  ) : (
    <>
      <ProgressBar fraction={entry.progress} minPercent={2} />
      <Text variant="caption" style={tabularNums}>
        {toGo !== null
          ? t('downloads.row.progress', {
              percent: percent(entry.progress),
              size: formatBytes(toGo),
            })
          : t('downloads.row.percent', { percent: percent(entry.progress) })}
      </Text>
    </>
  );

  return (
    <RowFrame
      first={first}
      cover={
        <BookCover
          connectionId={entry.connectionId}
          libraryId={entry.libraryId}
          path={entry.path}
          coverVersion={entry.manifest.book.cover_version}
          width={COVER}
          title={entry.title}
        />
      }
      title={entry.title}
      meta={[
        sizeMeta(t, server, total, entry.origin),
        elsewhere ? t('library.download.otherTab') : null,
      ]
        .filter(Boolean)
        .join(' · ')}
      status={status}
      actions={
        <>
          {retryable ? (
            <RowAction
              variant="outline"
              icon="rotate"
              withIcon
              iconOnly={phone}
              title={t('downloads.row.retry')}
              accessibilityLabel={t('downloads.row.retryLabel', { title: entry.title })}
              onPress={onRetry}
            />
          ) : null}
          <RowAction
            variant="ghost"
            icon="close"
            iconOnly={phone || retryable}
            title={t('downloads.row.cancel')}
            accessibilityLabel={t('downloads.row.cancelLabel', { title: entry.title })}
            onPress={onCancel}
          />
        </>
      }
    />
  );
}

/** A row's small button: its words (with the icon too when `withIcon`), or only its
 * icon (a phone, a failed row's cancel) in a 44 wide square. */
export function RowAction({
  iconOnly,
  withIcon,
  icon,
  title,
  ...button
}: {
  variant: 'outline' | 'ghost';
  icon: IconName;
  iconOnly: boolean;
  withIcon?: boolean;
  title: string;
  accessibilityLabel: string;
  onPress: () => void;
}) {
  return iconOnly ? (
    <Button size="sm" icon={icon} className="w-11 px-0" {...button} />
  ) : (
    <Button size="sm" icon={withIcon ? icon : undefined} title={title} {...button} />
  );
}

/** A book "Keep the next books ready" will download once it can (Wi-Fi, room, its
 * turn). Cancel marks it declined for the session, like cancelling a running one. */
export function PlannedRow({
  book,
  state,
  server,
  first,
  onCancel,
}: {
  book: AheadBook;
  state: Extract<SlotState, 'waiting' | 'no-space' | 'later'>;
  server: string;
  first: boolean;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const phone = useLayout() === 'phone';
  const label =
    state === 'waiting'
      ? t('downloads.row.waitingWifi')
      : state === 'no-space'
        ? t('downloads.row.noSpace')
        : t('downloads.row.queued');
  return (
    <RowFrame
      first={first}
      cover={
        <BookCover
          connectionId={book.connectionId}
          libraryId={book.libraryId}
          path={book.path}
          width={COVER}
          title={book.title}
        />
      }
      title={book.title}
      meta={sizeMeta(t, server, book.size, 'keep-ahead')}
      status={
        <Text variant="caption" className={cn(state === 'no-space' && 'text-warning')}>
          {label}
        </Text>
      }
      actions={
        <RowAction
          variant="ghost"
          icon="close"
          iconOnly={phone}
          title={t('downloads.row.cancel')}
          accessibilityLabel={t('downloads.row.cancelLabel', { title: book.title })}
          onPress={onCancel}
        />
      }
    />
  );
}

/** A book on the device: opens its page; Play starts it (as the old list did); Remove
 * asks first (`onRemove` opens the confirm). Its second line starts with its author, or
 * `byline` (an episode's show). */
export function ReadyRow({
  entry,
  byline,
  progressLabel,
  first,
  onOpen,
  onPlay,
  onRemove,
}: {
  entry: DownloadEntry;
  byline?: string;
  /** "38%", "Not started" or "Finished", when the listener's progress is known. */
  progressLabel?: string;
  first: boolean;
  /** Absent for a download no signed-in account holds ("Not signed in"): it can only go. */
  onOpen?: () => void;
  onPlay?: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const phone = useLayout() === 'phone';
  const size = formatBytes(entryBytes(entry));
  const meta = [
    byline ?? entry.manifest.book.author,
    progressLabel,
    phone ? size : null,
    originMark(t, entry.origin),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <View className={cn('flex-row items-center gap-2 pr-3', !first && 'border-t border-border')}>
      <AnimatedPressable
        onPress={onOpen}
        disabled={!onOpen}
        accessibilityRole={onOpen ? 'button' : 'text'}
        accessibilityLabel={[entry.title, meta].filter(Boolean).join(', ')}
        className={cn(
          'min-w-0 flex-1 flex-row items-center gap-3 py-3 pl-4 active:bg-accent hover:bg-accent',
          Platform.select({
            web: `cursor-pointer ${FOCUS_RING_CLASS}`,
          }),
        )}
      >
        <BookCover
          connectionId={entry.connectionId}
          libraryId={entry.libraryId}
          path={entry.path}
          coverVersion={entry.manifest.book.cover_version}
          width={COVER}
          title={entry.title}
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text variant="label" numberOfLines={1}>
            {entry.title}
          </Text>
          <Text variant="caption" numberOfLines={1} style={tabularNums}>
            {meta}
          </Text>
        </View>
        {phone ? null : (
          <Text variant="muted" className="w-24 text-right" style={tabularNums}>
            {size}
          </Text>
        )}
      </AnimatedPressable>
      {onPlay ? (
        <Button
          variant="ghost"
          size="icon"
          icon="play"
          accessibilityLabel={t('downloads.row.play', { title: entry.title })}
          onPress={onPlay}
        />
      ) : null}
      <Button
        variant="ghost"
        size="icon"
        accessibilityLabel={t('downloads.row.remove', { title: entry.title })}
        onPress={onRemove}
      >
        <Icon name="trash" size={16} color={themed.mutedForeground} />
      </Button>
    </View>
  );
}

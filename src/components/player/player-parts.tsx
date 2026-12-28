import { router } from 'expo-router';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, ScrollView, View } from 'react-native';

import { useCapability, useLibrariesAll } from '@/api/hooks';
import { ConnectionScope } from '@/api/provider';
import type { Book } from '@/api/types';
import { CastButton } from '@/cast/cast-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { HORIZONTAL_SCROLLER } from '@/components/ui/horizontal-scroller';
import { Icon, type IconName } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { ownStop } from '@/components/ui/touch-target';
import { openUpNext } from '@/components/upnext/up-next-store';
import { useUpNextBadge } from '@/components/upnext/use-up-next';
import { sameConnection } from '@/lib/connection-id';
import { formatCount, formatSpeed } from '@/lib/format';
import { pushInShell } from '@/lib/open';
import { bookHref, finishedHref } from '@/lib/paths';
import { percentHeard } from '@/lib/progress-view';
import { linesFor, useLargeText } from '@/lib/text-scale';
import { cn } from '@/lib/utils';
import { selectBookLength, selectBookPosition, selectIsPlaying, usePlayer } from '@/playback/store';
import { useShownPlayer } from '@/playback/use-shown-player';
import { useSession } from '@/stores/session';
import { tabularNums } from '@/theme/tabular-nums';
import { useThemeColors } from '@/theme/use-theme-colors';

import { COMPANION_TAB_LABEL, type CompanionTab } from './companion/companion-model';
import { useTextTab } from './companion/use-text-tab';
import { ControlPill, type PillLook, pillClass, slopTo44 } from './control-pill';
import { useEffectsPill } from './effects-settings';
import { usePlaceSync } from './place-sync';
import { usePlayingTarget } from './playing-target';
import { addBookmarkHere } from './player-shortcuts';
import { usePlayerSheets } from './player-sheets';
import { SeekLockButton } from './seek-lock';
import { playerContext } from './player-view-model';
import { UNDO_CHIP_HEIGHT, UndoChip, useUndoVisible } from './undo-chip';
import type { PlayTarget } from './use-play-book';
import { useSleepPill } from './use-sleep-countdown';
import { usePlayingTimeLeft } from './use-time-left';

/** The header's round buttons: 38.5 pt on native (a 14 pt rem), where `ROUND_SLOP` makes the
 * target 44 pt. On the web 44 px at every text size, like the padlock (`LOCK_SIZE`) and the
 * gaps between them: in rem they doubled with the browser's font, around icons that stay the
 * same size, and left the titles 4 px of a 320 px screen, under the padlock. */
const ROUND = 'h-11 w-11 web:h-[44px] web:w-[44px]';
const ROUND_SLOP = slopTo44(2.75);
/** The padlock's box, px at every text size on every platform. */
const LOCK_SIZE = 44;

/**
 * The full player's top row: minimise on the left; "Playing from <server>" over the
 * book's place in its series (or its library) in the middle; on the right the seek lock's
 * padlock and the overflow menu (View book details, Chapters, View credits, Mark as
 * finished, and Keyboard shortcuts on the web).
 */
export function PlayerHeader({
  book,
  onClose,
  onChapters,
}: {
  book?: Book;
  onClose: () => void;
  onChapters: () => void;
}) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const np = usePlayer((s) => s.nowPlaying);
  const server = useSession(
    (s) => (np && s.connections.find((c) => sameConnection(c.id, np.connectionId))?.name) ?? '',
  );
  const { libraries } = useLibrariesAll();
  const library = libraries.find(
    (l) => !!np && sameConnection(l.connectionId, np.connectionId) && l.id === np.libraryId,
  )?.name;
  const context = playerContext(book, library);
  // Under large text the two lines wrap rather than end in "...". `max-w-full` breaks a word
  // too long for the line there: a browser would let it run on, under the buttons.
  const lines = linesFor(1, useLargeText());
  if (!np) return null;
  const { connectionId, libraryId, path } = np;

  // The credits replace the player (a root route of their own); playback runs on for
  // View credits. The book's page opens in the shell underneath (`pushInShell`): a
  // replace from here stacked a second app shell.
  const goTo = (href: Parameters<typeof router.replace>[0]) => router.replace(href);
  const onMarkFinished = () => {
    // finishBook persists finished, tears down the engine and clears nowPlaying; it
    // returns the finished book's identity.
    const info = usePlayer.getState().finishBook();
    if (info) goTo(finishedHref(info.connectionId, info.libraryId, info.path, true));
  };

  return (
    <View
      testID="player-header"
      className="min-h-14 flex-row items-center gap-2 px-3 py-1 web:gap-[8px]"
    >
      <ControlPill
        onPress={onClose}
        label={t('player.full.minimise')}
        className={ROUND}
        hitSlop={ROUND_SLOP}
      >
        <Icon name="chevron-down" size={22} color={themed.foreground} />
      </ControlPill>
      <View className="min-w-0 flex-1 items-center">
        {server ? (
          <Text
            variant="eyebrow"
            className="max-w-full text-center text-[10.5px] web:text-[0.65625rem]"
            numberOfLines={lines}
          >
            {t('player.full.playingFrom', { server })}
          </Text>
        ) : null}
        {context ? (
          <Text
            variant="label"
            className="max-w-full text-center text-[13px] web:text-[0.8125rem]"
            numberOfLines={lines}
          >
            {context.kind === 'series'
              ? context.position !== undefined
                ? t('player.full.seriesBook', {
                    series: context.series,
                    position: context.position,
                  })
                : context.series
              : context.name}
          </Text>
        ) : null}
      </View>
      <SeekLockButton testID="player-seek-lock" size={LOCK_SIZE} iconSize={19} />
      <DropdownMenu>
        <DropdownMenuTrigger
          accessibilityLabel={t('player.menu.label')}
          className={pillClass('ghost', ROUND)}
          hitSlop={ROUND_SLOP}
          testID="player-menu"
        >
          <Icon name="ellipsis" size={20} color={themed.foreground} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[240px]">
          <DropdownMenuItem
            icon="book-open"
            onPress={() => pushInShell(bookHref(connectionId, libraryId, path))}
          >
            <Text>{t('player.finished.viewDetails')}</Text>
          </DropdownMenuItem>
          <DropdownMenuItem icon="list" onPress={onChapters}>
            <Text>{t('player.chapters.chaptersTitle')}</Text>
          </DropdownMenuItem>
          <DropdownMenuItem
            icon="microphone"
            onPress={() => goTo(finishedHref(connectionId, libraryId, path))}
          >
            <Text>{t('player.menu.viewCredits')}</Text>
          </DropdownMenuItem>
          <DropdownMenuItem icon="circle-check" onPress={onMarkFinished}>
            <Text>{t('library.progressCard.markFinished')}</Text>
          </DropdownMenuItem>
          {Platform.OS === 'web' ? (
            <DropdownMenuItem
              icon="grid"
              onPress={() => usePlayerSheets.getState().openSheet('shortcuts')}
            >
              <Text>{t('player.shortcuts.title')}</Text>
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

/** The percentage heard, in whole percent (a leaf: it redraws when the number moves). */
function usePlayingPercent(): number {
  return useShownPlayer((s) =>
    s.nowPlaying ? percentHeard(selectBookPosition(s), selectBookLength(s), false) : 0,
  );
}

/**
 * The status line under the titles: where the place is kept (`usePlaceSync`, the dock's
 * words), how much of the book is heard and the time left at the book's speed. It
 * becomes the Undo chip while a jump can be undone.
 */
export function PlayerStatusLine() {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const cid = usePlayer((s) => s.nowPlaying?.connectionId ?? '');
  const total = usePlayer((s) => s.nowPlaying?.queue.total ?? 0);
  const episode = usePlayer((s) => !!s.nowPlaying?.episode);
  const playing = usePlayer(selectIsPlaying);
  const undo = useUndoVisible();
  const sync = usePlaceSync(cid, playing);
  const percent = usePlayingPercent();
  const left = usePlayingTimeLeft();
  const large = useLargeText();

  if (undo) {
    return (
      <View
        testID="player-undo-band"
        style={{ minHeight: UNDO_CHIP_HEIGHT }}
        className="items-center justify-center"
      >
        <UndoChip />
      </View>
    );
  }
  const parts = [
    sync?.text ?? '',
    total > 0
      ? t(episode ? 'player.full.percentOfEpisode' : 'player.full.percentOfBook', { percent })
      : '',
    left,
  ].filter(Boolean);
  return (
    <View {...ownStop()} className="min-h-[34px] flex-row items-center justify-center gap-1.5 px-2">
      {sync ? <Icon name={sync.icon} size={13} color={themed.mutedForeground} /> : null}
      <Text
        variant="caption"
        numberOfLines={linesFor(1, large)}
        style={tabularNums}
        className="shrink text-center"
      >
        {parts.join(' · ')}
      </Text>
    </View>
  );
}

/** An action pill's box (the speed, sleep and Up next pills, and Cast): a min height, not a
 * fixed one, so a word at the largest text sizes is not clipped (fe#305). */
const ACTION_PILL_CLASS = 'min-h-11 min-w-[44px] flex-row gap-2 px-3.5 py-1.5';

/** One of the player's action pills: a glyph, an optional word, a full label. */
function Pill({
  icon,
  label,
  text,
  onPress,
  look = 'outline',
  testID,
}: {
  icon?: IconName;
  label: string;
  text?: string;
  onPress: () => void;
  look?: PillLook;
  testID?: string;
}) {
  const themed = useThemeColors();
  const active = look === 'active';
  return (
    <ControlPill
      onPress={onPress}
      look={look}
      label={label}
      testID={testID}
      hitSlop={ROUND_SLOP}
      className={ACTION_PILL_CLASS}
    >
      {icon ? (
        <Icon name={icon} size={17} color={active ? themed.brandInk : themed.foreground} />
      ) : null}
      {text ? (
        <Text
          variant="label"
          className={active ? 'text-brand-ink' : undefined}
          style={tabularNums}
          numberOfLines={1}
        >
          {text}
        </Text>
      ) : null}
    </ControlPill>
  );
}

/** The sleep pill (`useSleepPill`): the moon alone (with "Sleep" where there is room);
 * with a timer, its countdown on brand-soft; "Keep going" once the timer has paused
 * playback. */
function SleepPill({ wide }: { wide: boolean }) {
  const { t } = useTranslation();
  const { active, text, label } = useSleepPill();
  return (
    <Pill
      icon="sleep"
      text={text ?? (wide ? t('player.full.sleep') : undefined)}
      label={label}
      look={active ? 'active' : 'outline'}
      onPress={() => usePlayerSheets.getState().openSheet('sleep')}
      testID="player-sleep"
    />
  );
}

/**
 * The actions under the transport (STYLEGUIDE section 8, "Full player"): speed, sleep,
 * bookmark (one tap, at the current position, with a toast), output (where the device
 * can pick one) and Up next with its count (phone and tablet; a desktop has the drawer).
 * Words beside the glyphs where there is room (`wide`).
 */
export function PlayerActions({ wide, upNext }: { wide: boolean; upNext: boolean }) {
  const { t } = useTranslation();
  const rate = usePlayer((s) => s.rate);
  const canRoutePick = usePlayer((s) => s.canRoutePick);
  const showRoutePicker = usePlayer((s) => s.showRoutePicker);
  const { supported, count } = useUpNextBadge();
  const open = usePlayerSheets((s) => s.openSheet);
  return (
    <View className="flex-row flex-wrap items-center justify-center gap-2">
      <Pill
        text={formatSpeed(rate)}
        label={t('player.full.speedLabel', { speed: formatSpeed(rate) })}
        onPress={() => open('speed')}
        testID="player-speed"
      />
      <SleepPill wide={wide} />
      <Pill
        icon="bookmark"
        text={wide ? t('player.full.bookmark') : undefined}
        label={t('player.shortcuts.bookmark')}
        onPress={() => void addBookmarkHere(t)}
        testID="player-bookmark"
      />
      {canRoutePick ? (
        <Pill
          icon="airplay"
          text={wide ? t('player.full.output') : undefined}
          label={t('player.routePicker.label')}
          onPress={() => void showRoutePicker()}
          testID="player-output"
        />
      ) : null}
      <CastButton
        look="outline"
        className={ACTION_PILL_CLASS}
        hitSlop={ROUND_SLOP}
        testID="player-cast"
      />
      {wide ? <EffectsPill /> : null}
      {upNext && supported === true ? (
        <Pill
          icon="queue"
          text={count > 0 ? formatCount(count) : undefined}
          label={count > 0 ? t('upnext.buttonLabel', { count }) : t('upnext.buttonLabelEmpty')}
          onPress={openUpNext}
          testID="player-upnext"
        />
      ) : null}
    </View>
  );
}

/**
 * Smart Speed / Voice Boost's state (STYLEGUIDE section 8 "Full player": "Saved 2h 11m"
 * Android, "Voice boost" web and iOS), shown only while one is on; it opens the speed sheet, where
 * their switches are. Tablet and desktop only: on a phone the row already holds five
 * pills, and a running sleep countdown would push a sixth onto a second line.
 * The guide's `wave` glyph isn't vendored (adding one needs the FontAwesome generator),
 * so it wears `sparkles`.
 */
function EffectsPill() {
  const effects = useEffectsPill();
  if (!effects) return null;
  return (
    <Pill
      icon="sparkles"
      text={effects.text}
      label={effects.label}
      onPress={() => usePlayerSheets.getState().openSheet('speed')}
      testID="player-effects"
    />
  );
}

/** The companion chips' tabs and glyphs. */
const CHIPS: { tab: CompanionTab; icon: IconName; community: boolean }[] = [
  { tab: 'who', icon: 'users', community: true },
  { tab: 'story', icon: 'book-open', community: true },
  { tab: 'text', icon: 'book', community: false },
  { tab: 'chapters', icon: 'list', community: false },
];

/** The phone's way into the companion: Who's who, Story so far (where the server has
 * community data), Text (while the companion shows its Text tab, `useTextTab`: fe#192) and
 * Chapters, each opening the companion on that tab and named as the companion names its
 * tabs, in its order. One row, centred where it fits and scrolling sideways where it
 * doesn't (a narrow phone, a long translation), so it never wraps the player past the
 * fold. Under large text the player scrolls anyway, and a chip cut off at the edge hides
 * that there is more, so the chips wrap onto centred rows instead (fe#267). */
export function CompanionChips() {
  const cid = usePlayer((s) => s.nowPlaying?.connectionId);
  // An episode (Bridge 2d-1) has no community Who's who or Story so far.
  const episode = usePlayer((s) => !!s.nowPlaying?.episode);
  const metadata = useCapability('metadata', cid) === true && !episode;
  const target = usePlayingTarget();
  const chips = CHIPS.filter((c) => metadata || !c.community);
  const large = useLargeText();
  const items = chips.map((c) =>
    c.tab !== 'text' ? (
      <CompanionChip key={c.tab} tab={c.tab} icon={c.icon} />
    ) : target ? (
      // As the companion's own scope: its Text tab shows with the connection gone too.
      <ConnectionScope key={c.tab} connectionId={target.connectionId} keepWhenGone>
        <TextChip target={target} />
      </ConnectionScope>
    ) : null,
  );
  if (large) {
    return (
      <View
        testID="player-companion-chips"
        className="w-full flex-row flex-wrap justify-center gap-2"
      >
        {items}
      </View>
    );
  }
  return (
    <ScrollView
      horizontal
      testID="player-companion-chips"
      showsHorizontalScrollIndicator={false}
      style={HORIZONTAL_SCROLLER}
      className="w-full"
      contentContainerClassName="grow justify-center gap-2"
    >
      {items}
    </ScrollView>
  );
}

/** The Text chip, while the playing book's companion shows a Text tab. */
function TextChip({ target }: { target: PlayTarget }) {
  return useTextTab(target).shown ? <CompanionChip tab="text" icon="book" /> : null;
}

/** One chip: opens the companion on `tab`. */
function CompanionChip({ tab, icon }: { tab: CompanionTab; icon: IconName }) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const label = t(COMPANION_TAB_LABEL[tab]);
  return (
    <ControlPill
      look="outline"
      label={label}
      onPress={() => usePlayerSheets.getState().openCompanion(tab)}
      hitSlop={ROUND_SLOP}
      className="min-h-11 flex-row gap-1.5 px-3"
      testID={`player-chip-${tab}`}
    >
      <Icon name={icon} size={15} color={themed.foreground} />
      <Text variant="label" numberOfLines={1}>
        {label}
      </Text>
    </ControlPill>
  );
}

/** A calm word under the transport when playback failed (Retry is the play button). */
export function PlayerErrorLine() {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const error = usePlayer((s) => s.snapshot.state === 'error');
  if (!error) return null;
  return (
    <View
      {...ownStop()}
      className="flex-row items-center justify-center gap-1.5"
      accessibilityLiveRegion="polite"
    >
      <Icon name="circle-exclamation" size={13} color={themed.destructive} />
      <Text variant="caption" className="text-destructive">
        {t('player.full.errorLine')}
      </Text>
    </View>
  );
}

/** Children laid out as the main column of the player (centred, capped); `fill` grows it
 * to the height it is given (a phone's column, whose cover takes what is left). */
export function PlayerColumn({
  children,
  maxWidth,
  fill = false,
}: {
  children: ReactNode;
  maxWidth: number;
  fill?: boolean;
}) {
  return (
    <View
      className={cn('w-full items-center gap-4 self-center', fill && 'flex-1')}
      style={{ maxWidth }}
    >
      {children}
    </View>
  );
}

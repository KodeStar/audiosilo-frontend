import { router } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type DimensionValue, type LayoutChangeEvent, Platform, View } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { BookCover } from '@/components/library/book-cover';
import { EpisodeFetchStrip } from '@/components/podcasts/episode-fetch-panel';
import { ChapterProgressLine } from '@/components/player/chapter-progress';
import { usePlayerOnTop } from '@/components/player/player-sheets';
import { pillClass, slopTo44 } from '@/components/player/control-pill';
import { SKIP_PILL_BOX, SkipButton } from '@/components/player/skip-button';
import { PlayButton } from '@/components/player/transport-controls';
import { useSleepCountdown } from '@/components/player/use-sleep-countdown';
import { usePlayingTimeLeft } from '@/components/player/use-time-left';
import { ACCESSORY_SUPPORTED } from '@/components/shell/accessory-support';
import { useChromeEdge, useShellMetrics } from '@/components/shell/shell-metrics';
import { AnimatedPressable } from '@/components/ui/animated-pressable';
import { Icon } from '@/components/ui/icon';
import { FOCUS_RING_CLASS, MINI_TITLE_CLASS, Text } from '@/components/ui/text';
import { chapterLabel, namesTheItem } from '@/lib/chapter-label';
import { useLayout } from '@/lib/layout';
import { quietly } from '@/lib/quietly';
import { cn } from '@/lib/utils';
import { useEpisodeFetch } from '@/playback/episode-fetch';
import { selectCurrentChapter, usePlayer } from '@/playback/store';
import { usePlaceUnread, useShownPlayer } from '@/playback/use-shown-player';
import { useSettings } from '@/stores/settings';
import { tabularNums } from '@/theme/tabular-nums';
import { useThemeColors } from '@/theme/use-theme-colors';

/** The card's height (STYLEGUIDE "Mini player": 56); a minimum, which its words grow
 * past under large text (up to `MINI_TEXT_MAX_SCALE`). */
export const MINI_PLAYER_HEIGHT = 56;
/** How far the card's words follow the text size: chrome over every page, so it grows
 * less than the page does (its stack is measured for the pages' insets). */
export const MINI_TEXT_MAX_SCALE = 2;
/** The gap between the card and the tab bar under it. */
export const MINI_PLAYER_GAP = 6;
/** The base bottom padding the scroll screens already carry (their `p-4`). */
const BASE_CONTENT_PADDING = 16;
/** The cover's side. */
const COVER = 42;
/** The episode fetch strip's card above the mini card (Bridge Phase 2d-1), with its gap:
 * what a scroll screen reserves for it before the card stack has been measured (the strip
 * wraps to more lines at a large font scale, so the measured stack wins once known). */
export const FETCH_STRIP_HEIGHT = 58;

/**
 * Bottom padding a scrollable screen should give its scroll content so the last row
 * clears the floating mini player. The card is absolutely positioned and content
 * scrolls *behind* it, so without this the final items sit underneath it. Returns just
 * the normal base padding when nothing is loaded, on tablet/desktop (the docked player
 * bar sits in the layout, below the page), and in the iOS 26 tab bar accessory (part
 * of the native bar, which the system already insets scroll content for).
 *
 * Once the floating stack (fetch strip and card) has laid out, its measured height is what
 * it reserves (`mini` - `bar`: the gap plus the stack), so a strip that wraps at a large
 * font scale or zoom still clears; the constants only stand in before that first layout.
 */
export function useMiniPlayerInset(): number {
  const loaded = usePlayer((s) => s.nowPlaying != null);
  const fetching = useEpisodeFetch((s) => s.pending !== null);
  // The measured stack (`mini` - `bar`), so a moved bar alone re-renders no consumer.
  const stack = useShellMetrics(({ edges: { mini, bar } }) =>
    mini !== undefined && bar !== undefined ? mini - bar : undefined,
  );
  const phone = useLayout() === 'phone';
  const floating = phone && !ACCESSORY_SUPPORTED;
  if (!floating || (!loaded && !fetching)) return BASE_CONTENT_PADDING;
  if (stack !== undefined) return BASE_CONTENT_PADDING + stack;
  return (
    BASE_CONTENT_PADDING +
    (loaded ? MINI_PLAYER_HEIGHT + MINI_PLAYER_GAP : 0) +
    (fetching ? FETCH_STRIP_HEIGHT : 0)
  );
}

/** The native phone's floating mini player (Android, iOS before 26): ONE card for the
 * whole shell, rendered by the `(app)` layout over NativeTabs rather than once per tab
 * stack (NativeTabs keeps visited tabs alive, so a card per stack meant up to five ticking
 * instances, each replaying its entrance on a tab's first visit). Its bottom edge sits on
 * the native bar's measured top edge (`bar`, published by the tab stacks), so it waits for
 * that first measure rather than flashing over the bar. */
export function FloatingMiniPlayer() {
  const bar = useShellMetrics((s) => s.edges.bar);
  return bar === undefined ? null : <MiniPlayer bottomOffset={bar} />;
}

/**
 * The compact players' second line (the mini card and the iOS accessory pill): the book
 * and its time left at the listener's speed ("The Way of Kings · 22h 27m left at
 * 1.25×"), or with a sleep timer counting down, the countdown first, after the moon
 * ("12:04 · The Way of Kings · ..."). `showTitle: false` drops the book (the heading is
 * already its title: a chapterless book, or a lone chapter that `namesTheItem`). Leaves
 * re-render only when their text changes.
 */
export function MiniPlayerSubtitle({
  title,
  showTitle = true,
  maxFontSizeMultiplier = MINI_TEXT_MAX_SCALE,
}: {
  title: string;
  showTitle?: boolean;
  maxFontSizeMultiplier?: number;
}) {
  const themed = useThemeColors();
  const left = usePlayingTimeLeft();
  const sleep = useSleepCountdown();
  const rest = [showTitle ? title : '', left].filter(Boolean).join(' · ');
  return (
    <View className="flex-row items-center gap-1">
      {sleep ? (
        <View testID="mini-sleep" className="flex-row items-center gap-1">
          <Icon name="sleep" size={11} color={themed.foreground} />
          <Text
            variant="caption"
            className="font-sans-semibold text-foreground"
            style={tabularNums}
            maxFontSizeMultiplier={maxFontSizeMultiplier}
          >
            {rest ? `${sleep} ·` : sleep}
          </Text>
        </View>
      ) : null}
      {rest ? (
        <Text
          variant="caption"
          numberOfLines={1}
          className="flex-1"
          style={tabularNums}
          maxFontSizeMultiplier={maxFontSizeMultiplier}
        >
          {rest}
        </Text>
      ) : null}
    </View>
  );
}

/** The heading the compact players show: the current chapter, else the book's title
 * (also for a lone chapter that `namesTheItem`). */
export function useMiniHeading(): { heading: string; isChapter: boolean } {
  const { t } = useTranslation();
  const title = usePlayer((s) => s.nowPlaying?.title ?? '');
  const chapters = usePlayer((s) => s.nowPlaying?.queue.chapters.length ?? 0);
  const chapter = useShownPlayer(selectCurrentChapter);
  const label = chapter ? chapterLabel(chapter, t) : '';
  return label && !namesTheItem(title, label, chapters)
    ? { heading: label, isChapter: true }
    : { heading: title, isChapter: false };
}

/**
 * The phone mini player card (STYLEGUIDE "Mini player"), shown whenever something is
 * loaded, wherever the native tab bar can't host it (web, Android, iOS before 26 - see
 * `ACCESSORY_SUPPORTED`): a 56 pt card inset 8 from the screen's sides and floating
 * `MINI_PLAYER_GAP` above the tab bar, with the cover, the chapter, the book with its
 * time left (the sleep countdown first while a timer runs), skip back, play/pause
 * (spinner while loading, Retry after an error) and a 2.5 px chapter progress line along
 * its bottom. The cover and text open the full player.
 *
 * `bottomOffset` puts the card's bottom on the bar's top edge within its parent (native:
 * the measured bar edge; web: `100%` of the wrapper around our tab bar). Content scrolls
 * behind it; screens reserve room with `useMiniPlayerInset()`. It publishes its top edge
 * (the bar's, plus the gap and its own height) for the root toasts.
 *
 * While an episode is fetched (Bridge Phase 2d-1) its strip floats in a card of its own
 * above the mini card (or alone, when nothing is loaded).
 */
export function MiniPlayer({ bottomOffset = 0 }: { bottomOffset?: DimensionValue }) {
  const themed = useThemeColors();
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const skipSeconds = usePlayer((s) => s.skipSeconds);
  const unread = usePlaceUnread();
  const skipBackward = useSettings((s) => s.skipBackward);
  const { heading, isChapter } = useMiniHeading();
  const { t } = useTranslation();
  const reduced = useReducedMotion();

  // Slide-up + fade entrance driven off the card's presence transition. The component
  // mounts early and renders null until a book is playing, so anchoring the animation
  // to mount would leave `enter` already at 1 by the time the card actually appears
  // mid-session. Instead reset to 0 and animate to 1 only when `nowPlaying` goes from
  // falsy to truthy - not on track/progress changes.
  const fetching = useEpisodeFetch((s) => s.pending !== null);
  const visible = nowPlaying != null || fetching;
  const onTop = usePlayerOnTop();
  const bar = useShellMetrics((s) => s.edges.bar);
  const [height, setHeight] = useState<number>();
  useChromeEdge(
    'mini',
    visible && bar !== undefined && height !== undefined
      ? bar + MINI_PLAYER_GAP + height
      : undefined,
  );
  const wasVisible = useRef(false);
  const enter = useSharedValue(0);
  useEffect(() => {
    if (visible && !wasVisible.current) {
      enter.value = 0;
      enter.value = withTiming(1, { duration: 220, easing: Easing.out(Easing.cubic) });
    }
    wasVisible.current = visible;
  }, [visible, enter]);
  const entranceStyle = useAnimatedStyle(() => ({
    opacity: enter.value,
    transform: reduced ? [] : [{ translateY: (1 - enter.value) * 16 }],
  }));

  // Nothing under the full player (its per-tick leaves would only redraw behind it). The
  // card itself stays mounted, so coming back does not replay the entrance.
  if (!visible || onTop) return null;

  const strip = (
    <EpisodeFetchStrip
      className={cn(
        'rounded-card border border-border bg-card shadow-overlay',
        nowPlaying && 'mb-1.5',
      )}
    />
  );
  const shell = {
    testID: 'mini-player',
    onLayout: (e: LayoutChangeEvent) => setHeight(e.nativeEvent.layout.height),
    style: [
      {
        position: 'absolute' as const,
        left: 8,
        right: 8,
        bottom: bottomOffset,
        marginBottom: MINI_PLAYER_GAP,
      },
      entranceStyle,
    ],
  };

  if (!nowPlaying) return <Animated.View {...shell}>{strip}</Animated.View>;

  return (
    <Animated.View {...shell}>
      {strip}
      {/* Opaque (scrolling covers never bleed through), a hairline and the overlay
          shadow (Android: elevation, which keeps it lifted on the porcelain page). */}
      <View
        testID="mini-player-card"
        style={{ minHeight: MINI_PLAYER_HEIGHT }}
        className="flex-row items-center gap-1 rounded-card border border-border bg-card py-1 pl-[7px] pr-1.5 shadow-overlay"
      >
        <AnimatedPressable
          onPress={() => router.push('/player')}
          accessibilityRole="button"
          accessibilityLabel={t('shell.openPlayer', { title: nowPlaying.title })}
          className={cn(
            'min-w-0 flex-1 flex-row items-center gap-2.5 self-stretch rounded-control',
            Platform.select({ web: `cursor-pointer ${FOCUS_RING_CLASS}` }),
          )}
        >
          <BookCover
            connectionId={nowPlaying.connectionId}
            libraryId={nowPlaying.libraryId}
            path={nowPlaying.path}
            width={COVER}
            title={nowPlaying.title}
          />
          <View className="min-w-0 flex-1">
            <Text
              variant="label"
              className={MINI_TITLE_CLASS}
              numberOfLines={1}
              maxFontSizeMultiplier={MINI_TEXT_MAX_SCALE}
            >
              {heading}
            </Text>
            <MiniPlayerSubtitle title={nowPlaying.title} showTitle={isChapter} />
          </View>
        </AnimatedPressable>
        <SkipButton
          direction="back"
          seconds={skipBackward}
          onPress={() => quietly(skipSeconds(-skipBackward))}
          disabled={unread}
          color={themed.foreground}
          fontSize={13}
          hitSlop={slopTo44(2.5)}
          className={pillClass('ghost', SKIP_PILL_BOX)}
          accessibilityLabel={t('player.controls.skipBack', { seconds: skipBackward })}
        />
        <PlayButton size="sm" plain />
        {/* The chapter progress along the card's bottom edge, inset from its corners. */}
        <ChapterProgressLine className="absolute bottom-[3px] left-3.5 right-3.5" />
      </View>
    </Animated.View>
  );
}

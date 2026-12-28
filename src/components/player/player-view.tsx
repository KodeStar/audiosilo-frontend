import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View, type ViewInstance } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useBook } from '@/api/hooks';
import { BookCover } from '@/components/library/book-cover';
import { CoverWash } from '@/components/library/cover-wash';
import { setPlayerHeader, setPlayerTransportHigh } from '@/components/shell/shell-metrics';
import { AnimatedPressable } from '@/components/ui/animated-pressable';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { Text } from '@/components/ui/text';
import { ownStop } from '@/components/ui/touch-target';
import { useBehindModalProps } from '@/components/ui/modal-layer';
import { chapterLabel } from '@/lib/chapter-label';
import { useLayout } from '@/lib/layout';
import { isLargeText, linesFor, useFontScale, useLargeText } from '@/lib/text-scale';
import { cn } from '@/lib/utils';
import { prettifyChapterTitle } from '@/playback/prettify-title';
import { selectCurrentChapter, selectIsPlaying, usePlayer } from '@/playback/store';
import { useShownPlayer } from '@/playback/use-shown-player';
import { useThemeColors } from '@/theme/use-theme-colors';

import { PlayerBookTimeline } from './book-timeline';
import { Companion } from './companion/companion';
import { GraceCard, useGraceCardOpen } from './grace-card';
import {
  CompanionChips,
  PlayerActions,
  PlayerColumn,
  PlayerErrorLine,
  PlayerHeader,
  PlayerStatusLine,
} from './player-parts';
import {
  type PageScroll,
  PageScrollContext,
  useOffsetInPage,
  usePageScrollSource,
} from './page-scroll';
import { PlayerSheetHost } from './player-sheet-host';
import { usePlayerSheets } from './player-sheets';
import {
  COMPANION_WIDTH,
  PHONE_COVER_MIN,
  PHONE_COVER_ROOM,
  phoneCoverSize,
  playerCoverSize,
  playerLayout,
  playerWash,
} from './player-view-model';
import { PlayerSeekBar } from './seek-bar';
import { trackLabel } from './transport';
import { controlScale, TransportControls } from './transport-controls';
import { useUndoVisible } from './undo-chip';
import { usePlayingPins } from './use-playing-pins';

/** `--dur-4` (STYLEGUIDE section 6): the cover's breathe and the player's rise. */
const BREATHE_MS = 520;

/**
 * The cover, breathing (STYLEGUIDE section 6): it settles to 94% while paused and comes
 * back to full size when the book plays. Reduced motion keeps it still.
 */
function BreathingCover({ size, coverVersion }: { size: number; coverVersion?: string }) {
  const np = usePlayer((s) => s.nowPlaying);
  const playing = usePlayer(selectIsPlaying);
  const reduced = useReducedMotion();
  const scale = useSharedValue(1);
  useEffect(() => {
    const to = reduced || playing ? 1 : 0.94;
    scale.value = reduced
      ? to
      : withTiming(to, { duration: BREATHE_MS, easing: Easing.bezier(0.2, 0.8, 0.2, 1) });
  }, [playing, reduced, scale]);
  const style = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  if (!np) return null;
  return (
    <Animated.View style={style}>
      <BookCover
        connectionId={np.connectionId}
        libraryId={np.libraryId}
        path={np.path}
        coverVersion={coverVersion}
        width={size}
        title={np.title}
        author={np.author}
        shadow="lg"
      />
    </Animated.View>
  );
}

/** The chapter title (tap for the chapters) and "book · author". */
function PlayerTitles({ phone, onChapters }: { phone: boolean; onChapters: () => void }) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const np = usePlayer((s) => s.nowPlaying);
  const chapter = useShownPlayer(selectCurrentChapter);
  const trackIndex = useShownPlayer((s) => s.snapshot.trackIndex);
  const large = useLargeText();
  if (!np) return null;
  const { queue, title, author } = np;
  const track = queue.tracks[trackIndex];
  const trackName = trackLabel(track, title);
  const heading = chapter ? chapterLabel(chapter, t) : prettifyChapterTitle(trackName);
  const many = queue.chapters.length > 1 || queue.tracks.length > 1;
  const titleClass = cn(
    'text-center',
    phone ? 'text-display-23 leading-display-27' : 'text-display-30 leading-display-34',
  );
  return (
    <View className="w-full items-center gap-1">
      {many ? (
        <AnimatedPressable
          onPress={onChapters}
          accessibilityRole="button"
          accessibilityLabel={t('player.full.chapterButton', { chapter: heading })}
          className="max-w-full flex-row items-center justify-center gap-1.5 rounded-control px-2"
        >
          <Text variant="display" className={titleClass} numberOfLines={2}>
            {heading}
          </Text>
          <Icon name="chevron-down" size={18} color={themed.mutedForeground} />
        </AnimatedPressable>
      ) : (
        <Text
          {...ownStop()}
          variant="display"
          accessibilityRole="header"
          className={titleClass}
          numberOfLines={2}
        >
          {heading}
        </Text>
      )}
      <Text
        {...ownStop()}
        variant="muted"
        className="text-center"
        numberOfLines={linesFor(1, large)}
      >
        {author ? `${title} · ${author}` : title}
      </Text>
    </View>
  );
}

/**
 * Around the transport row. `on` (a phone under large text, where the toasts sit below the
 * header), it says when the page is scrolled so far that there is more room under the row than
 * over it, so they go to the bottom instead of over the play button (`ShellToastHost`, fe#740).
 * One tree whether on or not: a wrapper that came and went with the text size or the layout
 * would mount the row again, and drop the keyboard focus on it.
 */
function TransportSide({
  page,
  on,
  children,
}: {
  page: PageScroll;
  on: boolean;
  children: ReactNode;
}) {
  const self = useRef<ViewInstance>(null);
  const { bottom: inset } = useSafeAreaInsets();
  const [height, setHeight] = useState(0);
  const { top, measure } = useOffsetInPage(page, self, on);
  useEffect(() => {
    if (!on || top === null || height === 0) return;
    const publish = () => {
      const { y, height: visible } = page.get();
      const over = top - y;
      // Unknown (0) until the page is laid out: not high.
      setPlayerTransportHigh(visible > 0 && visible - inset - (over + height) > over);
    };
    publish();
    return page.subscribe(publish);
  }, [on, page, top, height, inset]);
  useEffect(() => {
    if (!on) return;
    return () => setPlayerTransportHigh(false);
  }, [on]);
  return (
    <View
      ref={self}
      testID="player-transport"
      onLayout={(e) => {
        setHeight(e.nativeEvent.layout.height);
        measure();
      }}
    >
      {children}
    </View>
  );
}

/**
 * The full player (STYLEGUIDE section 8, "Full player"), the root modal's view of the
 * PLAYING book: its cover washed into the background, the cover breathing (94% when
 * paused), the chapter title (tap for the chapters), the status line (or the Undo chip
 * after a jump), the chapter seek bar with its times, the compact whole-book timeline,
 * the transport and the actions. The companion (Who's who, Story so far, Text, Chapters,
 * Bookmarks, Notes, History) is a 420 column on a desktop, sits below the controls on a
 * tablet and opens as a sheet from chips on a phone. The layout follows the player's
 * MEASURED width. Its sheets render here (`PlayerSheetHost`), above the shell's.
 */
export function PlayerView({ onClose }: { onClose: () => void }) {
  const themed = useThemeColors();
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const fontScale = useFontScale();
  const layout = playerLayout(width, useLayout());
  const phone = layout === 'phone';
  const desktop = layout === 'desktop';
  const np = usePlayer((s) => s.nowPlaying);
  const { data: book } = useBook(np?.libraryId ?? -1, np?.path ?? '', np?.connectionId);
  const graceOpen = useGraceCardOpen();
  // The seek bar's scrub (or hover) tip floats into the status slot above it, the
  // timeline's into the seek bar's times row: each makes way while its tip shows, so a tip
  // never sits on top of words.
  const [tip, setTip] = useState(false);
  const [timelineTip, setTimelineTip] = useState(false);
  // The Undo chip lives in that status slot, and wins over the seek bar's HOVER tip, which
  // the bar then does not draw: on the web the pointer is still on the bar after the
  // click that made the chip, so the tip would keep the chip hidden for its whole life
  // (or, drawn over a visible slot, sit on top of it). A drag's tip still shows. The sleep
  // timer's grace card takes the slot from the chip (`useUndoVisible` is false while it is
  // open), and the hover tip with it.
  const undoInSlot = useUndoVisible();
  // The playing book's bookmarks and notes, once for both scrubbers.
  const pins = usePlayingPins();
  // While one of its sheets is open the player under it is hidden from a screen reader.
  const behind = useBehindModalProps();
  const { scroll: pageScroll, props: pageScrollProps, setOrigin } = usePageScrollSource();
  // A phone's column is a flex column filling the viewport: the cover's slot takes what
  // the rest leaves (measured), so the player fits a phone without scrolling; the column
  // scrolls only once the slot is at its minimum.
  const [coverSlot, setCoverSlot] = useState(0);
  // The controls column's width, which the transport (grown with the text size) must fit.
  const [column, setColumn] = useState(0);

  // Entrance: the cover scales up and fades in, the titles and the controls rise after
  // it, once per open (the view stays mounted as chapters change). Reduced motion
  // starts at rest.
  const reduced = useReducedMotion();
  const entered = useRef(false);
  const hasBook = !!np;
  const coverV = useSharedValue(reduced ? 1 : 0);
  const restV = useSharedValue(reduced ? 1 : 0);
  useEffect(() => {
    if (!hasBook || entered.current) return;
    entered.current = true;
    if (reduced) {
      coverV.value = 1;
      restV.value = 1;
      return;
    }
    const cfg = { duration: 320, easing: Easing.bezier(0.2, 0.8, 0.2, 1) };
    coverV.value = withTiming(1, cfg);
    restV.value = withDelay(90, withTiming(1, cfg));
  }, [hasBook, reduced, coverV, restV]);
  const coverStyle = useAnimatedStyle(() => ({
    opacity: coverV.value,
    transform: [{ scale: 0.94 + 0.06 * coverV.value }],
  }));
  const restStyle = useAnimatedStyle(() => ({
    opacity: restV.value,
    transform: [{ translateY: (1 - restV.value) * 12 }],
  }));

  // Where the header ends, for the toasts over the player (`toastTopOffset`).
  useEffect(() => () => setPlayerHeader(undefined), []);

  if (!np) return <Spinner center />;

  // The chapters: the sheet host shows them where this layout keeps them.
  const onChapters = () => usePlayerSheets.getState().openSheet('chapters');
  const w = width || windowWidth;
  const bottomPad = insets.bottom + (phone ? 12 : 24);
  const coverSize = phone ? phoneCoverSize(w, coverSlot) : playerCoverSize(layout, w, height);
  const columnMax = desktop ? 640 : 560;
  // Until the column is laid out, its width at a 16 px root, so the first frame fits.
  const room =
    column || Math.min(columnMax, desktop ? w - COMPANION_WIDTH - 80 : w - (phone ? 40 : 96));
  const transportSize = phone ? 'md' : 'lg';
  const controlsScale = controlScale(transportSize, fontScale, room);
  const wash = playerWash(book?.cover_color, themed.mutedForeground, themed.brand);

  const main = (
    <PlayerColumn maxWidth={columnMax} fill={phone}>
      {phone ? (
        <Animated.View
          testID="player-cover-slot"
          style={[coverStyle, { minHeight: PHONE_COVER_MIN + PHONE_COVER_ROOM }]}
          className="w-full flex-1 items-center justify-center"
          onLayout={(e) => setCoverSlot(e.nativeEvent.layout.height)}
        >
          {coverSize > 0 ? (
            <BreathingCover size={coverSize} coverVersion={book?.cover_version} />
          ) : null}
        </Animated.View>
      ) : (
        <Animated.View style={coverStyle} className="py-2">
          <BreathingCover size={coverSize} coverVersion={book?.cover_version} />
        </Animated.View>
      )}
      <Animated.View
        style={restStyle}
        className="w-full items-center gap-3"
        onLayout={(e) => setColumn(e.nativeEvent.layout.width)}
        testID="player-controls-column"
      >
        <PlayerTitles phone={phone} onChapters={onChapters} />
        {/* The sleep timer's last seconds take the status line's place: in the flow, so
            the card never covers the transport or the actions. */}
        <View
          testID="player-status-slot"
          className="w-full"
          style={tip ? { opacity: 0 } : undefined}
          aria-hidden={tip || undefined}
          importantForAccessibility={tip ? 'no-hide-descendants' : 'auto'}
        >
          {graceOpen ? <GraceCard inline /> : <PlayerStatusLine />}
        </View>
        <View className="w-full gap-3">
          <PlayerSeekBar
            scale={controlsScale}
            bookmarks={pins.bookmarks}
            bars={phone ? 56 : 96}
            onTip={setTip}
            hoverTip={!undoInSlot}
            timesHidden={timelineTip}
          />
          <PlayerBookTimeline pins={pins} onTip={setTimelineTip} />
        </View>
        <TransportSide page={pageScroll} on={phone && isLargeText(fontScale)}>
          <TransportControls size={transportSize} room={room} className="py-1" />
        </TransportSide>
        <PlayerErrorLine />
        <PlayerActions wide={!phone} upNext={!desktop} />
        {phone ? <CompanionChips /> : null}
      </Animated.View>
    </PlayerColumn>
  );

  return (
    <View
      testID={`player-${layout}`}
      className="flex-1 bg-background"
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
    >
      <CoverWash color={wash} variant="hero" />
      <View
        testID="player-header-band"
        style={{ paddingTop: insets.top }}
        // The player fills the window, so this band's height is the header's bottom edge.
        onLayout={(e) => setPlayerHeader(e.nativeEvent.layout.height)}
        {...behind}
      >
        <PlayerHeader book={book} onClose={onClose} onChapters={onChapters} />
      </View>
      {desktop ? (
        <View className="flex-1 flex-row" {...behind}>
          <ScrollView
            className="flex-1"
            contentContainerClassName="flex-grow justify-center px-10 pb-8"
          >
            {main}
          </ScrollView>
          <View
            testID="player-companion-column"
            className="border-l border-border bg-card"
            style={{ width: COMPANION_WIDTH, paddingBottom: insets.bottom }}
          >
            <Companion variant="column" />
          </View>
        </View>
      ) : (
        <ScrollView
          testID="player-page"
          {...behind}
          // The tablet's long inline Chapters list follows the page's scroll (`PageRows`), and
          // on a phone under large text the toasts do (`TransportSide`).
          {...pageScrollProps}
          className="flex-1"
          contentContainerClassName={
            phone ? 'grow px-5 web:px-[min(1.25rem,20px)] pt-1' : 'px-12 pt-2'
          }
          contentContainerStyle={{ paddingBottom: bottomPad }}
          // The tablet's inline companion holds the Notes composer: with the keyboard up,
          // a tap on "Add note" must add it, not only dismiss the keyboard.
          keyboardShouldPersistTaps="handled"
        >
          <View ref={setOrigin} />
          {main}
          {!phone ? (
            <View
              testID="player-companion-inline"
              className="mt-8 w-full max-w-[720px] self-center rounded-card border border-border bg-card px-4"
            >
              <PageScrollContext.Provider value={pageScroll}>
                <Companion variant="inline" />
              </PageScrollContext.Provider>
            </View>
          ) : null}
        </ScrollView>
      )}
      <PlayerSheetHost scope="player" layout={layout} />
    </View>
  );
}

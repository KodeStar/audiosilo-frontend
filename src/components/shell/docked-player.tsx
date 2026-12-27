import { router } from 'expo-router';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dimensions, Platform, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CastButton } from '@/cast/cast-button';
import { BookCover } from '@/components/library/book-cover';
import { BookProgressLine } from '@/components/player/book-progress';
import { ControlPill, pillClass, slopTo44 } from '@/components/player/control-pill';
import { useMiniHeading } from '@/components/player/mini-player';
import { usePlaceSync } from '@/components/player/place-sync';
import { usePlayerOnTop, usePlayerSheets } from '@/components/player/player-sheets';
import { addBookmarkHere } from '@/components/player/player-shortcuts';
import {
  SleepPillFace,
  sleepPillClass,
  SleepTimerButton,
} from '@/components/player/sleep-timer-button';
import { SeekLockButton, useSeekLock } from '@/components/player/seek-lock';
import {
  controlScale,
  scaledTransportWidth,
  TransportControls,
  transportDims,
} from '@/components/player/transport-controls';
import { UNDO_CHIP_HEIGHT, UndoChip, useUndoVisible } from '@/components/player/undo-chip';
import { usePlayingPins } from '@/components/player/use-playing-pins';
import {
  SEGMENT_LABEL,
  usePlayingSegment,
  useSkipStep,
} from '@/components/player/use-playing-segment';
import { usePlayingTimeLeft } from '@/components/player/use-time-left';
import { EpisodeFetchStrip } from '@/components/podcasts/episode-fetch-panel';
import { AnimatedPressable } from '@/components/ui/animated-pressable';
import { Icon } from '@/components/ui/icon';
import { Slider } from '@/components/ui/slider';
import { FOCUS_RING_CLASS, Text } from '@/components/ui/text';
import { slopForPx } from '@/components/ui/touch-target';
import { UP_NEXT_SQUARE, UpNextButton } from '@/components/upnext/up-next-button';
import { formatClock, formatSpeed } from '@/lib/format';
import { useLayout } from '@/lib/layout';
import { isLargeText, useFontScale, useLargeText } from '@/lib/text-scale';
import { cn } from '@/lib/utils';
import { useEpisodeFetch } from '@/playback/episode-fetch';
import { selectIsPlaying, usePlayer } from '@/playback/store';
import { tabularNums } from '@/theme/tabular-nums';
import { useThemeColors } from '@/theme/use-theme-colors';

import { useChromeEdge } from './shell-metrics';

/** The bar's height above the safe area (STYLEGUIDE "Docked player bar"). */
const DOCK_HEIGHT = 84;
/** The bar's side padding and the gap between its three columns (the same on both sides,
 * so the middle column's centre is the bar's). */
const DOCK_PAD = 16;
const DOCK_GAP = 16;
/** What a side column needs for every action (speed, sleep, bookmark, output, cast, Up
 * next, expand: about 388) or for the tablet set (sleep, Up next, expand: about 210), with
 * the sleep pill at its widest (a running "10:05:00" or "Keep going", about 128): px
 * ESTIMATES at the default text size, grown with the text, for the first frame only. From
 * the next the bar measures both sets (`DockActionsProbe`, fe#256), in any language, text
 * size and platform. Where an equal side column would be narrower than its set the
 * actions column is content-sized instead (`dockLayout`'s `centred`), so the actions never
 * reach the transport whatever the timer shows; at larger sizes the transport takes its
 * own row when the three columns would collide. */
const SIDE_ALL = 390;
const SIDE_TABLET = 220;
/** The actions column at its narrowest, the widest sleep pill alone (about 140), the same
 * kind of first-frame estimate. */
const SIDE_PILL = 140;
/** The two ways a side column is sized (`dockLayout`'s `centred`): an equal share from
 * nothing, or its content's width, never shrunk. */
const SIDE_EQUAL = 'min-w-0 flex-1 basis-0';
const SIDE_CONTENT = 'shrink-0 basis-auto';
/** The middle column with the scrubber row: never narrower (a usable scrubber), never
 * wider (a long track on a wide window is a long way to drag). */
const CENTRE_MIN = 300;
const CENTRE_MAX = 560;
/** Every action shows beside the scrubber row only where that leaves the row at least this
 * wide (fe#256: from `CENTRE_MIN`, a 1144 bar's scrubber went from 560 to 300 as the
 * actions came in, and an 11" iPad in landscape got a 336 one). */
const CENTRE_COMFORT = 440;
/** The chapter scrubber's track is never narrower than this: a shorter one is too fine to
 * drag. Beside it, its time labels (the elapsed time's 44 and "10h 15m left at 1.25x",
 * about 132, with the two gaps: about 200 at the default text size, an ESTIMATE like
 * `SIDE_ALL`) grow with the text. The two fill `CENTRE_MIN` at the default size. */
const SCRUBBER_MIN = 100;
const SCRUBBER_LABELS = 200;
/** The book column's room beside the transport and a content-sized tablet set on the
 * narrowest dock (640, the tablet layout's `TABLET_MIN_WIDTH`) at the default text size:
 * larger text that leaves the book less than this gives the transport its own row
 * (`dockLayout`'s `stacked`). */
const BOOK_MIN = 640 - 2 * DOCK_PAD - 2 * DOCK_GAP - scaledTransportWidth('sm') - SIDE_TABLET;
/** The book column's cover: the tablet's, and the desktop's. */
const COVER = 48;
const COVER_DESKTOP = 56;
/** The book column's padding and gap, and the actions' side padding (the same: a flex
 * basis of 0 still counts padding, so unequal padding would make unequal side columns).
 * px in `style`, not rem classes: on the web a rem grows with the text, and at 4.5x the
 * book's chrome alone took 158 of a 608 row, leaving its title nothing beside a running
 * sleep pill (fe#305). An iPad's rem (14) never grew. One number each feeds both the
 * layout and `BOOK_CHROME`. */
const BOOK_PAD = 6;
const BOOK_GAP = 12;
const BOOK_ROW_STYLE = { padding: BOOK_PAD, gap: BOOK_GAP };
const ACTIONS_PAD_STYLE = { paddingHorizontal: BOOK_PAD };
const ACTIONS_ROW = 'flex-row items-center gap-1';
/** The book column's fixed part past its cover: its padding and gap, and the cover
 * frame's hairline a side (`CoverFrame`'s `border`). */
const BOOK_CHROME = 2 * BOOK_PAD + BOOK_GAP + 2;
/** What the book column keeps for its title beside a stacked dock's actions where it can:
 * `BOOK_MIN`'s share for it at the default size (54). */
const BOOK_TITLE_MIN = BOOK_MIN - COVER - BOOK_CHROME;
/** The space between the floating Undo chip and the bar, and the band it floats in. */
const CHIP_GAP = 8;
const CHIP_BAND = UNDO_CHIP_HEIGHT + CHIP_GAP;
/** The row's padding above and below once larger text grows it past `DOCK_HEIGHT` (the
 * room the default row leaves around the 68 of the transport over the scrubber), so the
 * play button never sits on the window's bottom edge. */
const GROWN_PAD_Y = 8;

/** The actions column's width for every action and for the tablet set, each with the sleep
 * pill at its widest, and at its narrowest (`pill`: that pill alone). */
export type DockSides = { all: number; tablet: number; pill: number };

/** The side columns' widths: the measured ones (`DockActionsProbe`), else the estimates
 * grown with the text (the first frame). */
function dockSides(fontScale: number, measured: Partial<DockSides>): DockSides {
  const text = Math.max(1, fontScale);
  const { all, tablet, pill } = measured;
  return all !== undefined && tablet !== undefined && pill !== undefined
    ? { all, tablet, pill }
    : { all: SIDE_ALL * text, tablet: SIDE_TABLET * text, pill: SIDE_PILL * text };
}

/**
 * What the dock shows at its MEASURED width (the bar spans the window under the page and
 * the desktop drawer; a tablet, a split view or a narrow browser window is less), and how
 * wide its middle column is: every action (speed, bookmark, output, cast) once both side
 * columns have room for them beside a scrubber row of a comfortable width
 * (`CENTRE_COMFORT`: at the default text size, from 1284); below it the tablet set, whose
 * hidden actions are all in the full player; below 800 the chapter scrubber row goes too
 * (the transport alone is the middle column). `sides` are the actions column's measured
 * widths (`dockSides`).
 *
 * Three columns (fe#244): the book and the actions are equal side columns and the
 * transport sits between them, so it is centred on the bar whatever the title, the
 * actions or the sleep countdown (`centred`). Only the width and the text scale decide
 * any of it: the Undo chip floats above the bar (`DockedPlayer`), so a jump never moves
 * or resizes the scrubber under the pointer that made it.
 *
 * `centred` is false on a bar too narrow for that, below 732 (the dock starts at 640):
 * without the scrubber row an equal side column is (width - 292) / 2, less than the
 * tablet set's `SIDE_TABLET`, and a running sleep pill reached the next-chapter button.
 * There the actions column is as wide as its content and never shrinks, the book column
 * takes the squeeze, and the transport sits wherever that leaves it (off the centre).
 * With the scrubber row the middle column's minimum has first call on the width, so at
 * 800 to 803 a side column is 218 or 219, which the tablet set (about 210) still fits:
 * centred. Larger text needs more room for the actions and transport. Where large text
 * leaves them no equal columns, or text above the default leaves the book less room than
 * the narrowest dock gives it at the default size (`BOOK_MIN`), the transport sits below
 * the book and actions (`stacked`). From 800, text above the default that leaves the
 * scrubber row less than its minimum (`SCRUBBER_MIN` and its labels) between the side
 * columns stacks too, the transport and scrubber on their own row `CENTRE_MAX` wide (wider
 * where the text needs a wider scrubber row); where even the whole row is narrower than
 * that (past about 4x on an 800 to 1031 dock) the scrubber takes the whole row with its
 * time labels under the track (`labelsBelow`): from 800 it is never hidden. Stacked, the
 * actions share their row with the book alone, so every action shows where that leaves
 * the book its room (`BOOK_MIN`, grown with the text).
 */
export function dockLayout(
  width: number,
  fontScale = 1,
  sides?: Pick<DockSides, 'all' | 'tablet'>,
): {
  allActions: boolean;
  scrubber: boolean;
  labelsBelow: boolean;
  centre: number;
  centred: boolean;
  stacked: boolean;
} {
  const inner = width - 2 * DOCK_PAD - 2 * DOCK_GAP;
  const row = width - 2 * DOCK_PAD;
  const text = Math.max(1, fontScale);
  const { all, tablet } = sides ?? dockSides(fontScale, {});
  const transport = scaledTransportWidth('sm', controlScale('sm', fontScale));
  // The middle column with the scrubber row holds the transport and a usable scrubber.
  const scrubberRow = SCRUBBER_MIN + SCRUBBER_LABELS * text;
  const centreMin = Math.max(CENTRE_MIN, transport, scrubberRow);
  const besideAll = inner - 2 * all >= Math.max(CENTRE_COMFORT, centreMin);
  const aboveAll = row - all >= BOOK_MIN * text;
  const side = besideAll ? all : tablet;
  if (width >= 800) {
    // The default size keeps the scrubber beside the tablet set from 800, where the side
    // columns are about 218 (`SIDE_TABLET` is a rounded-up estimate).
    if (text === 1 || inner - 2 * tablet >= centreMin) {
      const centre = Math.max(centreMin, Math.min(CENTRE_MAX, inner - 2 * side));
      const layout = { centre, centred: true, stacked: false, labelsBelow: false };
      return { allActions: besideAll, scrubber: true, ...layout };
    }
    // Larger text leaves the scrubber row no room between the book and the actions: the
    // transport and the scrubber take their own row rather than shrink or hide it. From
    // 800 the row (768 or more) holds `CENTRE_MAX`; past the whole row the labels go under.
    const fits = row >= centreMin;
    const centre = fits ? Math.max(centreMin, CENTRE_MAX) : row;
    const layout = { centre, centred: false, stacked: true, labelsBelow: !fits };
    return { allActions: aboveAll, scrubber: true, ...layout };
  }
  const centred = inner - transport >= 2 * side;
  // Off the centre the book takes the squeeze; the transport and the actions grow with any
  // text above the default, so below large text too the book may run out of room.
  const book = inner - transport - side;
  const stacked = !centred && (isLargeText(fontScale) || (text > 1 && book < BOOK_MIN));
  return {
    allActions: stacked ? aboveAll : besideAll,
    scrubber: false,
    labelsBelow: false,
    centre: transport,
    centred,
    stacked,
  };
}

/**
 * The actions column's bounds where it is content-sized (not `centred`). Beside the
 * transport it is never narrower than the tablet set with the sleep pill at its widest
 * (`sides.tablet`), so the transport stays put as a timer starts, counts and pauses;
 * `dockLayout` only puts it there where that leaves the book its room. Stacked, it shares
 * its row with the book alone, and leaves the book its cover (`cover`), chrome and title
 * (`BOOK_TITLE_MIN`): its actions wrap onto more lines instead (past about 4x, a running
 * sleep pill). It is never narrower than its widest pill (`sides.pill`), which at 4.5x on
 * a 640 dock leaves the title less; where even that would not fit beside the cover, the
 * actions take the whole row, on their own line under the book (the top row wraps), never
 * over it. The widest pill, not the one showing, so a timer starting or counting never
 * moves them. The tablet set's floor holds where it fits under the cap and is dropped
 * where it does not, so an idle bar at 4.5x keeps the book's title in view. `width` is
 * `dockLayout`'s; none where the side columns are equal.
 */
export function dockActionsBounds(
  width: number,
  sides: Pick<DockSides, 'tablet' | 'pill'>,
  layout: { centred: boolean; stacked: boolean },
  cover = COVER,
): { minWidth?: number; maxWidth?: number; width?: '100%' } | undefined {
  if (layout.centred) return undefined;
  if (!layout.stacked) return { minWidth: sides.tablet };
  const beside = width - 2 * DOCK_PAD - cover - BOOK_CHROME;
  if (sides.pill > beside) return { width: '100%' };
  const maxWidth = Math.max(sides.pill, beside - BOOK_TITLE_MIN);
  return sides.tablet <= maxWidth ? { minWidth: sides.tablet, maxWidth } : { maxWidth };
}

/** The chapter scrubber row: elapsed in the chapter, a thin scrubber with the chapter's
 * bookmark ticks (`bookmarks`: the playing book's, whole-book seconds), and the time
 * left in the whole book at the listener's speed; with `labelsBelow` the two times sit
 * under the track, which has the row (`dockLayout`). The arrow keys and a screen reader's
 * swipes skip by the listener's skip lengths, as the skip buttons do (the full player's
 * seek bar does the same). A leaf that moves in whole seconds (the clock's resolution), so
 * it re-renders about once a second, not per engine tick. */
function ChapterScrubber({
  bookmarks,
  labelsBelow,
}: {
  bookmarks: readonly number[];
  labelsBelow: boolean;
}) {
  const large = useLargeText();
  const { t } = useTranslation();
  const left = usePlayingTimeLeft();
  const onStep = useSkipStep();
  const lock = useSeekLock();
  const [scrub, setScrub] = useState<number | null>(null);
  const {
    segment,
    kind,
    elapsed,
    onSeek,
    bookmarks: inSegment,
  } = usePlayingSegment(bookmarks, { wholeSeconds: true, hold: scrub !== null });
  const elapsedLabel = (
    <Text
      key="elapsed"
      variant="caption"
      style={tabularNums}
      className={labelsBelow ? undefined : 'min-w-[44px] text-right'}
    >
      {formatClock(scrub ?? elapsed)}
    </Text>
  );
  const leftLabel = (
    <Text
      key="left"
      variant="caption"
      style={tabularNums}
      numberOfLines={labelsBelow ? undefined : 1}
    >
      {left}
    </Text>
  );
  const track = (
    <View key="track" className="min-w-0 flex-1">
      <Slider
        value={elapsed}
        max={Math.max(0, segment.length)}
        // Page Up and Down move ten of these; the arrows skip (`onStep`).
        step={15}
        onStep={onStep}
        tone="ink"
        onValueCommit={onSeek}
        onPreview={setScrub}
        onBlocked={lock.onBlocked}
        accessibilityLabel={lock.label(t(SEGMENT_LABEL[kind]))}
        valueText={(v) =>
          t('player.seek.value', {
            position: formatClock(v),
            duration: formatClock(segment.length),
          })
        }
      />
      {/* The chapter's bookmarks, ticks over the track (decoration: the full player's
            bookmark list is the accessible way to them). */}
      {inSegment.map((p, i) => (
        <View
          key={`${i}-${p}`}
          testID="dock-bookmark-tick"
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="absolute top-1/2 -mt-[5.5px] h-[11px] w-0.5 rounded-[1px] bg-foreground/55"
          style={{ left: `${(p / Math.max(1, segment.length)) * 100}%`, marginLeft: -1 }}
        />
      ))}
    </View>
  );
  // One tree whichever way the labels sit: the track keeps its place (and a drag on it)
  // when they move.
  return (
    <View className={cn(!large && '-my-2.5')}>
      <View className="flex-row items-center gap-2.5">
        {labelsBelow ? [track] : [elapsedLabel, track, leftLabel]}
      </View>
      {labelsBelow ? (
        <View
          testID="dock-scrubber-labels"
          className="flex-row flex-wrap justify-between gap-x-2.5"
        >
          {elapsedLabel}
          {leftLabel}
        </View>
      ) : null}
    </View>
  );
}

/** The least the dock's padlock is drawn at; with less room there is none. */
const LOCK_MIN = 32;

/**
 * Where the padlock sits in the middle column, `centre` wide: just past next chapter, in
 * the room the centred transport leaves at its side (36 at the narrowest scrubber row and
 * the default text), so it moves nothing and no width in `dockLayout` counts it. `null`
 * where that room is too small: below 800, where the transport is the whole column; the
 * full player has it.
 */
export function dockLockBox(
  centre: number,
  fontScale: number,
): { size: number; left: number; top: number } | null {
  const scale = controlScale('sm', fontScale, centre);
  const { button, play, gap } = transportDims('sm', scale);
  const side = Math.floor((centre - scaledTransportWidth('sm', scale)) / 2);
  const size = Math.min(button, side);
  if (size < LOCK_MIN) return null;
  return {
    size,
    left: centre - side + Math.min(gap, side - size),
    top: (play - size) / 2,
  };
}

/** Where the place lives (`usePlaceSync`, the full player's status line says the same).
 * Nothing for a book whose server was removed (a download playing on). */
function SyncState({ connectionId, playing }: { connectionId: string; playing: boolean }) {
  const themed = useThemeColors();
  const sync = usePlaceSync(connectionId, playing);
  if (!sync) return null;
  return (
    <View testID="dock-sync-state" className="flex-row items-center gap-[5px]">
      <Icon name={sync.icon} size={12} color={themed.subtleForeground} />
      <Text
        variant="caption"
        className="text-[11px] web:text-[0.6875rem] text-subtle-foreground"
        numberOfLines={1}
      >
        {sync.text}
      </Text>
    </View>
  );
}

/** The dock's right-hand actions: 36 px round pills like the sleep pill beside them
 * (`SleepTimerButton`), with a 44 pt target (`DOCK_SLOP`: 4 on the web, more on native,
 * where a rem is 14 pt). */
const DOCK_PILL = 'h-9 min-w-9 flex-row gap-1.5 px-2.5';
const DOCK_SLOP = slopTo44(2.25);
/** The speed pill's text. */
const SPEED_TEXT = 'font-sans-bold text-[12.5px] web:text-[0.78125rem] text-foreground';

/** The speed pill ("1.25×"), opening the speed sheet. */
function SpeedPill() {
  const { t } = useTranslation();
  const rate = usePlayer((s) => s.rate);
  return (
    <ControlPill
      testID="dock-speed"
      hitSlop={DOCK_SLOP}
      className={DOCK_PILL}
      label={t('shell.dock.speed', { speed: formatSpeed(rate) })}
      onPress={() => usePlayerSheets.getState().openSheet('speed')}
    >
      <Text className={SPEED_TEXT} style={tabularNums}>
        {formatSpeed(rate)}
      </Text>
    </ControlPill>
  );
}

/** The sleep pill's widest countdown ("10:05:00"), and a speed with two decimals. */
const SLEEP_WIDEST_S = 10 * 3600 + 5 * 60;
const SPEED_WIDEST = 1.75;
/** An icon pill's glyph in the probe: the row's largest size (the moon's), above the icon
 * pills' 16 and Cast's 17, so a pill is never measured narrower than it draws. */
const PROBE_GLYPH = 18;
/** Room for the probe's rows, whatever the text size: they never wrap. */
const PROBE_ROOM = 4096;

/**
 * The actions column MEASURED for every action, for the tablet set (fe#256) and at its
 * narrowest, the sleep pill alone (`DockSides`): a copy of each set's pills, laid out in a
 * clipped box of no size (so it takes no room and never scrolls the page) and out of the
 * accessibility tree. Plain views, not the controls: nothing here takes focus, and the
 * Cast button is never mounted twice. Each set has the sleep pill at its widest (a
 * "10:05:00" countdown or "Keep going", whichever is wider) and the speed pill with two
 * decimals, and keeps a place for Cast and Up next whether or not they show, so what fits
 * never changes as the timer counts or the speed moves.
 */
function DockActionsProbe({
  routePick,
  onMeasure,
}: {
  routePick: boolean;
  onMeasure: (set: keyof DockSides, width: number) => void;
}) {
  const { t } = useTranslation();
  const icon = (
    <View className={pillClass('ghost', DOCK_PILL)}>
      <View style={{ width: PROBE_GLYPH, height: PROBE_GLYPH }} />
    </View>
  );
  const sleep = (
    <View>
      {[formatClock(SLEEP_WIDEST_S), t('player.sleepTimer.keepGoingShort')].map((text) => (
        <View key={text} className={pillClass('active', sleepPillClass(true))}>
          <SleepPillFace active text={text} />
        </View>
      ))}
    </View>
  );
  const upNext = <View className={UP_NEXT_SQUARE} />;
  const row = (set: keyof DockSides, pills: ReactNode) => (
    <View
      testID={`dock-probe-${set}`}
      onLayout={(e) => onMeasure(set, e.nativeEvent.layout.width)}
      style={ACTIONS_PAD_STYLE}
      className={cn(ACTIONS_ROW, 'self-start')}
    >
      {pills}
    </View>
  );
  return (
    <View
      pointerEvents="none"
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="absolute left-0 top-0 h-0 w-0 overflow-hidden"
    >
      <View style={{ width: PROBE_ROOM }} className="absolute left-0 top-0">
        {row(
          'all',
          <>
            <View className={pillClass('ghost', DOCK_PILL)}>
              <Text className={SPEED_TEXT} style={tabularNums}>
                {formatSpeed(SPEED_WIDEST)}
              </Text>
            </View>
            {sleep}
            {icon}
            {routePick ? icon : null}
            {icon}
            {upNext}
            {icon}
          </>,
        )}
        {row(
          'tablet',
          <>
            {sleep}
            {upNext}
            {icon}
          </>,
        )}
        {row('pill', sleep)}
      </View>
    </View>
  );
}

/**
 * The docked player bar (84, STYLEGUIDE section 8 "Docked player bar") on tablet and
 * desktop, whenever a book is loaded: a 3 px whole-book progress line along the top; the
 * cover, chapter, book · author and the sync state on the left (tap for the full player);
 * the transport over a chapter scrubber (bookmark ticks, the time left in the book at the
 * listener's speed) centred on the bar, the seek lock's padlock beside the transport
 * (`dockLockBox`); on the right speed, sleep, bookmark, output (where
 * the engine can pick one), Up next and expand. After a jump the Undo chip floats above
 * the bar, over the transport. What fits is decided by the bar's measured width and its
 * measured actions (`dockLayout`, `DockActionsProbe`); everything hidden is in the full
 * player.
 *
 * Speed and sleep open through `usePlayerSheets` (the web's keys open the same sheets),
 * rendered by the shell's one sheet host. Renders a fragment so that host can sit beside
 * the bar in the shell's root column and cover the whole app.
 *
 * While an episode is fetched (`EpisodeFetchStrip`, Bridge Phase 2d-1) its strip sits on
 * top of the bar, over the book that plays on meanwhile, or is the whole bar when nothing
 * is loaded.
 */
export function DockedPlayer() {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const insets = useSafeAreaInsets();
  const desktop = useLayout() === 'desktop';
  const fontScale = useFontScale();
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const { heading, isChapter } = useMiniHeading();
  const isPlaying = usePlayer(selectIsPlaying);
  const canRoutePick = usePlayer((s) => s.canRoutePick);
  const showRoutePicker = usePlayer((s) => s.showRoutePicker);
  // False while the sleep timer's grace card is open: the chip gives way to it, and its
  // band with it, so the card never moves when the chip goes.
  const undo = useUndoVisible();
  const onTop = usePlayerOnTop();
  // The playing book's bookmarks, once for the bar.
  const pins = usePlayingPins();
  // The bar sits on the window's bottom edge, so its height is its top edge (published
  // for the root toasts and the sleep grace card), and the Undo chip's band above it
  // while the chip shows, so they clear it. Its width picks what fits.
  const [size, setSize] = useState<{ width: number; height: number }>();
  // The actions column's measured widths (`DockActionsProbe`), and where the book column
  // ends in the row: the middle column (the Undo chip floats over it) starts a gap after
  // it. Measured on the book, not the middle, because the web's onLayout reports a size
  // change, never a move: the middle keeps its width as the window narrows, the book
  // takes the squeeze.
  const [sides, setSides] = useState<Partial<DockSides>>({});
  const [bookEnd, setBookEnd] = useState<number>();
  const fetching = useEpisodeFetch((s) => s.pending !== null);
  const hidden = onTop || (!nowPlaying && !fetching);
  // A hidden bar forgets its measures: shown again, its first frame lays out for the
  // window (as on its first mount), not for the width it had, and its edge is withdrawn.
  if (hidden && (size || bookEnd !== undefined)) {
    setSize(undefined);
    setBookEnd(undefined);
  }
  const chipBand = nowPlaying && undo ? CHIP_BAND : 0;
  useChromeEdge('dock', !hidden && size ? size.height + chipBand : undefined);
  // Nothing under the full player: the bar is hidden there, and its per-tick leaves
  // would only redraw behind it.
  if (hidden) return null;
  const onLayout = (e: { nativeEvent: { layout: { width: number; height: number } } }) =>
    setSize({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height });
  const edges = {
    paddingBottom: insets.bottom,
    paddingLeft: insets.left,
    paddingRight: insets.right,
  };
  if (!nowPlaying) {
    return (
      <View
        testID="shell-docked-player"
        accessibilityLabel={t('shell.dock.label')}
        onLayout={onLayout}
        style={edges}
        className="border-t border-border bg-card"
      >
        <EpisodeFetchStrip className="pl-3.5 pr-4" />
      </View>
    );
  }

  // The row's width (the bar's, inside its side insets); before the first layout the
  // window's, which the bar spans. A guess by form factor (1280 on desktop) drew every
  // action over the scrubber, and mounted the Cast button, for one frame on a window of
  // 1024 to 1143.
  const barWidth = (size?.width ?? Dimensions.get('window').width) - insets.left - insets.right;
  const cover = desktop ? COVER_DESKTOP : COVER;
  const sideWidths = dockSides(fontScale, sides);
  const { allActions, scrubber, labelsBelow, centre, centred, stacked } = dockLayout(
    barWidth,
    fontScale,
    sideWidths,
  );
  const lockBox = dockLockBox(centre, fontScale);
  const onMeasure = (set: keyof DockSides, width: number) =>
    setSides((was) => (was[set] === width ? was : { ...was, [set]: width }));
  // Off the centre the chip moves over the transport (its centre from the row's). Stacked,
  // the middle column is centred on its own row.
  const chipShift =
    !centred && !stacked && bookEnd !== undefined
      ? bookEnd + DOCK_GAP + centre / 2 - barWidth / 2
      : 0;
  const { queue, title, author } = nowPlaying;
  // Under a chapter heading the book and its author; when the heading is already the
  // title (a chapterless book, an episode) only the author or show, never the title twice.
  const bookLine = [isChapter && title, author].filter(Boolean).join(' · ');
  const openPlayer = () => router.push('/player');

  const book = (
    <AnimatedPressable
      key="book"
      testID="dock-book"
      onLayout={(e) => {
        const { x, width } = e.nativeEvent.layout;
        setBookEnd(x + width);
      }}
      onPress={openPlayer}
      accessibilityRole="button"
      accessibilityLabel={t('shell.openPlayer', { title })}
      style={BOOK_ROW_STYLE}
      className={cn(
        // A side column: as wide as the actions' while they are equal (both flex
        // from nothing), and what the actions leave on a bar too narrow for that.
        SIDE_EQUAL,
        'flex-row items-center rounded-menu active:bg-accent',
        Platform.select({ web: `cursor-pointer hover:bg-accent ${FOCUS_RING_CLASS}` }),
      )}
    >
      <BookCover
        connectionId={nowPlaying.connectionId}
        libraryId={nowPlaying.libraryId}
        path={nowPlaying.path}
        width={cover}
        title={title}
      />
      <View className="min-w-0 flex-1">
        <Text variant="label" numberOfLines={1}>
          {heading}
        </Text>
        {bookLine ? (
          <Text variant="caption" numberOfLines={1}>
            {bookLine}
          </Text>
        ) : null}
        <SyncState connectionId={nowPlaying.connectionId} playing={isPlaying} />
      </View>
    </AnimatedPressable>
  );
  const controls = (
    <View
      key="controls"
      testID="dock-centre"
      style={{ width: centre }}
      className="shrink-0 justify-center"
    >
      <TransportControls size="sm" room={centre} />
      {lockBox ? (
        <SeekLockButton
          testID="dock-seek-lock"
          size={lockBox.size}
          iconSize={Math.round(lockBox.size * 0.4)}
          // To 44 away from next chapter, whose own target ends beside it.
          hitSlop={{
            top: slopForPx(lockBox.size),
            bottom: slopForPx(lockBox.size),
            right: 2 * slopForPx(lockBox.size),
          }}
          style={{ position: 'absolute', left: lockBox.left, top: lockBox.top }}
        />
      ) : null}
      {scrubber ? <ChapterScrubber bookmarks={pins.bookmarks} labelsBelow={labelsBelow} /> : null}
    </View>
  );
  const actions = (
    <View
      key="actions"
      testID="dock-actions"
      // The other side column, its actions against the bar's end: equal to the book's,
      // or content-sized where an equal one would be too narrow (`centred`). Its side
      // padding is the book's (`ACTIONS_PAD_STYLE`). Content-sized, its width is bounded
      // (`dockActionsBounds`): a steady transport beside it, and a row that never runs
      // past the bar or over the book once stacked.
      className={cn(
        centred ? SIDE_EQUAL : SIDE_CONTENT,
        ACTIONS_ROW,
        stacked && 'flex-wrap',
        'justify-end',
      )}
      style={{
        ...ACTIONS_PAD_STYLE,
        ...dockActionsBounds(barWidth, sideWidths, { centred, stacked }, cover),
      }}
    >
      {allActions ? <SpeedPill /> : null}
      <View testID="dock-sleep">
        <SleepTimerButton onPress={() => usePlayerSheets.getState().openSheet('sleep')} />
      </View>
      {allActions ? (
        <ControlPill
          testID="dock-bookmark"
          hitSlop={DOCK_SLOP}
          className={DOCK_PILL}
          label={t('player.shortcuts.bookmark')}
          onPress={() => void addBookmarkHere(t)}
        >
          <Icon name="bookmark" size={16} color={themed.foreground} />
        </ControlPill>
      ) : null}
      {allActions && canRoutePick ? (
        <ControlPill
          testID="dock-output"
          hitSlop={DOCK_SLOP}
          className={DOCK_PILL}
          label={t('player.routePicker.label')}
          onPress={() => void showRoutePicker()}
        >
          <Icon name="airplay" size={16} color={themed.foreground} />
        </ControlPill>
      ) : null}
      {allActions ? (
        <CastButton className={DOCK_PILL} hitSlop={DOCK_SLOP} compact testID="dock-cast" />
      ) : null}
      <UpNextButton variant="dock" />
      <ControlPill
        testID="dock-expand"
        hitSlop={DOCK_SLOP}
        className={DOCK_PILL}
        label={t('shell.dock.expand')}
        onPress={openPlayer}
      >
        <Icon name="chevron-up" size={16} color={themed.foreground} />
      </ControlPill>
    </View>
  );

  return (
    <>
      <View
        testID="shell-docked-player"
        accessibilityLabel={t('shell.dock.label')}
        onLayout={onLayout}
        style={edges}
        className="border-t border-border bg-card"
      >
        <EpisodeFetchStrip className="border-b border-border pl-3.5 pr-4" />
        {/* The 3px whole-book progress line along the bar's top edge (a leaf). */}
        <BookProgressLine total={queue.total} className="absolute left-0 right-0 top-0 h-[3px]" />
        {/* The Undo chip floats just above the bar, over the transport: centred on the
            bar's row, inside the same side insets, and moved to the transport where the
            side columns are not equal (fe#256). In the bar it took room from the scrubber,
            which then moved under the pointer that made the jump (fe#244). Nothing in the
            bar lays out around it. */}
        <View
          testID="dock-undo"
          pointerEvents="box-none"
          style={{
            bottom: '100%',
            marginBottom: CHIP_GAP,
            zIndex: 20,
            paddingLeft: insets.left + Math.max(0, 2 * chipShift),
            paddingRight: insets.right + Math.max(0, -2 * chipShift),
          }}
          className="absolute left-0 right-0 items-center"
        >
          <UndoChip />
        </View>
        <DockActionsProbe routePick={canRoutePick} onMeasure={onMeasure} />
        <View
          testID="dock-row"
          style={{
            minHeight: DOCK_HEIGHT,
            paddingHorizontal: DOCK_PAD,
            paddingVertical: fontScale > 1 ? GROWN_PAD_Y : undefined,
            gap: stacked ? 0 : DOCK_GAP,
          }}
          className={cn(!stacked && 'flex-row', 'items-center justify-center')}
        >
          {/* Keyed, so the middle column (and a drag on its scrubber) stays the same
              element when the row stacks or unstacks. */}
          {stacked
            ? [
                // Wraps only where the actions take the whole row (`dockActionsBounds`).
                <View key="top" className="w-full flex-row flex-wrap items-center justify-between">
                  {book}
                  {actions}
                </View>,
                controls,
              ]
            : [book, controls, actions]}
        </View>
      </View>
    </>
  );
}
